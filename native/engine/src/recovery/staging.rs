//! Only a successful exclusive create grants cleanup rights. Never recursively
//! erase a path somebody else might own after a failed or completed export.
use super::*;
use std::collections::BTreeMap;
use std::fs::File;

#[derive(PartialEq, Eq)]
struct Member {
    directory: bool,
    id: (u64, u64),
}

#[cfg(unix)]
fn id(info: &fs::Metadata) -> (u64, u64) {
    use std::os::unix::fs::MetadataExt;
    (info.dev(), info.ino())
}
impl Member {
    fn inspect(path: &Path, directory: bool) -> Result<Self> {
        let info = fs::symlink_metadata(path)?;
        ensure!(
            if directory {
                info.is_dir()
            } else {
                info.is_file()
            },
            "invalid staging member"
        );
        #[cfg(unix)]
        let id = id(&info);
        #[cfg(windows)]
        let id = config::windows_path_id(path, directory)?;
        Ok(Self { directory, id })
    }
    fn created(file: &File) -> Result<Self> {
        #[cfg(unix)]
        let id = id(&file.metadata()?);
        #[cfg(windows)]
        let id = config::windows_file_id(file, false)?;
        Ok(Self {
            directory: false,
            id,
        })
    }
    fn matches(&self, path: &Path) -> bool {
        Self::inspect(path, self.directory).is_ok_and(|item| item == *self)
    }
}

pub(crate) struct Staging {
    dir: PathBuf,
    owned: BTreeMap<PathBuf, Member>,
}

fn make(path: &Path) -> Result<Member> {
    #[cfg(unix)]
    {
        use std::os::unix::fs::DirBuilderExt;
        fs::DirBuilder::new().mode(0o700).create(path)?;
    }
    #[cfg(not(unix))]
    fs::create_dir(path)?;
    Member::inspect(path, true)
}

impl Staging {
    pub(crate) fn new(dir: PathBuf) -> Result<Self> {
        ensure!(
            dir.is_absolute() && !dir.ancestors().any(Path::is_symlink),
            "staging path"
        );
        let owned = BTreeMap::from([(dir.clone(), make(&dir)?)]);
        Ok(Self { dir, owned })
    }
    pub(crate) fn path(&self) -> &Path {
        &self.dir
    }

    fn mkdir(&mut self, dir: &Path) -> Result<()> {
        if let Some(item) = self.owned.get(dir) {
            ensure!(
                item.directory && item.matches(dir),
                "staging directory changed"
            );
            return Ok(());
        }
        self.mkdir(dir.parent().context("staging parent")?)?;
        self.owned.insert(dir.to_owned(), make(dir)?);
        Ok(())
    }
    pub(crate) fn create(&mut self, path: impl AsRef<Path>) -> Result<File> {
        let path = path.as_ref();
        let rel = path.strip_prefix(&self.dir)?;
        ensure!(
            rel.components().next().is_some()
                && rel
                    .components()
                    .all(|x| matches!(x, std::path::Component::Normal(_))),
            "staging path"
        );
        self.mkdir(path.parent().context("staging directory")?)?;
        let f = File::create_new(path)?;
        self.owned.insert(path.to_owned(), Member::created(&f)?);
        Ok(f)
    }

    fn verify(&self) -> Result<()> {
        ensure!(!self.dir.ancestors().any(Path::is_symlink), "staging link");
        let mut count = 1;
        for (key, value) in &self.owned {
            ensure!(value.matches(key), "staging member changed");
            if value.directory {
                for entry in key.read_dir()? {
                    ensure!(
                        self.owned.contains_key(&entry?.path()),
                        "unexpected staging member"
                    );
                    count += 1;
                }
            }
        }
        ensure!(count == self.owned.len(), "missing staging member");
        Ok(())
    }
    pub(crate) fn publish(mut self, target: &Path, empty_parent: bool) -> Result<()> {
        let parent = self.dir.parent().context("staging parent")?;
        ensure!(
            target.parent() == Some(parent) && !target.is_symlink() && !target.try_exists()?,
            "publication target exists"
        );
        if empty_parent {
            for p in parent.read_dir()? {
                ensure!(p?.path() == self.dir, "destination changed");
            }
        }
        self.verify()?;
        for (key, value) in self.owned.iter().rev() {
            if value.directory {
                store::sync_directory(key)?;
            }
        }
        // A preflight existence check alone cannot protect a late arrival.
        #[cfg(any(target_os = "macos", target_os = "linux"))]
        {
            use rustix::fs::{CWD, RenameFlags, renameat_with};
            renameat_with(CWD, &self.dir, CWD, target, RenameFlags::NOREPLACE)?;
        }
        #[cfg(windows)]
        {
            use std::os::windows::ffi::OsStrExt;
            use windows_sys::Win32::Storage::FileSystem::MoveFileW;
            let wide = |p: &Path| p.as_os_str().encode_wide().chain([0]).collect::<Vec<_>>();
            let (from, to) = (wide(&self.dir), wide(target));
            // SAFETY: both UTF-16 buffers include a trailing NUL and live for
            // this synchronous call. MoveFileW never replaces an existing path.
            if unsafe { MoveFileW(from.as_ptr(), to.as_ptr()) } == 0 {
                return Err(std::io::Error::last_os_error().into());
            }
        }
        #[cfg(not(any(windows, target_os = "macos", target_os = "linux")))]
        bail!("unsupported publication platform");
        self.owned.clear();
        store::sync_directory(parent)
    }
}

impl Drop for Staging {
    fn drop(&mut self) {
        if self.owned.is_empty() || self.dir.ancestors().any(Path::is_symlink) {
            return;
        }
        // Reverse order releases children before parents. If someone added
        // a file, remove_dir deliberately refuses to remove that directory.
        for (path, item) in self.owned.iter().rev() {
            if !item.matches(path)
                || path
                    .ancestors()
                    .skip(1)
                    .take_while(|p| p.starts_with(&self.dir))
                    .any(|p| !self.owned.get(p).is_some_and(|d| d.matches(p)))
            {
                continue;
            }
            if item.directory {
                let _ = fs::remove_dir(path);
            } else {
                let _ = fs::remove_file(path);
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Write;

    #[test]
    fn failed_creates_and_discarded_publications_never_claim_existing_data() -> Result<()> {
        let d = tempfile::tempdir()?;
        let work = d.path().join(".stage");
        let target = d.path().join("restored");
        fs::create_dir(&work)?;
        fs::write(work.join("original"), "prior")?;
        assert!(Staging::new(work.clone()).is_err());
        assert_eq!(fs::read(work.join("original"))?, b"prior");
        let mut pending = Staging::new(d.path().join(".mine"))?;
        assert!(pending.create(d.path().join("not-ours")).is_err());
        assert!(pending.create(pending.path().join("../not-ours")).is_err());
        pending
            .create(pending.path().join("mine"))?
            .write_all(b"new")?;
        fs::create_dir(&target)?;
        assert!(pending.publish(&target, false).is_err());
        assert!(target.is_dir() && !d.path().join(".mine").exists());
        assert_eq!(fs::read(work.join("original"))?, b"prior");
        Ok(())
    }

    #[test]
    fn every_aborted_prefix_is_retryable_and_a_published_copy_is_retained() -> Result<()> {
        let d = tempfile::tempdir()?;
        let stage = d.path().join(".restore-staging");
        for k in 0..=32 {
            {
                let mut pending = Staging::new(stage.clone())?;
                for i in 0..k {
                    let file = stage.join(format!("分段 {}/source-{}.json", i % 4, i));
                    pending.create(&file)?.write_all(b"sample")?;
                    assert!(pending.create(file).is_err());
                }
            }
            assert_eq!(d.path().read_dir()?.count(), 0);
        }
        let target = d.path().join("published");
        let mut pending = Staging::new(stage.clone())?;
        pending.create(stage.join("kept"))?.write_all(b"complete")?;
        pending.publish(&target, true)?;
        assert_eq!(fs::read(target.join("kept"))?, b"complete");
        assert!(!stage.try_exists()?);
        Ok(())
    }

    #[test]
    fn an_unowned_file_or_replacement_survives_interrupted_publication() -> Result<()> {
        for variant in ["late-other", "unrelated", "replaced", "new-root"] {
            let d = tempfile::tempdir()?;
            let stage = d.path().join(".stage");
            let target = d.path().join("published");
            let mut pending = Staging::new(stage.clone())?;
            pending.create(stage.join("data"))?.write_all(b"mine")?;
            let other = match variant {
                "late-other" => d.path().join("unrelated"),
                "unrelated" => stage.join("unrelated"),
                "replaced" => {
                    fs::rename(stage.join("data"), stage.join("displaced"))?;
                    stage.join("data")
                }
                _ => {
                    fs::rename(&stage, d.path().join("renamed"))?;
                    fs::create_dir(&stage)?;
                    stage.join("data")
                }
            };
            File::create_new(&other)?.write_all(b"not mine")?;
            assert!(pending.publish(&target, variant == "late-other").is_err());
            assert_eq!(fs::read(other)?, b"not mine");
            assert!(!target.try_exists()?);
        }
        Ok(())
    }
}

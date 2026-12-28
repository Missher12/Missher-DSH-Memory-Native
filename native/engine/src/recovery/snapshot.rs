//! Pin before replying to another IPC frame. SQLite WAL readers then see
//! precisely the revision at dispatch, even while the user keeps editing.
use super::*;
use rusqlite::{
    OpenFlags as Flags,
    backup::{Backup, StepResult},
};
use std::sync::Weak;

#[derive(Clone)]
struct Window {
    deadline: i64,
    live: Option<Weak<()>>,
}
impl Window {
    fn active(&self) -> bool {
        self.live
            .as_ref()
            .is_none_or(|client| client.strong_count() > 0)
            && now() <= self.deadline
    }
    fn check(&self) -> Result<()> {
        ensure!(self.active(), "snapshot cancelled or deadline exceeded");
        Ok(())
    }
    fn interruptible(&self, db: &Connection) {
        let window = self.clone();
        db.progress_handler(8192, Some(move || !window.active()));
    }
}

pub(crate) struct Work {
    source: Connection,
    root: PathBuf,
    plan: Option<maintenance::Plan>,
    window: Window,
}

pub(crate) fn version(db: &Connection) -> Result<i64> {
    Ok(db.query_row("PRAGMA data_version", [], |row| row.get(0))?)
}

impl Work {
    pub(crate) fn pin(
        engine: &Engine,
        plan: Option<maintenance::Plan>,
        deadline: i64,
        live: Option<Weak<()>>,
    ) -> Result<Self> {
        let window = Window { deadline, live };
        window.check()?;
        let root = engine.root.clone();
        let image = store::image(&root)?;
        ensure!(
            image.is_file() && config::canonical(&image)? == image,
            "invalid snapshot source"
        );
        let mode = if plan.is_some() {
            Flags::SQLITE_OPEN_READ_WRITE
        } else {
            Flags::SQLITE_OPEN_READ_ONLY
        };
        let source = Connection::open_with_flags(
            image,
            mode | Flags::SQLITE_OPEN_NO_MUTEX | Flags::SQLITE_OPEN_NOFOLLOW,
        )?;
        // Never sleep on a lock while the main loop is accepting requests.
        source.busy_timeout(std::time::Duration::ZERO)?;
        if plan.is_some() {
            source.execute_batch(
                "PRAGMA synchronous=FULL;PRAGMA foreign_keys=ON;PRAGMA secure_delete=ON;",
            )?;
        }
        source.execute_batch("BEGIN")?;
        // BEGIN alone is deferred. Reading the owner pins a real snapshot.
        let owner = |db: &Connection| {
            db.query_row("SELECT v FROM meta WHERE k='owner'", [], |r| {
                r.get::<_, String>(0)
            })
        };
        ensure!(owner(&source)? == owner(&engine.db)?, "wrong owner");
        ensure!(
            source.query_row("PRAGMA journal_mode", [], |r| r.get::<_, String>(0))? == "wal",
            "snapshot requires WAL"
        );
        window.check()?;
        Ok(Self {
            source,
            root,
            plan,
            window,
        })
    }

    pub(crate) fn run(mut self) -> Result<Value> {
        let automatic = self.plan.is_some();
        let result = self.build();
        if result.is_err() && automatic && !self.window.active() {
            return Ok(json!({"state":"waiting"}));
        }
        result
    }

    fn build(&mut self) -> Result<Value> {
        let window = &self.window;
        window.check()?;
        let version = version(&self.source)?;
        let mut stage = Stage::new(&self.root, &self.source)?;
        let file = stage.dir.path().join("memory.sqlite");
        drop(stage.dir.create(&file)?);
        {
            let mut db = Connection::open(&file)?;
            {
                let backup = Backup::new(&self.source, &mut db).map_err(copy_error)?;
                loop {
                    window.check()?;
                    match backup.step(256).map_err(copy_error)? {
                        StepResult::More => continue,
                        StepResult::Done => break,
                        _ => bail!("snapshot busy"),
                    }
                }
            }
            window.check()?;
            // A published backup is a single portable SQLite file. Never
            // rely on an unsealed WAL sidecar when exporting Markdown.
            let mode: String = db.query_row("PRAGMA journal_mode=DELETE", [], |row| row.get(0))?;
            ensure!(mode == "delete", "snapshot is not standalone");
            window.interruptible(&db);
            knowledge::freeze_notes(&self.source, &db)?;
            // Don't pin WAL pages for the full database scan or checksum.
            self.source.execute_batch("ROLLBACK")?;
            window.check()?;
            verify(&db)?;
            db.close().map_err(|(_, err)| err)?;
        }
        window.check()?;
        stage.seal(&file, window)?;
        window.check()?;
        if let Some(plan) = self.plan.take() {
            window.interruptible(&self.source);
            plan.apply(&mut self.source, version, stage, || window.active())
        } else {
            stage.publish()
        }
    }
}

// Never remove a pre-existing directory, a published backup, or unknown
// contents. The guard owns only files created inside our unique new stage.
pub(crate) struct Stage {
    dir: staging::Staging,
    target: PathBuf,
    digest: String,
}
impl Stage {
    fn new(root: &Path, db: &Connection) -> Result<Self> {
        let parent = root.join(".memory3/backups");
        ensure!(!parent.ancestors().any(Path::is_symlink), "backup target");
        store::create_private_dir(&parent)?;
        let nonce: String = db.query_row("SELECT lower(hex(randomblob(12)))", [], |r| r.get(0))?;
        let dir = parent.join(format!(".{nonce}.stage"));
        Ok(Self {
            dir: staging::Staging::new(dir)?,
            target: parent.join(format!("{}-{nonce}", now())),
            digest: String::new(),
        })
    }
    fn seal(&mut self, file: &Path, window: &Window) -> Result<()> {
        ensure!(
            fs::read_dir(self.dir.path())?.count() == 1 && file.symlink_metadata()?.is_file(),
            "unexpected snapshot contents"
        );
        self.digest = checked_digest(file, || window.check())?;
        let mut manifest = self.dir.create(self.dir.path().join("manifest.json"))?;
        serde_json::to_writer(&mut manifest, &json!({"sha256":self.digest,"version":3}))?;
        fs::File::options().write(true).open(file)?.sync_all()?;
        manifest.sync_all()?;
        Ok(())
    }
    pub(crate) fn publish(self) -> Result<Value> {
        ensure!(!self.digest.is_empty(), "unsealed backup");
        self.dir.publish(&self.target, false)?;
        Ok(json!({"path":self.target,"sha256":self.digest,"format":"sqlite-v3"}))
    }
}

#[cfg(test)]
#[path = "snapshot_tests.rs"]
mod tests;

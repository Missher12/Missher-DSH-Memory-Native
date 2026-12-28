use super::*;
/// Match Node realpathSync.native (drive/UNC paths without a verbatim prefix).
pub(crate) fn canonical(path: &Path) -> Result<PathBuf> {
    let path = path.canonicalize()?;
    #[cfg(windows)]
    if let Some(text) = path.to_str() {
        if let Some(unc) = text.strip_prefix(r"\\?\UNC\") {
            return Ok(PathBuf::from(format!(r"\\{unc}")));
        }
        if let Some(plain) = text.strip_prefix(r"\\?\") {
            return Ok(PathBuf::from(plain));
        }
    }
    Ok(path)
}
// Restore and export only publish into an already empty, independent
// directory. Check the supplied path before resolving it, including Windows.
pub(crate) fn empty_destination(raw: &str, source: &Path) -> Result<PathBuf> {
    let dest = Path::new(raw);
    ensure!(
        dest.is_absolute()
            && dest.parent().is_some()
            && !dest.ancestors().any(Path::is_symlink)
            && !dest
                .components()
                .any(|part| matches!(part, std::path::Component::ParentDir))
            && canonical(dest)? == dest
            && !dest.starts_with(source)
            && !source.starts_with(dest)
            && dest.read_dir()?.next().is_none(),
        "empty isolated destination required"
    );
    Ok(dest.to_owned())
}

pub fn root(i: &Value) -> Result<(PathBuf, String)> {
    let p = &i["profile"];
    let explicit = s(&i["config"], "dataDir");
    let dir = Path::new(s(p, "dir"));
    let home = Path::new(s(p, "home"));
    let native = dir.is_absolute() && home.is_absolute() && valid(s(p, "name"));
    let desktop = native && s(p, "name") == "desktop" && dir == home.join("profiles/desktop");
    let root = if !explicit.is_empty() {
        PathBuf::from(explicit)
    } else if desktop {
        home.join("dsh-memory")
    } else {
        ensure!(native, "missing profile");
        dir.join("dsh-memory")
    };
    ensure!(root.is_absolute(), "invalid root");
    // The host supplies profileContext. Standalone tools must explicitly select
    // their own directory. Do not infer an identity from the current user.
    let safe = |path: &Path| {
        path.is_absolute()
            && path.parent().is_some()
            && !path
                .components()
                .any(|c| matches!(c, std::path::Component::ParentDir))
            && !path.ancestors().any(Path::is_symlink)
    };
    ensure!(safe(&root), "invalid or redirected memory directory");
    if native {
        ensure!(safe(home) && safe(dir), "invalid profile path");
        ensure!(desktop || root != home.join("dsh-memory"), "root conflict");
    } else {
        ensure!(p.is_null(), "incomplete profile identity");
    }
    if let Some(expected) = i["config"]["directoryIdentity"].as_str() {
        // The host already created this explicit directory during apply.
        // Never resurrect it following teardown, a move, or a profile swap.
        let meta = root
            .symlink_metadata()
            .context("memory directory disappeared")?;
        ensure!(meta.is_dir(), "invalid memory directory");
        #[cfg(unix)]
        {
            use std::os::unix::fs::MetadataExt;
            ensure!(
                format!("{}:{}", meta.dev(), meta.ino()) == expected,
                "memory directory replaced"
            );
        }
        #[cfg(windows)]
        ensure!(
            windows_directory_identity(&root)? == expected,
            "memory directory replaced"
        );
        #[cfg(not(any(windows, unix)))]
        bail!("unsupported directory identity");
    } else {
        fs::create_dir_all(&root)?;
    }
    let root = canonical(&root)?;
    ensure!(root.is_dir() && safe(&root), "invalid memory directory");
    if native && !desktop {
        let shared = home.join("dsh-memory");
        if shared.try_exists()? {
            ensure!(canonical(&shared)? != root, "root conflict");
        }
    }
    let kind = if native { "profile" } else { "explicit" };
    let who = if native {
        sha(canonical(dir)
            .unwrap_or_else(|_| dir.to_owned())
            .to_str()
            .context("path")?)
    } else {
        sha("explicit-standalone-directory")
    };
    let file = root.join("data-owner.json");
    ensure!(!file.is_symlink(), "owner link");
    if file.try_exists()? {
        ensure!(file.is_file(), "invalid owner marker");
        let owner = parse(fs::read_to_string(file)?)?;
        ensure!(
            owner["version"] == 1 && owner["kind"] == kind && owner["identity"] == who,
            "owner conflict"
        );
    }
    Ok((root, who))
}
pub(crate) fn prepare(i: &Value) -> Result<Value> {
    let (path, id) = root(i)?;
    let kind = if i["profile"]["name"].is_string()
        && Path::new(s(&i["profile"], "dir")).is_absolute()
        && Path::new(s(&i["profile"], "home")).is_absolute()
    {
        "profile"
    } else {
        "explicit"
    };
    let file = path.join("data-owner.json");
    if !file.try_exists()? {
        let tmp = path.join(format!(".owner-{}-{}.tmp", std::process::id(), now()));
        let mut f = fs::File::create_new(&tmp)?;
        let result = (|| -> Result<()> {
            serde_json::to_writer(&mut f, &json!({"version":1,"kind":kind,"identity":id}))?;
            f.sync_all()?;
            drop(f);
            if let Err(e) = fs::hard_link(&tmp, &file)
                && e.kind() != std::io::ErrorKind::AlreadyExists
            {
                return Err(e.into());
            }
            Ok(())
        })();
        let _ = fs::remove_file(tmp);
        result?;
    }
    let confirmed = root(i)?;
    ensure!(
        confirmed.0 == path && confirmed.1 == id && file.is_file() && !file.is_symlink(),
        "owner conflict"
    );
    Ok(json!({"root":path,"identity":id,"isolation":kind}))
}
/// Normalize once for both the preview and the persistent engine. No
/// allowance is synthesized for old positive budgets. Zero was an opt-out.
pub fn resolve(input: &Value) -> Value {
    let integer = |v: &Value, d: i64, min: i64, max: i64| {
        v.as_f64().map_or(d, |n| (n.floor() as i64).clamp(min, max))
    };
    let number = |v: &Value, d: f64| v.as_f64().unwrap_or(d).clamp(0., 1.);
    fn optional(v: &Value) -> Option<&str> {
        v.as_str().map(str::trim).filter(|x| !x.is_empty())
    }
    let c = &input["capture"];
    let e = &input["extraction"];
    let i = &input["inject"];
    let m = &input["maintenance"];
    let o = &input["obsidian"];
    json!({
        "enabled":input["enabled"]!=false,"dataDir":optional(&input["dataDir"]),"projectKey":optional(&input["projectKey"]),
        "capture":{"enabled":c["enabled"]!=false,"automatic":c["automatic"]!=false&&c["maxCallsPerDay"].as_f64().is_none_or(|v|v>=1.),
            "autoRetry":c["autoRetry"]==true,"minTurnChars":integer(&c["minTurnChars"],200,0,100000),
            "autoApproveConfidence":number(&c["autoApproveConfidence"],0.75)},
        "extraction":{"provider":optional(&e["provider"]),"model":optional(&e["model"]),"reasoningEffort":optional(&e["reasoningEffort"]),
            "maxInputTokens":integer(&e["maxInputTokens"],12000,1000,200000)},
        "inject":{"enabled":i["enabled"]!=false,"maxTokens":integer(&i["maxTokens"],360,100,8000),
            "maxItems":integer(&i["maxItems"],12,1,100),"minScore":number(&i["minScore"],0.2),
            "openingProjectKey":i["openingProjectKey"].as_str().filter(|p|valid(p))},
        "retention":{"episodeDays":integer(&input["retention"]["episodeDays"],90,0,36500)},
        "consolidation":{"auto":input["consolidation"]["auto"]==true},
        "maintenance":{"enabled":m["enabled"]!=false,"intervalHours":integer(&m["intervalHours"],24,1,720),
            "backupKeep":integer(&m["backupKeep"],7,1,100)},
        "obsidian":{"autoSync":o["autoSync"]==true,"vaultPath":optional(&o["vaultPath"]),"folder":optional(&o["folder"]).unwrap_or("DSH Memory")}
    })
}
pub fn runtime(input: &Value) -> Value {
    let mut c = resolve(input);
    c["semantic"] = input["semantic"].clone();
    c
}
pub fn settings(db: &Connection, c: &Value) -> Result<Value> {
    let saved = parse(db.query_row("SELECT v FROM meta WHERE k='settings'", [], |r| r.get(0))?)?;
    effective_settings(c, &saved)
}
pub fn effective_settings(c: &Value, saved: &Value) -> Result<Value> {
    let mut x = json!({"captureEnabled":true,"captureAutoRetry":false,"injectEnabled":true,"injectMaxTokens":360,"injectOpeningProjectKey":null,
 "retentionEpisodeDays":90,"maintenanceEnabled":true,"obsidianAutoSync":false,"obsidianVaultPath":null,"obsidianFolder":"DSH Memory"});
    for (name, section, field) in policy::FIELDS {
        if let Some(v) = c[section].get(field) {
            x[name] = v.clone()
        }
    }
    for (key, v) in x.as_object_mut().unwrap() {
        if let Some(old) = saved.get(key) {
            *v = old.clone()
        }
        validate(key, v)?
    }
    if x["obsidianVaultPath"] == "" {
        x["obsidianVaultPath"] = Value::Null;
    }
    Ok(x)
}
pub fn validate(k: &str, v: &Value) -> Result<()> {
    if k == "obsidianFolder" {
        ensure!(v.is_string(), "obsidianFolder must be a string")
    }
    let ok = match k {
        "injectMaxTokens" => v.as_i64().is_some_and(|n| (100..=8000).contains(&n)),
        "retentionEpisodeDays" => v.as_i64().is_some_and(|n| (0..=36500).contains(&n)),
        "injectOpeningProjectKey" => v.is_null() || v.as_str().is_some_and(valid),
        "obsidianVaultPath" => {
            v.is_null() || v.as_str().is_some_and(|s| s.encode_utf16().count() <= 1024)
        }
        "obsidianFolder" => v.as_str().is_some_and(|v| {
            v.chars().count() <= 64 && !v.contains(['/', '\\']) && !matches!(v, "." | ".." | "")
        }),
        "captureEnabled" | "captureAutoRetry" | "injectEnabled" | "maintenanceEnabled"
        | "obsidianAutoSync" => {
            ensure!(v.is_boolean(), "{k} must be a boolean");
            true
        }
        _ => bail!("unsupported field {k}"),
    };
    ensure!(ok, "invalid setting: {k}");
    Ok(())
}

// Compare the same volume and file ID that Node supplies via lstat(bigint).
// A pathname alone cannot distinguish a recreated directory on Windows.
#[cfg(windows)]
fn windows_directory_identity(path: &Path) -> Result<String> {
    let (volume, id) = windows_path_id(path, true)?;
    Ok(format!("{volume}:{id}"))
}

#[cfg(windows)]
pub(crate) fn windows_path_id(path: &Path, directory: bool) -> Result<(u64, u64)> {
    use std::os::windows::fs::OpenOptionsExt;
    use windows_sys::Win32::Storage::FileSystem::{
        FILE_FLAG_BACKUP_SEMANTICS, FILE_FLAG_OPEN_REPARSE_POINT,
    };
    let file = fs::OpenOptions::new()
        .read(true)
        .custom_flags(FILE_FLAG_BACKUP_SEMANTICS | FILE_FLAG_OPEN_REPARSE_POINT)
        .open(path)?;
    windows_file_id(&file, directory)
}

#[cfg(windows)]
pub(crate) fn windows_file_id(file: &fs::File, directory: bool) -> Result<(u64, u64)> {
    use std::os::windows::io::AsRawHandle;
    use windows_sys::Win32::Storage::FileSystem::{
        BY_HANDLE_FILE_INFORMATION, FILE_ATTRIBUTE_DIRECTORY, FILE_ATTRIBUTE_REPARSE_POINT,
        GetFileInformationByHandle,
    };
    let mut info = BY_HANDLE_FILE_INFORMATION::default();
    // SAFETY: the File owns a live Windows handle and info is writable for
    // the entire synchronous call. Neither value is retained by the API.
    if unsafe { GetFileInformationByHandle(file.as_raw_handle(), &mut info) } == 0 {
        return Err(std::io::Error::last_os_error().into());
    }
    ensure!(
        info.dwFileAttributes & (FILE_ATTRIBUTE_DIRECTORY | FILE_ATTRIBUTE_REPARSE_POINT)
            == (if directory {
                FILE_ATTRIBUTE_DIRECTORY
            } else {
                0
            }),
        "invalid memory directory"
    );
    let id = (u64::from(info.nFileIndexHigh) << 32) | u64::from(info.nFileIndexLow);
    Ok((u64::from(info.dwVolumeSerialNumber), id))
}

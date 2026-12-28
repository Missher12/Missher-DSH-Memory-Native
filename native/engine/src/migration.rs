use super::*;
use std::collections::BTreeMap;
use std::io::{BufRead, BufReader, Read};
// Older stores predate textBytes. In that case decode the complete
// member, still checking the digest. Never accept a truncated prefix.
pub(crate) fn source_text(v: &Value, input: impl Read) -> Result<String> {
    let n = match v.get("textBytes") {
        None => None,
        Some(n) => Some(n.as_u64().context("source byte length")?),
    };
    let mut text = String::new();
    flate2::read::GzDecoder::new(input)
        .take(n.map_or(u64::MAX, |x| x.saturating_add(1)))
        .read_to_string(&mut text)?;
    ensure!(n.is_none_or(|n| n == text.len() as u64), "source length");
    ensure!(v["textHash"] == sha(&text), "source digest");
    Ok(text)
}
#[cfg(test)]
mod compressed_tests {
    use super::*;
    use std::io::Write;
    #[test]
    fn decoded_size_and_hash_are_both_required_when_present() {
        for size in [1, 100, 32768] {
            let t = "历史🧭".repeat(size);
            let mut enc = flate2::write::GzEncoder::new(Vec::new(), flate2::Compression::fast());
            enc.write_all(t.as_bytes()).unwrap();
            let bytes = enc.finish().unwrap();
            let mut v = json!({"textHash":sha(&t)});
            assert_eq!(source_text(&v, &bytes[..]).unwrap(), t);
            for n in [t.len() - 1, t.len(), t.len() + 1] {
                v["textBytes"] = json!(n);
                assert_eq!(source_text(&v, &bytes[..]).is_ok(), n == t.len())
            }
            v["textBytes"] = json!(t.len());
            v["textHash"] = json!("invalid");
            assert!(source_text(&v, &bytes[..]).is_err());
        }
    }
}

// A V2 project may be created after the V3 service opened an empty
// directory. Adopt only a previously absent authority. Never reconcile an
// edited legacy file over existing Rust revisions or a restored snapshot.
pub(crate) fn discover_project(db: &mut Connection, root: &Path, key: &str) -> Result<()> {
    if !valid(key) || db.is_readonly(rusqlite::DatabaseName::Main)? {
        return Ok(());
    }
    let rel = format!("projects/{key}/memories.jsonl");
    if db
        .prepare_cached("SELECT 1 FROM legacy WHERE path=?")?
        .exists([&rel])?
    {
        return Ok(());
    }
    let path = root.join(&rel);
    if !path.is_file()
        || path.ancestors().any(Path::is_symlink)
        || !db
            .path()
            .is_some_and(|x| Path::new(x) == root.join(".memory3/memory.sqlite"))
    {
        return Ok(());
    }
    let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
    if tx
        .prepare_cached("SELECT 1 FROM meta WHERE k='portable' OR k LIKE 'purge:%'")?
        .exists([])?
        || tx
            .prepare_cached("SELECT 1 FROM legacy WHERE path=?")?
            .exists([&rel])?
        || tx
            .prepare_cached("SELECT 1 FROM revisions WHERE scope=? LIMIT 1")?
            .exists([key])?
        || tx
            .prepare_cached("SELECT 1 FROM barrier WHERE scope=?")?
            .exists([key])?
    {
        return Ok(());
    }
    for flag in ["obsidian-purged-ids.json", "recovery-revocations.json"] {
        if root.join(flag).try_exists()? || root.join(flag).is_symlink() {
            return Ok(());
        }
    }
    let mut reader = BufReader::new(fs::File::open(&path)?);
    let mut h = Sha256::new();
    let mut line = String::new();
    let mut any = false;
    loop {
        line.clear();
        if reader.read_line(&mut line)? == 0 {
            break;
        }
        // An incomplete writer may still be extending the last line.
        if !line.ends_with('\n') {
            return Ok(());
        }
        h.update(line.as_bytes());
        if line.trim().is_empty() {
            continue;
        }
        let v: Value = serde_json::from_str(&line)?;
        ensure!(store::scope(&v)? == key, "late project scope mismatch");
        store::append(&tx, &v)?;
        any = true
    }
    if !any {
        return Ok(());
    }
    let expected = format!("{:x}", h.finalize());
    if path.ancestors().any(Path::is_symlink) || digest(&path)? != expected {
        return Ok(());
    }
    tx.execute(
        "INSERT INTO legacy(path,sha) VALUES(?,?)",
        params![rel, expected],
    )?;
    tx.commit()?;
    Ok(())
}
// A running 2.x writer may have added a brand-new memory since import.
// Accept only a byte-identical prefix followed by complete, independent
// initial revisions. Never replay a change over an existing or purged ID.
pub(crate) fn discover_appends(db: &mut Connection, root: &Path, key: &str) -> Result<()> {
    if !valid(key)
        || db.is_readonly(rusqlite::DatabaseName::Main)?
        || db
            .path()
            .is_none_or(|p| Path::new(p) != root.join(".memory3/memory.sqlite"))
    {
        return Ok(());
    }
    let rel = format!("projects/{key}/memories.jsonl");
    let Some(previous) = db
        .prepare_cached("SELECT sha FROM legacy WHERE path=?")?
        .query_row([&rel], |row| row.get::<_, String>(0))
        .optional()?
    else {
        return discover_project(db, root, key);
    };
    let path = root.join(&rel);
    if !path.is_file() || path.ancestors().any(Path::is_symlink) || digest(&path)? == previous {
        return Ok(());
    }
    let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
    if !tx
        .prepare_cached("SELECT 1 FROM legacy WHERE path=? AND sha=?")?
        .exists([&rel, &previous])?
        || tx
            .prepare_cached("SELECT 1 FROM meta WHERE k='portable' OR k LIKE 'purge:%'")?
            .exists([])?
        || tx
            .prepare_cached("SELECT 1 FROM barrier WHERE scope=?")?
            .exists([key])?
    {
        return Ok(());
    }
    for flag in ["obsidian-purged-ids.json", "recovery-revocations.json"] {
        if root.join(flag).try_exists()? || root.join(flag).is_symlink() {
            return Ok(());
        }
    }
    let mut reader = BufReader::new(fs::File::open(&path)?);
    let mut h = Sha256::new();
    let mut found = previous == sha("");
    let mut changed = false;
    let mut line = String::new();
    loop {
        line.clear();
        if reader.read_line(&mut line)? == 0 {
            break;
        }
        if !line.ends_with('\n') {
            return Ok(());
        }
        h.update(line.as_bytes());
        if !found {
            found = format!("{:x}", h.clone().finalize()) == previous;
            continue;
        }
        if line.trim().is_empty() {
            continue;
        }
        let Ok(v) = serde_json::from_str::<Value>(&line) else {
            return Ok(());
        };
        if store::scope(&v)? != key
            || v["revision"] != 1
            || !matches!(s(&v, "status"), "active" | "candidate")
            || !valid(s(&v, "id"))
            || tx
                .prepare_cached("SELECT 1 FROM revisions WHERE scope=? AND id=? LIMIT 1")?
                .exists([key, s(&v, "id")])?
        {
            return Ok(());
        }
        store::append(&tx, &v)?;
        changed = true
    }
    if !changed {
        return Ok(());
    }
    let expected = format!("{:x}", h.finalize());
    if path.ancestors().any(Path::is_symlink) || digest(&path)? != expected {
        return Ok(());
    }
    tx.execute(
        "UPDATE legacy SET sha=? WHERE path=? AND sha=?",
        params![expected, rel, previous],
    )?;
    tx.commit()?;
    Ok(())
}
fn digest(path: &Path) -> Result<String> {
    let mut file = fs::File::open(path)?;
    let mut h = Sha256::new();
    let mut buf = vec![0; 256 * 1024];
    loop {
        let n = file.read(&mut buf)?;
        if n == 0 {
            break;
        }
        h.update(&buf[..n]);
    }
    Ok(format!("{:x}", h.finalize()))
}
use store::GLOBAL;
fn walk(root: &Path, dir: &Path, result: &mut BTreeMap<PathBuf, String>) -> Result<()> {
    for file in fs::read_dir(dir)? {
        let f = file?;
        let p = f.path();
        let rel = p.strip_prefix(root)?;
        ensure!(!f.file_type()?.is_symlink(), "legacy symlink");
        if dir == root
            && !matches!(
                f.file_name().to_str(),
                Some(
                    "global"
                        | "projects"
                        | "capture"
                        | "settings.json"
                        | "recovery-revocations.json"
                        | "obsidian-purged-ids.json"
                        | "recall"
                        | "recall-reports"
                        | "data-owner.json"
                        | "usage.jsonl"
                        | "session-policy"
                        | "knowledge"
                        | "obsidian-sync.json"
                        | "obsidian-purged-notes.json"
                        | "local-rule-scopes.json"
                        | "meta.json"
                )
            )
        {
            continue;
        }
        if f.file_type()?.is_dir() {
            walk(root, &p, result)?
        } else {
            ensure!(f.file_type()?.is_file(), "not regular");
            result.insert(rel.to_path_buf(), digest(&p)?);
        }
    }
    Ok(())
}
pub fn scan(root: &Path) -> Result<BTreeMap<PathBuf, String>> {
    let mut files = BTreeMap::new();
    walk(root, root, &mut files)?;
    Ok(files)
}
type Files = BTreeMap<PathBuf, String>;

#[derive(Default)]
pub(crate) struct Restrictions {
    barrier: HashMap<(String, String), i64>,
    purged: std::collections::HashSet<String>,
}
impl Restrictions {
    pub fn allowed(&self, scope: &str, id: &str, rev: i64, status: &str) -> bool {
        !self.purged.contains(id)
            && (status == "deleted"
                || self.barrier.is_empty()
                || self
                    .barrier
                    .get(&(scope.into(), id.into()))
                    .is_none_or(|limit| rev > *limit))
    }
}
fn restrictions(tx: &Connection, root: &Path, files: &Files) -> Result<Restrictions> {
    let mut barrier = HashMap::new();
    if files.contains_key(Path::new("recovery-revocations.json")) {
        let value = parse(fs::read_to_string(root.join("recovery-revocations.json"))?)?;
        ensure!(value["version"] == 1, "invalid barriers");
        for x in value["records"].as_array().context("barriers")? {
            let key = if x["projectKey"].is_null() {
                GLOBAL
            } else {
                x["projectKey"].as_str().context("key")?
            };
            let id = s(x, "id");
            let rev = x["revision"].as_i64().context("barrier revision")?;
            ensure!(
                valid(id) && rev > 0 && (key == GLOBAL || valid(key)),
                "bad barrier"
            );
            tx.execute("INSERT INTO barrier VALUES(?,?,?) ON CONFLICT(scope,id) DO UPDATE SET rev=max(rev,excluded.rev)",params![key,id,rev])?;
            let b = barrier
                .entry((key.to_string(), id.to_string()))
                .or_insert(0);
            *b = rev.max(*b);
        }
        for x in value["deniedSources"]
            .as_array()
            .context("denied sources")?
        {
            tx.execute(
                "INSERT OR IGNORE INTO denied VALUES(?)",
                [x.as_str().context("denied")?],
            )?;
        }
    }
    let mut purged = std::collections::HashSet::new();
    if files.contains_key(Path::new("obsidian-purged-ids.json")) {
        let ids = parse(fs::read_to_string(root.join("obsidian-purged-ids.json"))?)?;
        for id in ids.as_array().context("invalid purge list")? {
            let id = id.as_str().context("invalid id")?;
            ensure!(valid(id), "invalid purge id");
            purged.insert(id.to_owned());
            tx.execute(
                "INSERT OR REPLACE INTO meta VALUES(?,'1')",
                [format!("purge:{id}")],
            )?;
        }
    }
    if files.contains_key(Path::new("meta.json")) {
        let meta = parse(fs::read_to_string(root.join("meta.json"))?)?;
        ensure!(
            meta["schemaVersion"].as_i64().unwrap_or(2) <= 2,
            "newer legacy version"
        );
    }
    Ok(Restrictions { barrier, purged })
}

// No directory-wide scan of capture/sources in the foreground. All authority
// files (including missing -> present transitions) are checked again before
// returning the answer. Project grants can authorize history without a row.
fn add_file(files: &mut Files, root: &Path, name: &str) -> Result<()> {
    let rel = Path::new(name);
    ensure!(
        rel.components()
            .all(|c| matches!(c, std::path::Component::Normal(_))),
        "unsafe input"
    );
    let f = root.join(rel);
    ensure!(!f.ancestors().any(Path::is_symlink), "legacy symlink");
    if f.try_exists()? {
        ensure!(f.is_file(), "invalid input file");
        files.insert(rel.into(), digest(&f)?);
    }
    Ok(())
}
fn policy_files(root: &Path) -> Result<Files> {
    let mut files = Files::new();
    for name in [
        "data-owner.json",
        "meta.json",
        "settings.json",
        "recovery-revocations.json",
        "obsidian-purged-ids.json",
        "local-rule-scopes.json",
        "recall-reports/invalidated-references.json",
    ] {
        add_file(&mut files, root, name)?;
    }
    let policy = root.join("session-policy");
    ensure!(!policy.is_symlink(), "policy link");
    if policy.try_exists()? {
        walk(root, &policy, &mut files)?;
    }
    Ok(files)
}
pub(crate) fn preview_access(db: &Connection, root: &Path) -> Result<(Restrictions, Files)> {
    let files = policy_files(root)?;
    let restrictions = restrictions(db, root, &files)?;
    for (k, digest) in &files {
        if !k.starts_with("session-policy") {
            continue;
        }
        let raw = fs::read(root.join(k))?;
        ensure!(sha(&raw) == *digest, "policy changed");
        db.execute(
            "INSERT INTO legacy VALUES(?,?,?)",
            params![portable_name(k)?, digest, raw],
        )?;
    }
    ensure!(policy_files(root)? == files, "profile changed");
    Ok((restrictions, files))
}
pub(crate) fn access_matches(root: &Path, files: &Files) -> bool {
    policy_files(root).is_ok_and(|now| &now == files)
}
pub(crate) fn scoped_files(root: &Path, key: &str) -> Result<Files> {
    ensure!(valid(key), "invalid preview scope");
    let mut files = policy_files(root)?;
    for name in ["capture/capture-tasks.jsonl", "capture/capture-turns.jsonl"] {
        add_file(&mut files, root, name)?;
    }
    let mut ids = std::collections::BTreeSet::new();
    for name in [
        "global/memories.jsonl".to_owned(),
        format!("projects/{key}/memories.jsonl"),
    ] {
        add_file(&mut files, root, &name)?;
        if !files.contains_key(Path::new(&name)) {
            continue;
        }
        let mut reader = BufReader::new(fs::File::open(root.join(&name))?);
        let mut line = String::new();
        while reader.read_line(&mut line)? > 0 {
            if !line.trim().is_empty() {
                let v: Value = serde_json::from_str(&line)?;
                for r in v["sourceRefs"].as_array().into_iter().flatten() {
                    let id = s(r, "sourceId");
                    if !id.is_empty() {
                        ensure!(valid(id), "invalid source reference");
                        ids.insert(id.to_owned());
                    }
                }
            }
            line.clear();
        }
    }
    let grants = root.join(format!("capture/recall-grants/{key}"));
    ensure!(!grants.ancestors().any(Path::is_symlink), "grant link");
    if grants.try_exists()? {
        for entry in fs::read_dir(&grants)? {
            let f = entry?;
            ensure!(f.file_type()?.is_file(), "invalid grant");
            let name = f
                .file_name()
                .into_string()
                .map_err(|_| anyhow::anyhow!("invalid grant"))?;
            if let Some(id) = name
                .strip_suffix(".json")
                .filter(|s| history::source::source_id(s))
            {
                add_file(
                    &mut files,
                    root,
                    &format!("capture/recall-grants/{key}/{name}"),
                )?;
                ids.insert(id.to_owned());
            }
        }
    }
    for id in ids {
        for ext in ["json", "json.gz", "recall-blocked"] {
            add_file(&mut files, root, &format!("capture/sources/{id}.{ext}"))?;
        }
    }
    Ok(files)
}
fn portable_name(p: &Path) -> Result<String> {
    let name = p.to_str().context("path")?;
    #[cfg(windows)]
    {
        Ok(name.replace(std::path::MAIN_SEPARATOR, "/"))
    }
    #[cfg(not(windows))]
    {
        Ok(name.into())
    }
}
pub(crate) fn remember_modified(db: &Connection, scope: &str, path: &Path) -> Result<()> {
    if scope != GLOBAL
        && let Ok(timestamp) = path
            .metadata()?
            .modified()?
            .duration_since(std::time::UNIX_EPOCH)
    {
        db.execute(
            "INSERT OR REPLACE INTO meta VALUES(?,?)",
            params![
                format!("project-modified:{scope}"),
                timestamp.as_millis().to_string()
            ],
        )?;
    }
    Ok(())
}

pub fn load(db: &mut Connection, root: &Path) -> Result<()> {
    load_inner(db, root, None)
}
pub(crate) fn load_preview(db: &mut Connection, root: &Path, files: &Files) -> Result<()> {
    load_inner(db, root, Some(files))
}
fn load_inner(db: &mut Connection, root: &Path, subset: Option<&Files>) -> Result<()> {
    db.execute_batch("PRAGMA temp_store=MEMORY;PRAGMA cache_size=-32768;")?;
    let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
    if tx
        .prepare("SELECT 1 FROM meta WHERE k='import'")?
        .exists([])?
    {
        drop(tx);
        db.execute_batch("PRAGMA cache_size=-8192;")?;
        return Ok(());
    }
    // Only the unique keys are needed during an initial import. Build the
    // secondary trees bottom-up instead of splitting pages on every insert.
    ensure!(
        !tx.prepare("SELECT 1 FROM revisions LIMIT 1")?.exists([])?,
        "nonempty legacy target"
    );
    tx.execute_batch("DROP INDEX browsing;DROP INDEX by_status;DROP INDEX dedup;")?;
    let files = if let Some(f) = subset {
        f.clone()
    } else {
        scan(root)?
    };
    let mut imported = 0u64;
    let restrictions = restrictions(&tx, root, &files)?;
    for (path, digest) in &files {
        let portable = portable_name(path)?;
        let name = portable.as_str();
        let mut content = None;
        let memory = path.ends_with("memories.jsonl");
        if memory {
            let scope = match name.strip_suffix("/memories.jsonl") {
                Some("global") => GLOBAL,
                Some(p) if p.starts_with("projects/") && valid(&p[9..]) => &p[9..],
                _ => bail!("unknown scope"),
            };
            remember_modified(&tx, scope, &root.join(path))?;
            let mut heads = HashMap::<String, i64>::new();
            let mut reader = BufReader::with_capacity(512 * 1024, fs::File::open(root.join(path))?);
            let mut hasher = Sha256::new();
            let mut line = String::new();
            loop {
                line.clear();
                if reader.read_line(&mut line)? == 0 {
                    break;
                }
                hasher.update(line.as_bytes());
                if line.trim().is_empty() {
                    continue;
                }
                let row: Value = serde_json::from_str(&line)?;
                ensure!(store::scope(&row)? == scope, "scope mismatch");
                if !restrictions.allowed(
                    scope,
                    s(&row, "id"),
                    row["revision"].as_i64().context("revision")?,
                    s(&row, "status"),
                ) {
                    continue;
                }
                let prev = heads.entry(s(&row, "id").to_owned()).or_default();
                store::insert(&tx, &row, Some(*prev))?;
                *prev = (*prev).max(row["revision"].as_i64().context("revision")?);
                imported += 1;
            }
            ensure!(
                format!("{:x}", hasher.finalize()) == *digest,
                "legacy changed"
            );
        } else {
            let bytes = fs::read(root.join(path))?;
            ensure!(sha(&bytes) == *digest, "legacy changed");
            if name == "settings.json" {
                let mut x = policy::import(&bytes).unwrap_or_default();
                if !x.is_object() {
                    tx.execute("INSERT INTO meta VALUES('settings-invalid',?)", [digest])?;
                    x = json!({"captureEnabled":false,"injectEnabled":false,"maintenanceEnabled":false,"obsidianAutoSync":false});
                }
                tx.execute("UPDATE meta SET v=? WHERE k='settings'", [x.to_string()])?;
            } else if name.starts_with("capture/sources/") {
                if let Some(id) = name.strip_suffix(".recall-blocked") {
                    tx.execute(
                        "INSERT OR IGNORE INTO denied VALUES(?)",
                        [id.rsplit('/').next().unwrap()],
                    )?;
                }
                if name.ends_with(".json") {
                    let mut v: Value = serde_json::from_slice(&bytes)?;
                    let id = s(&v, "id").to_owned();
                    ensure!(
                        valid(&id) && name == format!("capture/sources/{id}.json"),
                        "source name"
                    );
                    if v["compressed"] == true {
                        let file = root.join(format!("{name}.gz"));
                        ensure!(!file.is_symlink(), "source symlink");
                        let text = source_text(&v, fs::File::open(file)?)?;
                        v["text"] = json!(text);
                    }
                    ensure!(v["text"].is_string(), "missing text");
                    tx.execute(
                        "INSERT INTO sources VALUES(?,?,?,?)",
                        params![id, s(&v, "projectKey"), s(&v, "sessionId"), v.to_string()],
                    )?;
                }
            }
            content = Some(bytes);
        }
        tx.execute(
            "INSERT INTO legacy VALUES(?,?,?)",
            params![name, digest, content],
        )?;
    }
    search::populate(&tx)?;
    knowledge::import(&tx)?;
    journal::import(&tx)?;
    tx.execute_batch(include_str!("../migrations/indexes.sql"))?;
    if subset.is_none() {
        ensure!(scan(root)? == files, "source changed during migration");
    }
    ensure!(
        !tx.prepare("PRAGMA foreign_key_check")?.exists([])?,
        "foreign key mismatch"
    );
    tx.execute(
        "INSERT INTO meta VALUES('import',?)",
        [imported.to_string()],
    )?;
    tx.commit()?;
    db.execute_batch("PRAGMA cache_size=-8192;PRAGMA shrink_memory;")?;
    Ok(())
}

#[cfg(test)]
mod late_tests {
    use super::*;
    #[test]
    fn append_requires_a_complete_monotone_authority() -> Result<()> {
        for mode in [
            "ok",
            "reordered",
            "partial",
            "replay",
            "bad-revision",
            "retired",
            "revoke",
            "restored",
            "tombstone",
            "purged",
        ] {
            let dir = tempfile::tempdir()?;
            let root = dir.path();
            let mut db = store::open(root, "trial")?;
            let key = "orchard";
            let path = root.join("projects/orchard/memories.jsonl");
            fs::create_dir_all(path.parent().unwrap())?;
            let a = store::record(key, "a", "first");
            let b = store::record(key, "b", "second");
            let mut c = store::record(key, "c", "third");
            fs::write(&path, format!("{a}\n"))?;
            discover_project(&mut db, root, key)?;
            match mode {
                "revoke" => {
                    db.execute("INSERT INTO barrier VALUES('orchard','b',2)", [])?;
                }
                "restored" => {
                    db.execute("INSERT INTO meta VALUES('portable','true')", [])?;
                }
                "purged" => fs::write(root.join("obsidian-purged-ids.json"), "{}")?,
                "tombstone" => fs::write(root.join("recovery-revocations.json"), "{}")?,
                "retired" => c["status"] = json!("deleted"),
                "bad-revision" => c["revision"] = json!(2),
                "replay" => c = a.clone(),
                _ => (),
            }
            let mut payload = if mode == "reordered" {
                format!("{b}\n{a}\n{c}\n")
            } else {
                format!("{a}\n{b}\n{c}\n")
            };
            if mode == "partial" {
                payload.pop();
            }
            fs::write(&path, payload)?;
            for _ in 0..2 {
                discover_appends(&mut db, root, key)?;
                assert_eq!(store::find(&db, key, "a")?["content"], "first");
                for id in ["b", "c"] {
                    assert_eq!(
                        store::find(&db, key, id).is_ok(),
                        mode == "ok",
                        "{mode}/{id}"
                    )
                }
            }
        }
        Ok(())
    }
    #[test]
    fn late_import_does_not_override_existing_or_retracted_state() -> Result<()> {
        for mode in [
            "empty",
            "existing",
            "revoked",
            "portable",
            "other-project",
            "partial",
            "changed",
        ] {
            let dir = tempfile::tempdir()?;
            let root = dir.path();
            let mut db = store::open(root, "trial")?;
            let key = "orchard";
            let location = root.join("projects/orchard/memories.jsonl");
            fs::create_dir_all(location.parent().unwrap())?;
            let earlier = store::record(key, "earlier", "source");
            match mode {
                "existing" => store::append(&db, &earlier)?,
                "revoked" => {
                    db.execute("INSERT INTO barrier VALUES('orchard','later',1)", [])?;
                }
                "portable" => {
                    db.execute("INSERT INTO meta VALUES('portable','true')", [])?;
                }
                _ => (),
            }
            let row = store::record(key, "later", "new item");
            let mut payload = format!("{row}\n");
            if mode == "partial" {
                payload.push_str("{\"id\":")
            }
            if mode == "other-project" {
                payload.push_str(&format!("{}\n", store::record("other", "hidden", "hidden")))
            }
            fs::write(&location, &payload)?;
            let result = discover_project(&mut db, root, key);
            assert_eq!(result.is_err(), mode == "other-project");
            if mode == "changed" {
                fs::write(&location, format!("{earlier}\n"))?;
                discover_project(&mut db, root, key)?;
            }
            assert_eq!(store::find(&db, key, "earlier").is_ok(), mode == "existing");
            assert_eq!(
                store::find(&db, key, "later").is_ok(),
                matches!(mode, "empty" | "changed")
            );
            assert!(store::find(&db, "other", "hidden").is_err());
        }
        Ok(())
    }
}

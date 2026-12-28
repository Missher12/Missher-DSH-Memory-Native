use super::*;
pub const GLOBAL: &str = "@global";
// Windows does not support FlushFileBuffers on directory handles. Files
// themselves are flushed on every platform before publication.
pub(crate) fn sync_directory(dir: impl AsRef<Path>) -> Result<()> {
    #[cfg(unix)]
    fs::File::open(dir)?.sync_all()?;
    #[cfg(not(unix))]
    ensure!(dir.as_ref().is_dir(), "directory disappeared");
    Ok(())
}
pub(crate) fn create_private_dir(dir: &Path) -> Result<()> {
    // Only the profile owner may create parents. A late child must not
    // recreate a deleted data root.
    if let Err(e) = fs::create_dir(dir) {
        ensure!(
            e.kind() == std::io::ErrorKind::AlreadyExists && dir.symlink_metadata()?.is_dir(),
            "invalid engine directory: {e}"
        );
    }
    Ok(())
}
// Every connection, including a snapshot reader, needs the same path checks.
pub(crate) fn image(root: &Path) -> Result<PathBuf> {
    let dir = root.join(".memory3");
    ensure!(dir.symlink_metadata()?.is_dir(), "invalid engine directory");
    for f in [
        "memory.sqlite",
        "memory.sqlite-wal",
        "memory.sqlite-shm",
        "memory.sqlite-journal",
    ] {
        ensure!(!dir.join(f).is_symlink(), "symlink")
    }
    Ok(dir.join("memory.sqlite"))
}
pub fn open(root: &Path, owner: &str) -> Result<Connection> {
    let dir = root.join(".memory3");
    create_private_dir(&dir)?;
    let image = image(root)?;
    let building = !image.try_exists()?;
    stage(root, owner, &dir, &image)?;
    if building {
        release_staging_memory();
    }
    let mut db = Connection::open(dir.join("memory.sqlite"))?;
    // A writer doing several small commits can continually beat SQLite's
    // increasing 100 ms backoff. Short, de-synchronised waits let the next
    // connection take the lock between consecutive commits.
    db.busy_handler(Some(|trial| {
        if trial >= 1600 {
            return false;
        }
        let jitter = (u64::from(std::process::id()) + trial as u64 * 7) % 5;
        std::thread::sleep(std::time::Duration::from_millis(2 + jitter));
        true
    }))?;
    db.execute_batch("PRAGMA journal_mode=WAL;PRAGMA synchronous=FULL;PRAGMA foreign_keys=ON;PRAGMA cache_size=-8192;PRAGMA secure_delete=ON;")?;
    let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
    let version: i64 = tx.query_row("PRAGMA user_version", [], |r| r.get(0))?;
    if version == 0 {
        tx.execute_batch(include_str!("../migrations/001_core.sql"))?;
        tx.execute(
            "INSERT INTO meta VALUES('owner',?1),('settings','{}')",
            [owner],
        )?;
    } else {
        ensure!(version == 3, "schema mismatch")
    }
    ensure!(
        tx.query_row("SELECT v FROM meta WHERE k='owner'", [], |r| r
            .get::<_, String>(0))?
            == owner,
        "profile conflict"
    );
    tx.commit()?;
    Ok(db)
}
pub fn scope(v: &Value) -> Result<&str> {
    match s(v, "scope") {
        "global" if v["projectKey"].is_null() => Ok(GLOBAL),
        "project" if valid(s(v, "projectKey")) => Ok(s(v, "projectKey")),
        _ => bail!("invalid scope"),
    }
}
pub fn find(db: &Connection, key: &str, id: &str) -> Result<Value> {
    parse(
        db.query_row(
            "SELECT body FROM revisions WHERE head=1 AND scope=? AND id=?",
            params![key, id],
            |r| r.get(0),
        )
        .context("memory not found")?,
    )
}
pub fn append(db: &Connection, v: &Value) -> Result<()> {
    insert(db, v, None)?;
    let key = scope(v)?;
    if key != GLOBAL {
        db.prepare_cached("INSERT OR REPLACE INTO meta VALUES(?,?)")?
            .execute(params![
                format!("project-modified:{key}"),
                now().to_string()
            ])?;
    }
    Ok(())
}
// An import supplies the previous head from its per-scope map. The migration
// already validated purges and revocations against the frozen input.
pub fn insert(db: &Connection, v: &Value, previous: Option<i64>) -> Result<()> {
    let key = scope(v)?;
    let id = s(v, "id");
    let rev = v["revision"].as_i64().context("revision")?;
    let status = s(v, "status");
    let kind = s(v, "kind");
    ensure!(
        previous.is_some()
            || !db
                .prepare_cached("SELECT 1 FROM meta WHERE k=?")?
                .exists([format!("purge:{id}")])?,
        "purged"
    );
    ensure!(
        valid(id)
            && rev > 0
            && matches!(
                status,
                "active" | "archived" | "candidate" | "deleted" | "superseded"
            )
            && matches!(kind, "fact" | "decision" | "preference" | "episode"),
        "invalid revision"
    );
    let body = v.to_string();
    if previous.is_none_or(|r| r >= rev)
        && let Some(prev) = db
            .prepare_cached("SELECT body FROM revisions WHERE scope=? AND id=? AND rev=?")?
            .query_row(params![key, id, rev], |r| r.get::<_, String>(0))
            .optional()?
    {
        ensure!(prev == body || parse(prev)? == *v, "revision conflict");
        return Ok(());
    }
    let old = if let Some(old) = previous {
        old
    } else {
        db.prepare_cached("SELECT rev FROM revisions WHERE scope=? AND id=? AND head=1")?
            .query_row([key, id], |r| r.get::<_, i64>(0))
            .optional()?
            .unwrap_or(0)
    };
    let head = rev > old;
    if head && old > 0 {
        db.prepare_cached("UPDATE revisions SET head=0 WHERE scope=? AND id=? AND head=1")?
            .execute([key, id])?;
    }
    let hash = checked_hash(v)?;
    let blocked: bool = previous.is_none()
        && db
            .prepare_cached(
                "SELECT EXISTS(SELECT 1 FROM barrier WHERE scope=? AND id=? AND rev>=?)",
            )?
            .query_row(params![key, id, rev], |r| r.get(0))?;
    if blocked && status != "deleted" {
        bail!("revoked revision")
    }
    db.prepare_cached("INSERT INTO revisions(scope,id,rev,head,status,kind,topic,updated,confidence,hash,body) VALUES(?,?,?,?,?,?,?,?,?,?,?)")?.execute(params![key,id,rev,head,status,kind,v["topic"].as_str(),v["updatedAt"].as_i64().unwrap_or_default(),v["confidence"].as_f64().unwrap_or(0.5),hash,body])?;
    let seq = db.last_insert_rowid();
    if let Some(refs) = v["sourceRefs"].as_array() {
        for r in refs {
            if let Some(src) = r["sourceId"].as_str() {
                db.prepare_cached("INSERT OR IGNORE INTO refs VALUES(?,?)")?
                    .execute(params![seq, src])?;
            }
        }
    }
    // Migration provides previous and builds all postings in one pass
    // before committing. A live update must be searchable immediately.
    if previous.is_none() && head && status == "active" {
        search::index(db, seq, v)?
    }
    Ok(())
}
pub fn record(key: &str, id: &str, content: &str) -> Value {
    let at = now();
    let text = norm(content);
    json!({"id":id,"scope":if key==GLOBAL{"global"}else{"project"},"projectKey":if key==GLOBAL{None}else{Some(key)},"kind":"fact","status":"active","revision":1,"content":text,"contentHash":sha(&text),"tags":[],"topic":null,"pinned":false,"confidence":1.0,"importance":0.7,"sourceRefs":[],"createdAt":at,"observedAt":at,"updatedAt":at,"recallCount":0,"evidenceRole":"user","quoted":false})
}
pub fn save(db: &mut Connection, i: &Value) -> Result<Value> {
    let key = identity(&i["session"])?;
    let sid = s(&i["session"], "id");
    let token = sha(json!([key, sid, i["event"]]).to_string());
    let hash = sha(i.to_string());
    ensure!(
        !s(i, "event").is_empty() && !s(i, "content").trim().is_empty(),
        "incomplete"
    );
    // Replaying a confirmed event needs no writer lock. Keep the second
    // check in the transaction for simultaneous first insertions.
    if let Some((digest, receipt)) = db
        .prepare_cached("SELECT digest,receipt FROM applied_ops WHERE k=?")?
        .query_row([&token], |r| {
            Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?))
        })
        .optional()?
    {
        ensure!(digest == hash, "event conflict");
        return parse(receipt);
    }
    let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
    if let Some((digest, result)) = tx
        .query_row(
            "SELECT digest,receipt FROM applied_ops WHERE k=?",
            [&token],
            |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?)),
        )
        .optional()?
    {
        ensure!(digest == hash, "event conflict");
        return parse(result);
    }
    let v = records::restore(
        &json!({"id":i["id"],"kind":i["kind"].as_str().unwrap_or("fact"),"content":i["content"],"scope":"project","projectKey":key,"evidenceRole":"user","tags":i["tags"],"topic":i["topic"],"pinned":i["pinned"],"importance":i["importance"].as_f64().unwrap_or(0.7),"confidence":1.0}),
        &Value::Null,
    )?;
    append(&tx, &v)?;
    let receipt = json!({"revision":1,"id":v["id"],"projectKey":key});
    tx.execute(
        "INSERT INTO applied_ops VALUES(?,?,?)",
        params![token, hash, receipt.to_string()],
    )?;
    tx.commit()?;
    Ok(receipt)
}

// A first import has no committed readers. Prepare the initial image separately,
// verify the complete input, then publish without replacing another writer.
fn stage(root: &Path, owner: &str, dir: &Path, target: &Path) -> Result<()> {
    if target.try_exists()? || (!root.join("projects").exists() && !root.join("global").exists()) {
        return Ok(());
    }
    // Bound the initial pager by source volume. Stream legacy scopes and
    // terms so there is no duplicate corpus or second FTS staging table.
    // Large imports already have a private unpublished file. Give
    // SQLite a bounded pager there instead of keeping a full RAM image
    // alongside its FTS projection and the first-query preview.
    const MAX_INPUT: u64 = 24 * 1024 * 1024;
    let mut paths = vec![root.to_path_buf()];
    let mut size = 0u64;
    while let Some(p) = paths.pop() {
        if p == dir || p == root.join(".memory3-queue") {
            continue;
        }
        let info = p.symlink_metadata()?;
        ensure!(!info.is_symlink(), "legacy symlink");
        if info.is_dir() {
            for f in fs::read_dir(p)? {
                paths.push(f?.path());
            }
        } else {
            size = size.saturating_add(info.len())
        }
        if size >= MAX_INPUT {
            break;
        }
    }
    let memory = size < MAX_INPUT;
    publish(dir, target, |file| {
        let mut stage = if memory {
            Connection::open_in_memory()?
        } else {
            Connection::open(file)?
        };
        stage.execute_batch(
            "PRAGMA page_size=32768;PRAGMA foreign_keys=ON;PRAGMA synchronous=FULL;",
        )?;
        stage.execute_batch(include_str!("../migrations/001_core.sql"))?;
        stage.execute(
            "INSERT INTO meta VALUES('owner',?1),('settings','{}')",
            [owner],
        )?;
        insights::install(&stage)?;
        migration::load(&mut stage, root)?;
        config::settings(&stage, &Value::Null)?;
        if memory {
            write_image(&stage, file)?
        }
        Ok(())
    })
}

/// Seal an immutable copy of the same import used for the first read.
/// A new read of the grant directory on a slower disk can see a different
/// generation. Publishing that second import would make receipts inconsistent.
pub fn snapshot(db: &Connection) -> Result<Connection> {
    let mut frozen = Connection::open_in_memory()?;
    {
        let backup = rusqlite::backup::Backup::new(db, &mut frozen)?;
        ensure!(
            matches!(backup.step(-1)?, rusqlite::backup::StepResult::Done),
            "incomplete preview snapshot"
        );
    }
    Ok(frozen)
}
pub fn publish_snapshot(root: &Path, db: Connection) -> Result<()> {
    let dir = root.join(".memory3");
    create_private_dir(&dir)?;
    publish(&dir, &dir.join("memory.sqlite"), |file| {
        write_image(&db, file)
    })
}
fn write_image(stage: &Connection, file: &Path) -> Result<()> {
    use std::io::{BufWriter, Write};
    let count: i64 = stage.query_row("PRAGMA page_count", [], |r| r.get(0))?;
    let mut writer =
        BufWriter::with_capacity(2 * 1024 * 1024, fs::File::options().write(true).open(file)?);
    let mut stmt = stage.prepare("SELECT pgno,data FROM sqlite_dbpage('main') ORDER BY pgno")?;
    let mut rows = stmt.query([])?;
    let mut written = 0;
    while let Some(row) = rows.next()? {
        written += 1;
        ensure!(row.get::<_, i64>(0)? == written, "missing page");
        writer.write_all(row.get_ref(1)?.as_blob()?)?;
    }
    ensure!(count == written && count > 0, "incomplete database image");
    writer.flush()?;
    Ok(())
}
fn publish(dir: &Path, target: &Path, fill: impl FnOnce(&Path) -> Result<()>) -> Result<()> {
    let nonce: String =
        Connection::open_in_memory()?
            .query_row("SELECT lower(hex(randomblob(12)))", [], |r| r.get(0))?;
    let file = dir.join(format!("{nonce}.stage"));
    struct Staging(PathBuf);
    impl Drop for Staging {
        fn drop(&mut self) {
            let _ = fs::remove_file(&self.0);
        }
    }
    fs::File::create_new(&file)?;
    let _cleanup = Staging(file.clone());
    fill(&file)?;
    fs::File::options().write(true).open(&file)?.sync_all()?;
    let published = fs::hard_link(&file, target);
    drop(_cleanup);
    if let Err(err) = published {
        ensure!(
            err.kind() == std::io::ErrorKind::AlreadyExists,
            "failed publication: {err}"
        )
    }
    store::sync_directory(dir)?;
    Ok(())
}

// Importing and sorting a large first image can leave empty malloc regions
// resident long after the staging connection has been dropped. Request a
// trim only on that transition, never during hot queries.
pub(crate) fn release_staging_memory() {
    #[cfg(target_os = "macos")]
    {
        unsafe extern "C" {
            fn malloc_zone_pressure_relief(zone: *mut std::ffi::c_void, goal: usize) -> usize;
        }
        // SAFETY: malloc/malloc.h documents NULL as "all zones" and 0
        // as maximal relief. No application pointers cross this boundary.
        unsafe {
            malloc_zone_pressure_relief(std::ptr::null_mut(), 0);
        }
    }
    #[cfg(all(target_os = "linux", target_env = "gnu"))]
    {
        unsafe extern "C" {
            fn malloc_trim(pad: usize) -> std::ffi::c_int;
        }
        // SAFETY: GNU libc releases unused pages. No pointers are passed.
        unsafe {
            malloc_trim(0);
        }
    }
}

pub(crate) fn checked_hash(v: &Value) -> Result<String> {
    let text = s(v, "content");
    let hash = sha(norm(text));
    ensure!(
        v["contentHash"].is_null() || v["contentHash"] == hash,
        "content digest mismatch"
    );
    Ok(hash)
}

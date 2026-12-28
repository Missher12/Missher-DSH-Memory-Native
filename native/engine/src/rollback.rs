//! Offline downgrade. Freeze writers, preserve a full current-engine snapshot,
//! build a separate v2 tree and publish the pair only after verification.
use super::*;
use flate2::{Compression, write::GzEncoder};
use recovery::staging::Staging;
use rusqlite::DatabaseName;
use std::{
    collections::BTreeMap,
    io::{BufWriter, Write},
};
fn put(stage: &mut Staging, root: &Path, name: &str, data: impl AsRef<[u8]>) -> Result<()> {
    let rel = Path::new(name);
    ensure!(
        recovery::manifest::relative(name)
            && rel
                .components()
                .all(|c| matches!(c, std::path::Component::Normal(_))),
        "unsafe legacy path"
    );
    let path = root.join(rel);
    let mut f = stage.create(path)?;
    f.write_all(data.as_ref())?;
    // These files are private staging data on one volume. On macOS use
    // fsync for each member, then the full device barrier on the manifest
    // below, before exposing either the snapshot or the legacy projection.
    #[cfg(target_os = "macos")]
    rustix::fs::fsync(&f)?;
    #[cfg(not(target_os = "macos"))]
    f.sync_all()?;
    Ok(())
}
fn project(key: &str) -> Value {
    if key == store::GLOBAL {
        Value::Null
    } else {
        json!(key)
    }
}
fn metadata(db: &Connection, name: &str) -> Result<String> {
    Ok(db.query_row("SELECT v FROM meta WHERE k=?", [name], |r| r.get(0))?)
}
fn journals(db: &Connection, stage: &mut Staging, root: &Path) -> Result<()> {
    let mut stmt=db.prepare("SELECT id,data FROM sources WHERE NOT EXISTS(SELECT 1 FROM denied WHERE id=sources.id) ORDER BY id")?;
    let mut rows = stmt.query([])?;
    while let Some(r) = rows.next()? {
        let id: String = r.get(0)?;
        let mut v = parse(r.get(1)?)?;
        let path = format!("capture/sources/{id}.json");
        ensure!(valid(&id) && v["id"] == id, "bad source");
        if db
            .prepare_cached("SELECT 1 FROM legacy WHERE path=?")?
            .exists([&path])?
        {
            continue;
        }
        let key = s(&v, "projectKey");
        if let Some(grant) = db
            .query_row(
                "SELECT v FROM meta WHERE k=?",
                [format!("local-grant:{key}:{id}")],
                |r| r.get::<_, String>(0),
            )
            .optional()?
        {
            ensure!(
                valid(key) && parse(grant.clone())?["textHash"] == v["textHash"],
                "bad source grant"
            );
            put(
                stage,
                root,
                &format!("capture/recall-grants/{key}/{id}.json"),
                grant,
            )?;
        }
        let text = v["text"].take();
        let text = text.as_str().context("missing text")?;
        ensure!(v["textHash"] == sha(text), "source mismatch");
        v.as_object_mut().unwrap().remove("text");
        v["compressed"] = json!(true);
        v["textBytes"] = json!(text.len());
        v["chars"] = json!(text.encode_utf16().count());
        v["identityKind"] = json!("message-id");
        let mut zip = GzEncoder::new(Vec::new(), Compression::fast());
        zip.write_all(text.as_bytes())?;
        put(stage, root, &format!("{path}.gz"), zip.finish()?)?;
        put(stage, root, &path, v.to_string())?;
    }
    let mut original: Vec<u8> = db
        .query_row(
            "SELECT content FROM legacy WHERE path='capture/capture-tasks.jsonl'",
            [],
            |r| r.get(0),
        )
        .optional()?
        .unwrap_or_default();
    let mut latest = HashMap::new();
    for line in std::str::from_utf8(&original)?
        .lines()
        .filter(|s| !s.trim().is_empty())
    {
        let v: Value = serde_json::from_str(line)?;
        latest.insert(s(&v, "id").to_owned(), v);
    }
    if !original.is_empty() && !original.ends_with(b"\n") {
        original.push(b'\n')
    }
    let mut stmt=db.prepare("SELECT t.id,t.scope,t.sid,t.src,t.state,t.attempt,t.part,t.data,s.data,t.due,(SELECT count(*) FROM tasks t2 WHERE t2.src=t.src) FROM tasks t LEFT JOIN sources s ON t.src=s.id ORDER BY t.rowid")?;
    let mut rows = stmt.query([])?;
    while let Some(r) = rows.next()? {
        let id: String = r.get(0)?;
        let state: String = r.get(4)?;
        let d = parse(r.get(7)?)?;
        if let Some(old) = latest.get(&id) {
            // Original tasks include recovery evidence and route metadata. Only
            // append transitions actually applied by the current engine.
            if d["legacy"] != true
                || old["status"] == state
                || !matches!(&*state, "done" | "partial" | "skipped")
            {
                continue;
            }
            let mut v = old.clone();
            v["status"] = json!(state);
            v["revision"] = json!(old["revision"].as_i64().context("old revision")? + 1);
            v["completedAt"] = json!(now());
            writeln!(original, "{v}")?;
            continue;
        }
        let src: String = r.get(3)?;
        let source = parse(r.get(8)?)?;
        let text = s(&source, "text");
        let offset = |k: &str| -> Result<usize> {
            Ok(text
                .get(..d[k].as_u64().context("offset")? as usize)
                .context("invalid source boundary")?
                .encode_utf16()
                .count())
        };
        let attempt: i64 = r.get(5)?;
        let (status, call) = match &*state {
            "done" | "partial" | "skipped" => (state.as_str(), "completed"),
            "pending" if attempt == 0 => ("pending", "idle"),
            "retry" => ("failed", "failed"),
            // Never let v2 dispatch another call for an uncertain result.
            _ => ("unknown", "unknown"),
        };
        let v = json!({"id":id,"status":status,"callState":call,"attempts":attempt,"revision":attempt+1,
      "sessionId":r.get::<_,String>(2)?,"projectKey":r.get::<_,String>(1)?,"sourceIds":[src],
      "createdAt":source["at"],"updatedAt":now(),"nextAttemptAt":r.get::<_,i64>(9)?,
      "segment":{"index":r.get::<_,i64>(6)?,"total":r.get::<_,i64>(10)?,
        "entries":[{"sourceId":src,"from":offset("start")?,"to":offset("end")?}]}});
        writeln!(original, "{v}")?;
    }
    if !original.is_empty() {
        put(stage, root, "capture/capture-tasks.jsonl", original)?
    }
    Ok(())
}
fn project_v2(db: &Connection, stage: &mut Staging, root: &Path) -> Result<usize> {
    let owner = metadata(db, "owner")?;
    let mut policies = BTreeMap::<String, String>::new();
    let mut stmt = db.prepare("SELECT substr(k,8),v FROM meta WHERE k GLOB 'policy:*'")?;
    let mut rows = stmt.query([])?;
    while let Some(r) = rows.next()? {
        let pair = parse(r.get(0)?)?;
        let p = r.get::<_, String>(1)?;
        let path = format!(
            "session-policy/{}.json",
            sha(json!([owner, pair[1]]).to_string())
        );
        if let Some(prev) = policies.insert(path, p.clone()) {
            ensure!(p == prev, "incompatible session policies")
        }
    }
    let mut stmt = db.prepare("SELECT path,sha,content FROM legacy WHERE content IS NOT NULL")?;
    let mut rows = stmt.query([])?;
    while let Some(r) = rows.next()? {
        let name: String = r.get(0)?;
        if name == "usage.jsonl" {
            continue;
        }
        if policies.contains_key(&name)
            || matches!(
                name.as_str(),
                "settings.json" | "recovery-revocations.json" | "capture/capture-tasks.jsonl"
            )
        {
            continue;
        }
        if name.starts_with("knowledge/")
            && db
                .prepare_cached("SELECT 1 FROM sync WHERE path=?")?
                .exists([format!("knowledge:{}", &name[10..])])?
        {
            continue;
        }
        if let Some(file) = name.strip_prefix("capture/sources/") {
            let id = file.split('.').next().unwrap_or("");
            if db
                .prepare_cached("SELECT 1 FROM denied WHERE id=?")?
                .exists([id])?
            {
                continue;
            }
        }
        let bytes = r.get_ref(2)?.as_blob()?;
        ensure!(sha(bytes) == r.get::<_, String>(1)?, "legacy digest");
        put(stage, root, &name, bytes)?;
    }
    for (path, data) in policies {
        put(stage, root, &path, data)?
    }
    put(stage, root, "settings.json", metadata(db, "settings")?)?;
    let mut records = vec![];
    let mut stmt = db.prepare("SELECT scope,id,rev FROM barrier ORDER BY scope,id")?;
    let mut rows = stmt.query([])?;
    while let Some(r) = rows.next()? {
        records.push(json!({"id":r.get::<_,String>(1)?,"projectKey":project(&r.get::<_,String>(0)?),"revision":r.get::<_,i64>(2)?,"at":now()}))
    }
    let mut denied = vec![];
    let mut stmt = db.prepare("SELECT id FROM denied ORDER BY id")?;
    let mut rows = stmt.query([])?;
    while let Some(r) = rows.next()? {
        let id: String = r.get(0)?;
        ensure!(
            id.len() == 28
                && id.starts_with("src_")
                && id[4..]
                    .bytes()
                    .all(|b| b.is_ascii_hexdigit() && !b.is_ascii_uppercase()),
            "invalid revoked source"
        );
        put(
            stage,
            root,
            &format!("capture/sources/{id}.recall-blocked"),
            "1",
        )?;
        denied.push(id)
    }
    put(
        stage,
        root,
        "recovery-revocations.json",
        json!({"version":1,"records":records,"deniedSources":denied}).to_string(),
    )?;
    let mut count = 0;
    let mut scopes = db.prepare("SELECT DISTINCT scope FROM revisions ORDER BY scope")?;
    let mut keys = scopes.query([])?;
    while let Some(r) = keys.next()? {
        let scope: String = r.get(0)?;
        ensure!(scope == store::GLOBAL || valid(&scope), "bad scope");
        let folder = if scope == store::GLOBAL {
            root.join("global")
        } else {
            root.join("projects").join(&scope)
        };
        let mut out =
            BufWriter::with_capacity(512 * 1024, stage.create(folder.join("memories.jsonl"))?);
        let mut stmt = db.prepare("SELECT body FROM revisions WHERE scope=? ORDER BY seq")?;
        let mut rows = stmt.query([&scope])?;
        while let Some(row) = rows.next()? {
            let line = row.get_ref(0)?.as_str()?;
            writeln!(out, "{line}")?;
            count += 1;
        }
        out.flush()?;
        out.get_ref().sync_all()?;
    }
    let mut usage: Vec<u8> = db
        .query_row(
            "SELECT content FROM legacy WHERE path='usage.jsonl'",
            [],
            |r| r.get(0),
        )
        .optional()?
        .unwrap_or_default();
    if !usage.is_empty() && !usage.ends_with(b"\n") {
        usage.push(b'\n')
    }
    let mut stmt = db.prepare("SELECT data FROM metrics ORDER BY at,rowid")?;
    let mut rows = stmt.query([])?;
    while let Some(r) = rows.next()? {
        writeln!(usage, "{}", r.get_ref(0)?.as_str()?)?;
    }
    if !usage.is_empty() {
        put(stage, root, "usage.jsonl", usage)?
    }
    journals(db, stage, root)?;
    for v in knowledge::notes(db)? {
        let data = knowledge::markdown(&v)?;
        put(stage, root, &format!("knowledge/{}", s(&v, "file")), data)?
    }
    Ok(count)
}
impl Engine {
    pub fn rollback(&mut self, i: &Value) -> Result<Value> {
        let dest = config::empty_destination(s(i, "dest"), &self.root)?;
        let queue = self.root.join(".memory3-queue");
        ensure!(
            self.pending.is_empty() && (!queue.try_exists()? || queue.read_dir()?.next().is_none()),
            "unfinished turn"
        );
        let tx = self
            .db
            .transaction_with_behavior(TransactionBehavior::Immediate)?;
        ensure!(
            !tx.prepare("SELECT 1 FROM tasks WHERE state IN ('requested','received')")?
                .exists([])?,
            "requests in flight"
        );
        if let Some(owner) = &self.dispatch {
            owner.require_idle()?;
        }
        let mut expected = tx
            .prepare("SELECT path,sha FROM legacy")?
            .query_map([], |r| {
                Ok((
                    PathBuf::from(r.get::<_, String>(0)?),
                    r.get::<_, String>(1)?,
                ))
            })?
            .collect::<rusqlite::Result<BTreeMap<_, _>>>()?;
        // V3 can create local mirrors. Accept specifically identified
        // documents only. The second scan must see exactly the same bytes.
        for note in knowledge::notes(&tx)? {
            if let Some(hash) = note["localMarkdownDigest"].as_str() {
                expected.insert(
                    PathBuf::from("knowledge").join(s(&note, "file")),
                    hash.to_owned(),
                );
            }
        }
        {
            let mut mirrors=tx.prepare("SELECT path,json_extract(data,'$.localMarkdownDigest') FROM sync WHERE path LIKE 'knowledge:%' AND json_extract(data,'$.localMarkdownDigest') IS NOT NULL")?;
            let mut rows = mirrors.query([])?;
            while let Some(row) = rows.next()? {
                let key: String = row.get(0)?;
                let file = key.strip_prefix("knowledge:").context("invalid note")?;
                ensure!(
                    file.ends_with(".md") && !file.contains(['/', '\\']),
                    "invalid note"
                );
                expected
                    .entry(PathBuf::from("knowledge").join(file))
                    .or_insert(row.get(1)?);
            }
        }
        // Mirror files are write-through compatibility receipts, not legacy
        // inputs. Preserve only the exact files published by this database.
        let mut mirrors = Vec::new();
        {
            let mut stmt =
                tx.prepare("SELECT substr(k,15),v FROM meta WHERE k GLOB 'report-digest:*'")?;
            let mut rows = stmt.query([])?;
            while let Some(r) = rows.next()? {
                let id: String = r.get(0)?;
                ensure!(
                    id.len() == 64 && id.bytes().all(|b| b.is_ascii_hexdigit()),
                    "invalid mirror id"
                );
                let name = format!("recall-reports/{id}.json");
                let hash: String = r.get(1)?;
                ensure!(
                    expected
                        .insert(PathBuf::from(&name), hash.clone())
                        .is_none(),
                    "legacy report conflict"
                );
                mirrors.push((name, hash));
            }
        }
        let check = || -> Result<()> {
            ensure!(migration::scan(&self.root)? == expected, "legacy changed");
            Ok(())
        };
        check()?;
        let tag: String = tx.query_row("SELECT lower(hex(randomblob(16)))", [], |r| r.get(0))?;
        let work = dest.join(format!(".stage-{tag}"));
        let mut stage = Staging::new(work.clone())?;
        let root = work.join("v2");
        let file = work.join("snapshot/.memory3/memory.sqlite");
        drop(stage.create(&file)?);
        let source = Connection::open_with_flags(
            self.root.join(".memory3/memory.sqlite"),
            rusqlite::OpenFlags::SQLITE_OPEN_READ_ONLY,
        )?;
        source
            .backup(DatabaseName::Main, &file, None)
            .map_err(recovery::copy_error)?;
        let copy = Connection::open(&file)?;
        knowledge::freeze_notes(&source, &copy)?;
        copy.execute_batch("PRAGMA journal_mode=DELETE;PRAGMA synchronous=FULL;INSERT OR REPLACE INTO meta VALUES('portable','true');")?;
        recovery::verify(&copy)?;
        let count = project_v2(&copy, &mut stage, &root)?;
        for (name, hash) in mirrors {
            let source = self.root.join(&name);
            ensure!(!source.ancestors().any(Path::is_symlink), "report link");
            let bytes = fs::read(source)?;
            ensure!(sha(&bytes) == hash, "report changed");
            put(&mut stage, &root, &name, bytes)?;
        }
        let manifest = json!({"format":1,"revisions":count,"sqlite":recovery::digest(&file)?,"files":migration::scan(&root)?});
        copy.close().map_err(|(_, err)| err)?;
        put(&mut stage, &work, "manifest.json", manifest.to_string())?;
        fs::File::options()
            .write(true)
            .open(work.join("manifest.json"))?
            .sync_all()?;
        check()?;
        let final_dir = dest.join(format!("rollback-{tag}"));
        stage.publish(&final_dir, true)?;
        tx.commit()?;
        Ok(
            json!({"root":final_dir.join("v2"),"snapshot":final_dir.join("snapshot"),"manifest":final_dir.join("manifest.json"),"revisions":count}),
        )
    }
}

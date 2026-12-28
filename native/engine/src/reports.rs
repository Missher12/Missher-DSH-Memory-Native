//! Read-compatible V2 reports. Only replace files that we published, never
//! write through an existing legacy path or trust this mirror as authority.
use super::*;
use std::io::Write;
pub(crate) mod contract;
pub(crate) mod legacy;
#[cfg(unix)]
use std::os::unix::fs::OpenOptionsExt;
const LIMIT: u64 = 8 * 1024 * 1024;

// A pending host turn has no durable SQLite receipt until turn/end. An
// independent writer (e.g. E5), unlike an edit to its evidence, must not
// make the live usage disappear. Recheck grants, the exact revision and any
// newer receipt for this session. Never resurrect a withdrawn grant.
fn still_pending(db: &Connection, root: &Path, key: &str, sid: &str, r: &Value) -> Result<bool> {
    let grant = dispatch::policy(db, key, sid)?;
    let at = r["at"].as_i64().context("receipt time")?;
    if grant["read"] != true || grant["write"] != true
        || grant["writeFrom"].as_i64().is_some_and(|start| at <= start)
        || r["projectKey"] != key
        || db.prepare_cached("SELECT 1 FROM reports WHERE scope=? AND sid=? AND coalesce(json_extract(data,'$.usageAt'),json_extract(data,'$.at')) > ?")?
            .exists(params![key,sid,at])? {
        return Ok(false);
    }
    Ok(recall::valid_report(db, key, r)? && provenance::allowed_report(root, r)?)
}

impl Engine {
    pub(super) fn invalidate_reports(&mut self) {
        let db = &self.db;
        let root = &self.root;
        let enabled = self.settings["injectEnabled"] == true;
        self.reports.retain(|(key, sid), r| {
            enabled
                && r["outcome"] == "pending"
                && still_pending(db, root, key, sid, r).unwrap_or(false)
        });
    }

    pub(super) fn cache_report(&mut self, pair: (String, String), r: Value) {
        // Trim completed receipts in batches. Live turns are owned by the
        // host until completion or replacement, independent of cache pressure.
        let n = self.reports.len();
        if n > 0 && n.is_multiple_of(512) && !self.reports.contains_key(&pair) {
            self.reports
                .retain(|_, entry| entry["outcome"] == "pending");
        }
        self.reports.insert(pair, r);
    }
}

fn directory(db: &Connection) -> Result<Option<(PathBuf, String)>> {
    let Some(root) = provenance::root(db) else {
        return Ok(None);
    };
    // Only migrated V2 stores have V2 readers. Native-only libraries do
    // not expose a second history or create legacy report directories.
    if !db
        .prepare_cached("SELECT 1 FROM legacy WHERE path='meta.json'")?
        .exists([])?
        || db.is_readonly(rusqlite::DatabaseName::Main)?
        || db
            .path()
            .is_none_or(|p| Path::new(p) != root.join(".memory3/memory.sqlite"))
        || db
            .prepare_cached("SELECT 1 FROM meta WHERE k='portable'")?
            .exists([])?
    {
        return Ok(None);
    }
    let dir = root.join("recall-reports");
    ensure!(
        !dir.ancestors().any(Path::is_symlink),
        "linked report directory"
    );
    let owner = db.query_row("SELECT v FROM meta WHERE k='owner'", [], |r| {
        r.get::<_, String>(0)
    })?;
    Ok(Some((dir, owner)))
}
fn owned(db: &Connection, path: &Path, owner: &str, id: &str) -> Result<Option<Value>> {
    if path.is_symlink() || !path.is_file() || path.metadata()?.len() > LIMIT {
        return Ok(None);
    }
    // A copied or edited JSON marker is not permission to replace or prune a
    // user's file. Require the byte digest recorded at our last publication.
    let data = fs::read(path)?;
    if !db
        .prepare_cached("SELECT 1 FROM meta WHERE k=? AND v=?")?
        .exists(params![format!("report-digest:{id}"), sha(&data)])?
    {
        return Ok(None);
    }
    let Ok(value) = serde_json::from_slice::<Value>(&data) else {
        return Ok(None);
    };
    Ok((value["version"] == 1
        && value["memoryWriter"] == "native-v3"
        && value["sessionKey"] == id
        && value["profileIdentity"] == owner
        && value["projectKey"] == value["report"]["projectKey"])
        .then_some(value))
}
fn encode(report: &Value) -> Result<Value> {
    let mut r = report.clone();
    legacy::project(&mut r);
    for p in r["questions"].as_array_mut().context("report questions")? {
        for k in ["hits", "injected", "notInjected"] {
            for h in p[k].as_array_mut().context("report citations")? {
                if !h["sourceRefs"].is_array() {
                    h["sourceRefs"] = json!([])
                }
                if h["kind"] == "knowledge"
                    && let Some(rev) = h["revision"].as_str()
                {
                    let compact = u64::from_str_radix(rev.get(..13).context("note revision")?, 16)?;
                    h["nativeRevision"] = h["revision"].clone();
                    h["revision"] = json!(compact + 1)
                }
                ensure!(
                    h["revision"].as_u64().is_some_and(|v| v > 0),
                    "invalid report revision"
                )
            }
        }
    }
    Ok(r)
}
pub(crate) fn publish(db: &Connection, sid: &str, r: &Value) -> Result<()> {
    if r["private"] != false || r["routine"] == true || sid.is_empty() || !valid(s(r, "projectKey"))
    {
        return Ok(());
    }
    let Some((dir, owner)) = directory(db)? else {
        return Ok(());
    };
    let id = sha(sid);
    if db
        .prepare_cached("SELECT 1 FROM legacy WHERE path=?")?
        .exists([format!("recall-reports/{id}.json")])?
    {
        return Ok(());
    }
    let path = dir.join(format!("{id}.json"));
    if !dir.try_exists()? {
        fs::create_dir(&dir)?
    }
    let previous = owned(db, &path, &owner, &id)?;
    if path.try_exists()? && previous.is_none() || path.is_symlink() {
        return Ok(());
    }
    if let Some(prev) = previous.as_ref() {
        let old = &prev["report"];
        if old["at"].as_i64() > r["at"].as_i64()
            || old["at"] == r["at"] && old["outcome"] != "pending" && r["outcome"] == "pending"
        {
            return Ok(());
        }
    }
    let report = encode(r)?;
    ensure!(contract::report(&report), "invalid report envelope");
    let mut envelope = json!({"version":1,"profileIdentity":owner,"memoryWriter":"native-v3","sessionKey":id,"projectKey":r["projectKey"],"report":report});
    let previous_counts = previous
        .as_ref()
        .filter(|p| p["projectKey"] == r["projectKey"])
        .map(|p| {
            p.get("injections")
                .cloned()
                .unwrap_or_else(|| contract::rollup(&p["report"], &Value::Null))
        })
        .unwrap_or(Value::Null);
    envelope["injections"] = contract::rollup(&report, &previous_counts);
    let mut data = serde_json::to_vec(&envelope)?;
    if data.len() as u64 > LIMIT {
        envelope.as_object_mut().unwrap().remove("injections");
        data = serde_json::to_vec(&envelope)?;
    }
    if data.len() as u64 > LIMIT {
        return Ok(());
    }
    let stage = dir.join(format!(".{id}.{}.{}.tmp", std::process::id(), now()));
    let mut options = fs::OpenOptions::new();
    #[cfg(unix)]
    options.mode(0o600);
    let mut writer = options.create_new(true).write(true).open(&stage)?;
    let result = (|| -> Result<()> {
        writer.write_all(&data)?;
        writer.sync_all()?;
        drop(writer);
        if previous.is_none() {
            fs::hard_link(&stage, &path)?
        } else if previous == owned(db, &path, &owner, &id)? {
            fs::rename(&stage, &path)?
        } else {
            bail!("report replaced during publication")
        }
        store::sync_directory(&dir)?;
        // Only a digest committed by this profile can extend the original
        // migration manifest. A self-asserted memoryWriter field is insufficient.
        db.execute(
            "INSERT OR REPLACE INTO meta VALUES(?,?)",
            params![format!("report-digest:{id}"), sha(&data)],
        )?;
        Ok(())
    })();
    let _ = fs::remove_file(&stage);
    result
}
// This runs on explicit removal and edit, never on a warm query.
pub(crate) fn prune(db: &Connection) -> Result<()> {
    let Some((dir, owner)) = directory(db)? else {
        return Ok(());
    };
    if !dir.try_exists()? {
        return Ok(());
    }
    for f in fs::read_dir(&dir)? {
        let f = f?;
        let path = f.path();
        let Some(id) = path
            .file_stem()
            .and_then(|x| x.to_str())
            .filter(|x| x.len() == 64 && x.bytes().all(|c| c.is_ascii_hexdigit()))
        else {
            continue;
        };
        if path.extension().is_none_or(|ext| ext != "json")
            || db
                .prepare_cached("SELECT 1 FROM legacy WHERE path=?")?
                .exists([format!("recall-reports/{id}.json")])?
        {
            continue;
        }
        let Some(v) = owned(db, &path, &owner, id)? else {
            continue;
        };
        let mut r = v["report"].clone();
        let key = s(&v, "projectKey");
        for p in r["questions"].as_array_mut().into_iter().flatten() {
            for k in ["hits", "injected", "notInjected"] {
                for h in p[k].as_array_mut().into_iter().flatten() {
                    if h["nativeRevision"].is_string() {
                        h["revision"] = h["nativeRevision"].clone();
                    }
                }
            }
        }
        if !recall::valid_report(db, key, &r)? && owned(db, &path, &owner, id)?.as_ref() == Some(&v)
        {
            fs::remove_file(&path)?;
            db.execute(
                "DELETE FROM meta WHERE k=?",
                [format!("report-digest:{id}")],
            )?;
        }
    }
    Ok(())
}

#[cfg(test)]
mod lifecycle {
    use super::*;

    #[test]
    fn completed_cache_pressure_does_not_own_in_flight_turns() -> Result<()> {
        let base = tempfile::tempdir()?;
        let input =
            json!({"config":{"dataDir":base.path().canonicalize()?,"semantic":{"enabled":false}}});
        for step in [1, 7, 127, 512] {
            let mut e = Engine::open(&input)?;
            let mut live = Vec::new();
            for n in 0..1055 {
                let pair = ("project".to_string(), format!("session-{n}"));
                let outcome = if n % step == 0 {
                    live.push(pair.clone());
                    "pending"
                } else {
                    "completed"
                };
                e.cache_report(pair, json!({"outcome":outcome,"seq":n}));
            }
            assert!(e.reports.len() <= live.len() + 512);
            for (n, pair) in live.iter().enumerate() {
                assert_eq!(e.reports.get(pair).unwrap()["seq"], n * step);
            }
        }
        Ok(())
    }

    #[test]
    fn unrelated_commits_keep_live_usage_but_never_replace_newer_or_revoked_receipts() -> Result<()>
    {
        for change in [
            "vectors",
            "unrelated",
            "newer",
            "revoked",
            "regrant",
            "stale",
        ] {
            for before_answer in [false, true] {
                let base = tempfile::tempdir()?;
                let root = base.path().canonicalize()?;
                let input = json!({"config":{"dataDir":root,"capture":{"enabled":false},"semantic":{"enabled":false}}});
                let session = json!({"id":"current","cwd":root});
                let mut e = Engine::open(&input)?;
                let key = identity(&session)?;
                e.handle("save",&json!({"session":session,"event":"seed","id":"mem_r","content":"青岚快照每天04:20执行，保留47天。"}))?;
                let reply=e.handle("recall",&json!({"session":session,"host":true,"messages":[{"id":"u2","seq":2,"role":"user","content":"青岚快照每天几点执行？"}]}))?;
                assert!(s(&reply, "block").contains("04:20"));
                let usage = &reply["report"]["contextUsage"];
                assert_eq!(usage["items"], 1);
                let answer = json!({"session":session,"type":"assistant/message","seq":3,"data":{"message":{"role":"assistant","source":{"kind":"assistant"},"content":"每天04:20执行。"}}});
                if !before_answer {
                    e.handle("event", &answer)?;
                }
                let mut peer = Engine::open(&input)?;
                match change {
                    "vectors" => {
                        peer.db.execute(
                            "INSERT INTO vectors SELECT seq,scope,? FROM revisions WHERE head=1",
                            [vec![0u8; 384 * 4]],
                        )?;
                    }
                    "unrelated" => {
                        peer.handle("save",&json!({"session":session,"event":"other","id":"mem_s","content":"文档每周更新。"}))?;
                    }
                    "newer" => {
                        let mut newer = reply["report"].clone();
                        newer["turnKey"] = json!("id:newer");
                        newer["outcome"] = json!("completed");
                        newer["at"] = json!(now() + 100);
                        peer.db.execute(
                            "INSERT INTO reports VALUES(?,'current',?)",
                            params![key, newer.to_string()],
                        )?;
                    }
                    "revoked" | "regrant" => {
                        peer.session_policy(
                            &key,
                            "current",
                            &json!({"sessionId":"current","write":false}),
                        )?;
                        if change == "regrant" {
                            peer.session_policy(
                                &key,
                                "current",
                                &json!({"sessionId":"current","write":true}),
                            )?;
                        }
                    }
                    "stale" => {
                        peer.handle("panel",&json!({"method":"removeMemory","session":session,"input":{"id":"mem_r","scope":"project","projectKey":key,"expectedRevision":1}}))?;
                    }
                    _ => unreachable!(),
                }
                if before_answer {
                    e.handle("event", &answer)?;
                }
                e.handle("event",&json!({"session":session,"seq":4,"type":"turn/end","data":{"reason":{"kind":"completed"}}}))?;
                let stored = recall::checked_report(&e.db, &key, "current")?;
                match change {
                    "vectors" | "unrelated" => {
                        let current = stored.context("lost receipt")?;
                        assert_eq!(current["outcome"], "completed");
                        assert_eq!(current["turnKey"], "id:u2");
                        assert_eq!(&current["contextUsage"], usage);
                    }
                    "newer" => assert_eq!(stored.unwrap()["turnKey"], "id:newer"),
                    _ => assert!(stored.is_none(), "{}", change),
                }
            }
        }
        Ok(())
    }
}

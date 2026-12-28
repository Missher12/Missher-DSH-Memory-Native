use super::*;

// A V2 settings editor can create its initial preferences after first
// activation. Mirror a successful explicit patch only when it still sees
// our snapshot. Original migration inputs remain entirely read-only.
fn mirror_late_settings(
    db: &Connection,
    root: &Path,
    current: &Value,
    patch: &serde_json::Map<String, Value>,
) -> Result<()> {
    if db.path().is_none_or(|p|Path::new(p)!=root.join(".memory3/memory.sqlite"))
        ||db.prepare_cached("SELECT 1 FROM legacy WHERE path='settings.json' UNION ALL SELECT 1 FROM meta WHERE k='portable'")?.exists([])?{return Ok(())}
    let path = root.join("settings.json");
    if !path.is_file()
        || path.ancestors().any(Path::is_symlink)
        || path.metadata()?.len() > 1024 * 1024
    {
        return Ok(());
    }
    let original = fs::read(&path)?;
    let Ok(Value::Object(mut data)) = serde_json::from_slice(&original) else {
        return Ok(());
    };
    for (k, v) in &data {
        if let Some(expected) = current.get(k)
            && expected != v
            && !(k == "obsidianVaultPath"
                && expected.is_null()
                && v.as_str().is_some_and(|s| s.trim().is_empty()))
        {
            return Ok(());
        }
    }
    policy::apply_patch(&mut data, patch);
    let stage = root.join(format!(".settings-{}-{}.tmp", std::process::id(), now()));
    let mut options = fs::OpenOptions::new();
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600);
    }
    let mut file = options.create_new(true).write(true).open(&stage)?;
    let out = (|| -> Result<()> {
        serde_json::to_writer_pretty(&mut file, &data)?;
        file.sync_all()?;
        drop(file);
        if !path.ancestors().any(Path::is_symlink) && fs::read(&path)? == original {
            fs::rename(&stage, &path)?
        }
        Ok(())
    })();
    let _ = fs::remove_file(stage);
    out
}
pub(crate) fn review_edit(before: &Value, i: &Value) -> Result<Value> {
    let mut v = before.clone();
    ensure!(
        v["id"] == i["id"]
            && valid(s(&v, "id"))
            && (i["scope"].is_null() || store::scope(&v)? == store::scope(i)?),
        "missing id or scope"
    );
    let rev = v["revision"].as_i64().context("invalid revision")?;
    ensure!(
        i["expectedRevision"].is_null() || i["expectedRevision"] == rev,
        "这条记忆已修改，请刷新后再确认。"
    );
    ensure!(v["status"] != "deleted", "deleted");
    let patch = i["patch"].as_object().context("patch required")?;
    ensure!(!patch.is_empty(), "empty patch");
    let mut score = v["importance"].as_f64().unwrap_or(0.5);
    if v["status"] == "candidate" && i["patch"]["status"] == "active" {
        score = (score + 0.05).min(1.)
    }
    if patch.get("content").is_some_and(|x| x != &v["content"]) {
        score = (score + 0.05).min(1.)
    }
    if i["patch"]["pinned"] == true {
        score = score.max(0.9)
    }
    let original = v["importance"].as_f64().unwrap_or(0.5);
    for (k, x) in patch {
        let ok = match k.as_str() {
            "content" => x
                .as_str()
                .is_some_and(|t| !t.trim().is_empty() && !capture::sensitive(t)),
            "topic" => x.is_null() || x.is_string(),
            "tags" => x.as_array().is_some_and(|a| a.iter().all(Value::is_string)),
            "pinned" => x.is_boolean(),
            "importance" => x.as_f64().is_some_and(|n| (0.0..=1.0).contains(&n)),
            "status" => matches!(x.as_str(), Some("active" | "candidate" | "archived")),
            _ => bail!("unsupported field {k}"),
        };
        if k == "status" && !ok {
            bail!("status must be one of active, candidate or archived")
        }
        ensure!(ok, "invalid field {k}");
        if k == "status" && x == "active" && v["status"] == "candidate" {
            v["confidence"] = json!((v["confidence"].as_f64().unwrap_or(0.5) + 0.1).min(1.0))
        }
        if k == "content" && *x != v[k] {
            v["sourceRefs"] = json!([]);
            v["captureKey"] = Value::Null;
            v["captureTaskId"] = Value::Null;
            v["evidenceRole"] = json!("user");
            v["quoted"] = json!(false);
        }
        v[k] = x.clone()
    }
    if original != score {
        v["importance"] = json!(score)
    }
    Ok(v)
}
pub fn mutate(db: &Connection, m: &str, key: &str, i: &Value) -> Result<Value> {
    let id = s(i, "id");
    if m == "removeMemory" && id.starts_with("source:") {
        return history::source::forget(db, key, i);
    }
    ensure!(valid(id) && !key.is_empty(), "missing id or scope");
    let mut v = store::find(db, key, id).context("memory not found")?;
    let rev = v["revision"].as_i64().context("invalid revision")?;
    ensure!(
        i["expectedRevision"].is_null() || i["expectedRevision"] == rev,
        "这条记忆已修改，请刷新后再确认。"
    );
    match m {
        "purgeMemory" => {
            ensure!(
                v["status"] == "deleted",
                "only deleted memories may be purged"
            );
            db.execute(
                "INSERT OR REPLACE INTO barrier VALUES(?,?,9007199254740991)",
                [key, id],
            )?;
            db.execute("INSERT OR IGNORE INTO denied SELECT source FROM refs JOIN revisions USING(seq) WHERE scope=? AND id=?",[key,id])?;
            db.execute(
                "UPDATE revisions SET head=0 WHERE scope=? AND id=? AND head=1",
                [key, id],
            )?;
            db.execute("DELETE FROM revisions WHERE scope=? AND id=?", [key, id])?;
            db.execute("DELETE FROM reports", [])?;
            return Ok(json!({"id":id,"purged":true}));
        }
        "removeMemory" => {
            if v["status"] == "deleted" {
                return Ok(json!({"id":id,"revision":rev,"status":"deleted"}));
            }
            v["status"] = json!("deleted");
        }
        "restoreMemory" => {
            ensure!(
                v["status"] == "deleted",
                "only deleted memories may be restored"
            );
            v["status"] = json!("active")
        }
        "restoreRevision" => {
            let n = i["revision"].as_i64().context("revision required")?;
            let old = parse(
                db.query_row(
                    "SELECT body FROM revisions WHERE scope=? AND id=? AND rev=?",
                    params![key, id, n],
                    |r| r.get(0),
                )
                .context("revision not found")?,
            )?;
            for field in [
                "content",
                "topic",
                "tags",
                "pinned",
                "importance",
                "sourceRefs",
                "evidenceRole",
                "quoted",
            ] {
                v[field] = old[field].clone()
            }
            v["status"] = json!("active")
        }
        "update" => v = review_edit(&v, i)?,
        _ => bail!("invalid operation"),
    }
    v["revision"] = json!(rev + 1);
    v["updatedAt"] = json!(now());
    v["contentHash"] = json!(sha(norm(s(&v, "content"))));
    store::append(db, &v)?;
    if m == "removeMemory" {
        for r in v["sourceRefs"].as_array().into_iter().flatten() {
            share::revoke_local(db, key, s(r, "sourceId"))?;
        }
        return Ok(json!({"id":id,"status":"deleted","revision":rev+1}));
    }
    Ok(json!({"record":v}))
}
pub fn tasks(db: &Connection, inspect: bool) -> Result<Value> {
    let mut stmt =
        db.prepare("SELECT id,state,attempt,due,part,data FROM tasks ORDER BY rowid DESC")?;
    let mut rows = stmt.query([])?;
    let mut items = vec![];
    let mut counts = json!({"total":0,"pending":0,"running":0,"done":0,"partial":0,"failed":0,"unknown":0,"skipped":0});
    while let Some(row) = rows.next()? {
        let id: String = row.get(0)?;
        let state: String = row.get(1)?;
        let n: i64 = row.get(2)?;
        let status = match state.as_str() {
            "retry" | "blocked" => "failed",
            "received" | "requested" => "running",
            x => x,
        };
        let mut item = parse(row.get(5)?)?;
        for k in ["holder", "selection", "grants"] {
            item.as_object_mut().unwrap().remove(k);
        }
        item["id"] = json!(id);
        item["status"] = json!(status);
        item["attempts"] = json!(n);
        item["automaticCalls"] = json!(n);
        item["nextAttemptAt"] = json!(row.get::<_, i64>(3)?);
        item["segmentIndex"] = json!(row.get::<_, i64>(4)?);
        item["revision"] = json!(n);
        item["recovery"] = json!({"eligible":item["locked"]!=true&&matches!(state.as_str(),"blocked"|"partial"|"unknown"|"retry"),"requiresConfirmation":state=="unknown"});
        if state == "retry" {
            item["repairAt"] = item["nextAttemptAt"].clone()
        }
        counts[status] = json!(counts[status].as_u64().unwrap_or(0) + 1);
        items.push(item)
    }
    counts["total"] = json!(items.len());
    let mut out = json!({"counts":counts,"tasks":items});
    insights::capture(db, &mut out)?;
    if inspect {
        let indexed: i64 = db.query_row("SELECT count(*) FROM terms", [], |r| r.get(0))?;
        out["inspection"] = json!({"index":{"state":"ready","indexed":indexed}})
    }
    Ok(out)
}
impl Engine {
    pub fn settings_patch(&mut self, i: &Value) -> Result<Value> {
        let changes = policy::panel_patch(i)?;
        let patch = changes.as_object().context("settings")?;
        let tx = self
            .db
            .transaction_with_behavior(TransactionBehavior::Immediate)?;
        let mut saved =
            parse(tx.query_row("SELECT v FROM meta WHERE k='settings'", [], |r| r.get(0))?)?;
        let current = config::effective_settings(&self.config, &saved)?;
        let conflicts = policy::conflicts(&current, &changes, &i["expected"]);
        if !conflicts.is_empty() {
            let mut values = json!({});
            for item in &conflicts {
                let key = s(item, "field");
                values[key] = if key == "obsidianVaultPath" && current[key].is_null() {
                    json!("")
                } else {
                    current[key].clone()
                };
            }
            return Ok(json!({"conflict":true,"currentValues":values,"conflicts":conflicts}));
        }
        policy::apply_patch(saved.as_object_mut().context("settings")?, patch);
        let effective = config::effective_settings(&self.config, &saved)?;
        if effective["obsidianAutoSync"] == true
            && ["obsidianAutoSync", "obsidianVaultPath", "obsidianFolder"]
                .iter()
                .any(|key| current[*key] != effective[*key])
        {
            ensure!(
                vault::directory(&self.root, &effective, &Value::Null).is_ok(),
                "obsidianVaultPath: 请选择独立的有效目录"
            );
        }
        if let Some(digest) = tx
            .query_row("SELECT v FROM meta WHERE k='settings-invalid'", [], |r| {
                r.get::<_, String>(0)
            })
            .optional()?
        {
            ensure!(
                [
                    "captureEnabled",
                    "injectEnabled",
                    "maintenanceEnabled",
                    "obsidianAutoSync"
                ]
                .iter()
                .all(|k| patch.get(*k).is_some_and(Value::is_boolean)),
                "请完整确认四项开关"
            );
            let raw: Vec<u8> = tx.query_row(
                "SELECT content FROM legacy WHERE path='settings.json'",
                [],
                |r| r.get(0),
            )?;
            ensure!(digest == sha(&raw), "settings archive changed");
            let archive = self.root.join(format!("settings.invalid-{digest}.json"));
            ensure!(!archive.is_symlink(), "settings archive symlink");
            if archive.try_exists()? {
                ensure!(
                    digest == sha(fs::read(&archive)?),
                    "settings archive conflict"
                )
            } else {
                use std::io::Write;
                let mut f = fs::File::create_new(&archive)?;
                f.write_all(&raw)?;
                f.sync_all()?;
            }
            tx.execute("DELETE FROM meta WHERE k='settings-invalid'", [])?;
        }
        tx.execute(
            "UPDATE meta SET v=? WHERE k='settings'",
            [saved.to_string()],
        )?;
        tx.commit()?;
        let _ = mirror_late_settings(&self.db, &self.root, &current, patch);
        self.settings = effective;
        if self.settings["injectEnabled"] == false {
            self.reports.clear();
        }
        if self.settings["captureEnabled"] == false {
            self.pending.clear()
        }
        Ok(
            json!({"settings":saved,"retentionEpisodeDays":self.settings["retentionEpisodeDays"],"injectMaxTokens":self.settings["injectMaxTokens"]}),
        )
    }
    pub fn session_policy(&mut self, key: &str, sid: &str, i: &Value) -> Result<Value> {
        ensure!(
            !key.is_empty() && !sid.is_empty() && s(i, "sessionId") == sid,
            "session unavailable"
        );
        let pair = (key.to_owned(), sid.to_owned());
        let tx = self
            .db
            .transaction_with_behavior(TransactionBehavior::Immediate)?;
        let mut p = dispatch::policy(&tx, key, sid)?;
        if policy::apply_session(&mut p, i, now())? {
            let token = format!("policy:{}", json!(pair));
            tx.execute(
                "INSERT OR REPLACE INTO meta VALUES(?,?)",
                [token, p.to_string()],
            )?;
            if p["write"] == false {
                tx.execute("DELETE FROM reports WHERE scope=? AND sid=?", [key, sid])?;
            }
            if p["write"] == false {
                tx.execute("UPDATE tasks SET state='blocked' WHERE scope=? AND sid=? AND state IN ('pending','retry','requested','received')",[key,sid])?;
            }
            tx.commit()?;
            self.pending.remove(&pair);
            self.reports.remove(&pair);
        }
        p.as_object_mut().context("policy")?.remove("writeFrom");
        Ok(p)
    }
}

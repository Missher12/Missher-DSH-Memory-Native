use super::*;
use store::GLOBAL;
fn current_project(db: &Connection) -> Result<Option<String>> {
    // V2 browses the latest touched authority. Preserve the file timestamp
    // from the migration snapshot while also considering subsequent edits.
    let sql="SELECT scope FROM (SELECT DISTINCT scope FROM rollup WHERE scope!='@global' AND n>0 AND status!='deleted') k
        ORDER BY COALESCE((SELECT CAST(v AS INTEGER) FROM meta WHERE k='project-modified:'||k.scope),
                    (SELECT updated FROM revisions r WHERE r.scope=k.scope AND head=1 AND status!='deleted' ORDER BY updated DESC,id LIMIT 1),0) DESC,scope LIMIT 1";
    Ok(db
        .prepare_cached(sql)?
        .query_row([], |r| r.get(0))
        .optional()?)
}
pub fn stats(db: &Connection, mut out: Value) -> Result<Value> {
    let mut stmt = db.prepare_cached(
        "SELECT scope,status,kind,n,confidence FROM rollup WHERE n>0 ORDER BY scope",
    )?;
    let mut rows = stmt.query([])?;
    let mut keys = vec![];
    let mut active = vec![];
    let mut kinds = json!({"fact":0,"decision":0,"preference":0,"episode":0});
    let mut total = 0;
    let mut sum = 0.;
    let mut scored = 0;
    for status in ["active", "candidate", "archived", "deleted", "superseded"] {
        out[status] = json!(0)
    }
    while let Some(r) = rows.next()? {
        let key: String = r.get(0)?;
        let status: String = r.get(1)?;
        let kind: String = r.get(2)?;
        let n: i64 = r.get(3)?;
        if key != GLOBAL && keys.last() != Some(&key) {
            keys.push(key.clone())
        }
        out[&status] = json!(out[&status].as_i64().unwrap_or(0) + n);
        if status != "deleted" {
            if key != GLOBAL && active.last() != Some(&key) {
                active.push(key)
            }
            total += n;
            if matches!(status.as_str(), "active" | "candidate") {
                scored += n;
                sum += r.get::<_, f64>(4)?;
                kinds[&kind] = json!(kinds[&kind].as_i64().unwrap_or(0) + n);
            }
        }
    }
    let last:Option<i64>=db.query_row("SELECT max((SELECT updated FROM revisions r WHERE r.scope=k.scope AND head=1 AND status!='deleted' ORDER BY updated DESC,id LIMIT 1)) FROM (SELECT DISTINCT scope FROM rollup WHERE n>0 AND status!='deleted') k",[],|r|r.get(0))?;
    out["lastCapturedAt"] = json!(last.filter(|n| *n > 0));
    out["avgConfidence"] = if scored > 0 {
        json!((sum * 100. / scored as f64).round() / 100.)
    } else {
        Value::Null
    };
    out["total"] = json!(total);
    out["kinds"] = kinds;
    out["projects"] = json!(keys.len());
    out["projectKeys"] = json!(keys);
    out["browseableProjectKeys"] = json!(active);
    out["currentProjectKey"] = json!(current_project(db)?);
    out["capture"] = json!({"total":0});
    out["health"] = json!({"version":env!("CARGO_PKG_VERSION"),"status":"ok","at":now(),"counts":{"total":total},"issues":[],"components":{"storage":{"state":"ready"}},"recent":[]});
    out["semantic"] = json!({"state":"unavailable","reason":"尚未加载本地向量引擎"});
    Ok(out)
}
fn list(db: &Connection, i: &Value, key: &str) -> Result<Value> {
    list_rows(db, i, key, None)
}

// During first import the preview table's row ids point to validated JSONL
// spans. Use exactly the durable filter, counters, ordering and pagination.
pub(crate) fn list_rows(
    db: &Connection,
    i: &Value,
    key: &str,
    preview: Option<(&str, &[std::ops::Range<usize>])>,
) -> Result<Value> {
    let limit = i["limit"].as_i64().unwrap_or(100);
    let offset = i["offset"].as_i64().unwrap_or(0);
    ensure!((1..=200).contains(&limit) && offset >= 0, "invalid page");
    let status = s(i, "status");
    let kind = s(i, "kind");
    let topic = s(i, "topic");
    let needle = s(i, "query");
    ensure!(
        matches!(
            status,
            "" | "active" | "deleted" | "superseded" | "archived" | "candidate"
        ),
        "invalid status"
    );
    ensure!(
        matches!(kind, "" | "decision" | "fact" | "preference" | "episode"),
        "invalid kind"
    );
    let clause = " FROM revisions WHERE head=1 AND scope=?1 AND ((?2='' AND status<>'deleted') OR status=?2) AND (?3='' OR instr(lower(json_extract(body,'$.content')),lower(?3))>0)";
    let mut stmt = db.prepare_cached(&format!(
        "SELECT kind,coalesce(topic,'__none__'),count(*){clause} GROUP BY kind,topic"
    ))?;
    let mut r = stmt.query([key, status, needle])?;
    let mut kinds = json!({"fact":0,"decision":0,"preference":0,"episode":0});
    let mut topics = json!({"__none__":0});
    let mut total = 0;
    while let Some(row) = r.next()? {
        let k: String = row.get(0)?;
        let t: String = row.get(1)?;
        let n: i64 = row.get(2)?;
        kinds[&k] = json!(kinds[&k].as_i64().unwrap_or(0) + n);
        if kind.is_empty() || k == kind {
            topics[&t] = json!(topics[&t].as_i64().unwrap_or(0) + n);
            if topic.is_empty() || topic == t {
                total += n
            }
        }
    }
    let column = if preview.is_some() { "rowid" } else { "body" };
    let sql = format!(
        "SELECT {column}{clause} AND (?4='' OR kind=?4) AND (?5='' OR coalesce(topic,'__none__')=?5) ORDER BY updated DESC,id LIMIT ?6 OFFSET ?7"
    );
    let mut stmt = db.prepare_cached(&sql)?;
    let mut rows = stmt.query(params![key, status, needle, kind, topic, limit, offset])?;
    let mut items = vec![];
    while let Some(row) = rows.next()? {
        let record = if let Some((text, spans)) = preview {
            let ordinal: usize = row.get(0)?;
            let span = ordinal
                .checked_sub(1)
                .and_then(|n| spans.get(n))
                .context("invalid offset")?;
            serde_json::from_str(text.get(span.clone()).context("invalid span")?)?
        } else {
            parse(row.get(0)?)?
        };
        items.push(record)
    }
    Ok(
        json!({"scope":if key==GLOBAL{"global"}else{"project"},"projectKey":if key==GLOBAL{None}else{Some(key)},"items":items,"total":total,"shown":items.len(),"offset":offset,"kindCounts":kinds,"topicCounts":topics}),
    )
}
pub(crate) fn requested_scope<'a>(
    m: &str,
    i: &'a Value,
    trusted: Option<&'a str>,
) -> Result<&'a str> {
    let key = match s(i, "scope") {
        "all" if m == "knowledgeGraph" => "",
        "global" => GLOBAL,
        "project" | "" => i["projectKey"].as_str().or(trusted).unwrap_or(""),
        _ => bail!("bad scope"),
    };
    ensure!(key == GLOBAL || key.is_empty() || valid(key), "invalid key");
    Ok(key)
}
impl Engine {
    pub fn panel(&mut self, m: &str, i: &Value, session: &Value, transfer: &str) -> Result<Value> {
        let trusted = identity(session).ok();
        let sid = s(session, "id");
        let key = requested_scope(m, i, trusted.as_deref())?;
        if matches!(
            m,
            "projectRules" | "projectBrief" | "removeMemory" | "update"
        ) && trusted.as_deref() == Some(key)
            && self.permission(key, sid, "write")
        {
            migration::discover_appends(&mut self.db, &self.root, key)?
        }
        match m {
            "stats" => {
                let mut out = if i["sessionOnly"] == true {
                    json!({"injectEnabled":self.settings["injectEnabled"],"lastRecall":null,"contextUsage":null})
                } else {
                    stats(&self.db, self.settings.clone())?
                };
                if i["sessionOnly"] != true {
                    self.details(&mut out)?;
                    out["health"]["isolation"] = json!(if self.config["dataDir"].is_string() {
                        "explicit"
                    } else {
                        "profile"
                    });
                    if self
                        .db
                        .prepare_cached("SELECT 1 FROM meta WHERE k='settings-invalid'")?
                        .exists([])?
                    {
                        out["settingsIssue"] = json!({"code":"settings-invalid","message":"设置文件损坏，自动操作已关闭。请核对并保存四项开关。"});
                        out["health"]["status"] = json!("attention");
                    }
                    out["semantic"] = self.model(&json!({"action":"status"}))?;
                    semantic::show_transfer(&mut out["semantic"], transfer);
                    out["health"] = self.live.snapshot(&out, &self.settings);
                }
                if let Some(k) = trusted.as_deref() {
                    out["currentProjectKey"] = json!(k);
                    out["projectKey"] = json!(k);
                    out["scope"] = json!("project");
                    if (key == k || key == GLOBAL)
                        && s(i, "sessionId") == sid
                        && self.settings["injectEnabled"] == true
                        && self.permission(k, sid, "read")
                    {
                        let pair = (k.to_string(), sid.to_string());
                        if !self.reports.contains_key(&pair)
                            && let Some(v) = recall::checked_report(&self.db, k, sid)?
                        {
                            self.cache_report(pair.clone(), v);
                        }
                        if let Some(r) = self.reports.get(&pair)
                            && history::source::report_current(&self.db, k, r)
                            && provenance::allowed_report(&self.root, r).unwrap_or(false)
                        {
                            out["lastRecall"] = r.clone();
                            reports::legacy::project(&mut out["lastRecall"]);
                            if let Some(obj) = out["lastRecall"].as_object_mut() {
                                obj.remove("counted");
                            }
                            out["contextUsage"] = r["contextUsage"].clone()
                        }
                    }
                }
                Ok(out)
            }
            "knowledgePromote" | "knowledgeNote" | "knowledgeList" | "knowledgeSave"
            | "knowledgeGraph" => knowledge::handle(&mut self.db, &self.settings, m, i, key),
            "memoryReview" => review::inspect(&self.db, i),
            "reviewDecision" => {
                let result = review::decide(&mut self.db, i);
                self.invalidate_reports();
                result
            }
            "semanticModel" => self.model(i),
            "localSharing" => self.sharing(i),
            "obsidianExport" | "obsidianImport" | "obsidianSync" | "obsidianStatus"
            | "obsidianResolve" | "knowledgeSync" => self.vault(m, i),
            "activity" => manage::activity(&self.db, key, i),
            "profile" => manage::profile(&self.db, i),
            "projectBrief" => self.brief(session, key, i),
            "projectRules" => self.rules(session, i),
            "topicSuggestions" => manage::topics(&self.db, key),
            "mergeTopics" => {
                let result = manage::merge(&mut self.db, key, i);
                self.invalidate_reports();
                result
            }
            "bulkAction" => {
                let result = manage::bulk(&mut self.db, key, i);
                self.invalidate_reports();
                result
            }
            "rebuildIndex" => manage::rebuild(&mut self.db),
            "exportData" => recovery::export(&self.db),
            "importData" => {
                let result = recovery::import(&mut self.db, i);
                self.invalidate_reports();
                result
            }
            "backup" => self.backup(),
            "list" => {
                let current = if trusted.is_some() {
                    trusted.clone()
                } else {
                    current_project(&self.db)?
                };
                let mut result = list(
                    &self.db,
                    i,
                    if key.is_empty() {
                        current.as_deref().unwrap_or("")
                    } else {
                        key
                    },
                )?;
                result["currentProjectKey"] = json!(current);
                Ok(result)
            }
            "updateSettings" => self.settings_patch(i),
            "sessionMemory" => self.session_policy(trusted.as_deref().context("session")?, sid, i),
            "captureRetry" => dispatch::retry(&mut self.db, i),
            "captureStatus" => operations::tasks(&self.db, i["inspect"] == true),
            "update" | "removeMemory" | "purgeMemory" | "restoreMemory" | "restoreRevision" => {
                ensure!(
                    key == GLOBAL || !s(i, "projectKey").is_empty(),
                    "explicit project required"
                );
                let tx = self
                    .db
                    .transaction_with_behavior(TransactionBehavior::Immediate)?;
                let out = operations::mutate(&tx, m, key, i)?;
                tx.commit()?;
                self.invalidate_reports();
                reports::prune(&self.db)?;
                Ok(out)
            }
            "history" => {
                let id = s(i, "id");
                store::find(&self.db, key, id)?;
                let mut stmt = self.db.prepare(
                    "SELECT body FROM revisions WHERE scope=? AND id=? ORDER BY rev DESC",
                )?;
                let mut rows = stmt.query([key, id])?;
                let mut items = vec![];
                while let Some(r) = rows.next()? {
                    items.push(parse(r.get(0)?)?)
                }
                Ok(
                    json!({"id":id,"scope":i["scope"],"projectKey":i["projectKey"],"revisions":items}),
                )
            }
            _ => bail!("unsupported panel method: {m}"),
        }
    }
}

//! APIs shared by local loopback and stdio clients. Scope is fixed by the
//! process launcher for MCP. Only the authenticated web UI can edit.
use super::*;
fn available(db: &Connection, v: &Value) -> Result<bool> {
    Ok(v["status"] == "active"
        && !capture::private(s(v, "content"))
        && v["validFrom"].as_i64().is_none_or(|d| d <= now())
        && v["validTo"].as_i64().is_none_or(|d| d > now())
        && recall::evidence(db, v)?)
}
pub(crate) mod contract;
mod hooks;
fn remember(db: &mut Connection, key: &str, i: &Value) -> Result<Value> {
    let raw = s(i, "originalUserMessage");
    let sid = s(i, "sessionId");
    let mid = s(i, "messageId");
    ensure!(
        !raw.trim().is_empty()
            && raw.encode_utf16().count() <= 20000
            && !capture::private(raw)
            && !sid.is_empty()
            && sid.encode_utf16().count() <= 205
            && !mid.is_empty()
            && mid.encode_utf16().count() <= 200,
        "无效或不宜保存的消息"
    );
    let text = contract::explicit(raw).unwrap_or_else(|| raw.trim());
    ensure!(
        history::passages::statement(text, false).is_some() && text.encode_utf16().count() >= 5,
        "需要用户本人明确陈述的原文"
    );
    let event = sha(json!([key, sid, mid]).to_string());
    let stamp = now();
    let when = i["eventTime"]
        .as_i64()
        .filter(|&t| t > 0 && t <= stamp)
        .unwrap_or(stamp);
    let mut source = json!({"text":raw,"textHash":sha(raw),"sourceKind":"user","role":"user","messageId":mid,"sessionId":sid,"projectKey":key,"at":stamp,"identityKind":"message-id","eventTime":when,"timeZone":i["timeZone"]});
    let id = capture::archive::source_id(&source);
    source["id"] = json!(id);
    ensure!(history::passages::permitted(&source), "原话不符合授权条件");
    let parts = contract::segments(text)?;
    let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
    let permission = dispatch::policy(&tx, key, sid)?;
    ensure!(
        permission["write"] == true && permission["writeFrom"].as_i64().is_none_or(|t| t < when),
        "会话禁止写入"
    );
    let legacy_id = format!("src_{}", &event[..24]);
    ensure!(
        !tx.prepare("SELECT 1 FROM denied WHERE id IN (?,?)")?
            .exists([&id, &legacy_id])?
            && provenance::live(&tx, &id)?,
        "来源已撤销"
    );
    let dedup = format!("local-event:{event}");
    let prior = tx
        .query_row("SELECT v FROM meta WHERE k=?", [&dedup], |r| {
            r.get::<_, String>(0)
        })
        .optional()?;
    ensure!(prior.as_deref().is_none_or(|v| v == id), "事件内容冲突");
    // Keep idempotency with the earlier native preview, which identified the
    // whole message by its event, without creating a new grant retroactively.
    if prior.is_none()
        && let Some(old) = tx
            .query_row(
                "SELECT data FROM sources WHERE id=? AND scope=?",
                [&legacy_id, key],
                |r| r.get::<_, String>(0),
            )
            .optional()?
    {
        ensure!(parse(old)?["textHash"] == sha(raw), "事件内容冲突");
        let record = store::find(
            &tx,
            key,
            &format!("mem_{}", &sha(format!("local:{event}"))[..24]),
        )?;
        ensure!(available(&tx, &record)?, "记录不可用");
        return Ok(json!({"sourceId":legacy_id,"records":[record],"originalAuthorized":false}));
    }
    if prior.is_none() {
        ensure!(
            tx.execute(
                "INSERT OR IGNORE INTO sources VALUES(?,?,?,?)",
                params![id, key, sid, source.to_string()]
            )? == 1,
            "来源已存在或属于其它项目"
        );
        tx.execute("INSERT INTO meta VALUES(?,?)", [&dedup, &id])?;
        let grant = json!({"version":1,"sourceId":id,"projectKey":key,"textHash":sha(raw),"remembered":true});
        tx.execute(
            "INSERT INTO meta VALUES(?,?)",
            [format!("local-grant:{key}:{id}"), grant.to_string()],
        )?;
    } else {
        let old = parse(tx.query_row(
            "SELECT data FROM sources WHERE id=? AND scope=?",
            [&id, key],
            |r| r.get(0),
        )?)?;
        ensure!(
            old["textHash"] == sha(raw) && old["text"] == raw,
            "原文已发生变化"
        );
    }
    let mut records = vec![];
    let offset = raw[..raw.find(text).context("原文位置")?]
        .encode_utf16()
        .count() as u64;
    for (n, part) in parts.iter().enumerate() {
        let rid = format!("mem_{}", &sha(format!("{key}\0{id}\0{n}"))[..24]);
        if prior.is_none() {
            let mut row = store::record(key, &rid, s(part, "content"));
            let from = offset + part["from"].as_u64().context("range")?;
            let to = offset + part["to"].as_u64().context("range")?;
            row["sourceRefs"] = json!([{"role":"user","sourceKind":"user","sessionId":sid,"messageId":mid,"sourceId":id,"from":from,"to":to,"at":stamp,"eventTime":when,"timeZone":source["timeZone"],"excerpt":part["content"]}]);
            row["observedAt"] = json!(when);
            store::append(&tx, &row)?;
        }
        let row = store::find(&tx, key, &rid)?;
        ensure!(available(&tx, &row)?, "记录不可用");
        records.push(row);
    }
    tx.commit()?;
    Ok(json!({"sourceId":id,"records":records,"originalAuthorized":true}))
}

pub(crate) fn revoke_local(db: &Connection, key: &str, id: &str) -> Result<()> {
    if !history::source::source_id(id) {
        return Ok(());
    }
    if db.execute(
        "DELETE FROM meta WHERE k=?",
        [format!("local-grant:{key}:{id}")],
    )? > 0
    {
        db.execute("INSERT OR IGNORE INTO denied VALUES(?)", [id])?;
        db.execute(
            "DELETE FROM reports WHERE scope=? AND instr(data,?)>0",
            [key, id],
        )?;
        db.execute("DELETE FROM meta WHERE k GLOB 'hook-previous:*' AND json_extract(CASE WHEN k GLOB 'hook-previous:*' THEN v ELSE '{}' END,'$.sourceId')=?",[id])?;
    }
    Ok(())
}
pub fn api(db: &mut Connection, op: &str, key: &str, i: &Value) -> Result<Value> {
    if op == "status" {
        let mut stmt=db.prepare("SELECT DISTINCT scope FROM rollup WHERE scope<>'@global' AND n>0 AND status='active' ORDER BY scope")?;
        let projects = stmt
            .query_map([], |r| r.get::<_, String>(0))?
            .collect::<rusqlite::Result<Vec<_>>>()?;
        return Ok(json!({"projects":projects,"profile":"active"}));
    }
    if op != "rules" {
        contract::project(key, "")?;
    }
    let number = |k: &str, default: usize| -> Result<usize> {
        if i[k].is_null() {
            return Ok(default);
        }
        if let Some(x) = i[k].as_u64() {
            return Ok(usize::try_from(x)?);
        }
        Ok(s(i, k).parse()?)
    };
    let limit = number("limit", if op == "search" { 12 } else { 100 })?;
    let offset = number("offset", 0)?;
    ensure!((1..=200).contains(&limit), "invalid page");
    if op == "remember" {
        return remember(db, key, i);
    }
    if op == "forget" {
        let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let row = store::find(&tx, key, s(i, "id"))?;
        ensure!(available(&tx, &row)?, "不可删除该条记录");
        let result = operations::mutate(&tx, "removeMemory", key, i)?;
        tx.commit()?;
        return Ok(result);
    }
    if op == "reports" {
        let mut stmt=db.prepare("SELECT sid,data FROM reports WHERE scope=? ORDER BY json_extract(data,'$.at') DESC LIMIT ? OFFSET ?")?;
        let mut rows = stmt.query(params![key, limit, offset])?;
        let mut result = vec![];
        while let Some(r) = rows.next()? {
            let report = parse(r.get(1)?)?;
            result.push(json!({"sessionKey":r.get::<_,String>(0)?,"at":report["at"],"outcome":report["outcome"],"contextUsage":report["contextUsage"]}));
        }
        return Ok(json!(result));
    }
    ensure!(
        matches!(op, "list" | "search" | "rules" | "brief" | "scenes"),
        "unknown API"
    );
    let scope = if op == "rules" { store::GLOBAL } else { key };
    let phrase = s(i, "query").trim().to_lowercase();
    ensure!(op != "search" || !phrase.is_empty(), "empty query");
    let mut stmt=db.prepare("SELECT body FROM revisions WHERE head=1 AND status='active' AND scope IN (?1,?2) AND (?3='' OR instr(lower(json_extract(body,'$.content')),?3)>0) ORDER BY updated DESC,id")?;
    let mut rows = stmt.query([
        scope,
        if op == "search" { store::GLOBAL } else { scope },
        &phrase,
    ])?;
    let mut items = vec![];
    let mut total = 0;
    while let Some(r) = rows.next()? {
        let v = parse(r.get(0)?)?;
        if op == "rules" && !matches!(s(&v, "kind"), "decision" | "preference") {
            continue;
        }
        if !available(db, &v)? {
            continue;
        }
        if total >= offset && items.len() < limit {
            items.push(v)
        }
        total += 1;
        if op == "search" && items.len() >= limit.min(50) {
            break;
        }
    }
    Ok(match op {
        "search" => json!({"projectKey":key,"hits":items}),
        "rules" => json!(items),
        "brief" => {
            json!({"projectKey":key,"sections":[{"id":"current","title":"当前事实与约束","items":items}],"total":total})
        }
        "scenes" => {
            let mut topics = std::collections::BTreeMap::new();
            for v in &items {
                topics
                    .entry(v["topic"].as_str().unwrap_or("尚未分类"))
                    .or_insert_with(Vec::new)
                    .push(v)
            }
            json!(topics.into_iter().map(|(title,records)|json!({"title":title,"records":records,"text":records.iter().map(|v|s(v,"content")).collect::<Vec<_>>().join("\n")})).collect::<Vec<_>>())
        }
        _ => json!({"projectKey":key,"items":items,"total":total,"limit":limit,"offset":offset}),
    })
}
impl Engine {
    pub fn local(&mut self, i: &Value) -> Result<Value> {
        let input = &i["payload"];
        let event = s(i, "command");
        let sid = s(input, "session_id");
        let session = json!({"id":if sid.is_empty(){"local"}else{sid},"cwd":i["project"]});
        let key = identity(&session)?;
        if matches!(event, "codex-hook" | "claude-hook") {
            return self.hook(event, &i["project"], input, &key);
        }
        if event == "print-config" {
            let entry = s(i, "entry");
            let node = s(i, "node");
            let args = json!([entry, "mcp", "--root", self.root, "--project", i["project"]]);
            let toml = format!(
                "[mcp_servers.dsh_memory]\ncommand = {}\nargs = {args}\nstartup_timeout_sec = 20\n",
                json!(node)
            );
            let quote = |v: &str| format!("'{}'", v.replace('\'', "'\\''"));
            let hooks = |cmd: &str| {
                let tool = json!({"type":"command","command":format!("{} {} {} --root {}",quote(node),quote(entry),cmd,quote(self.root.to_str().unwrap_or_default()))});
                json!({"hooks":{"UserPromptSubmit":[{"hooks":[tool]}],"Stop":[{"hooks":[tool]}]}})
            };
            return Ok(
                json!({"claudeMcpJson":{"mcpServers":{"dsh_memory":{"type":"stdio","command":node,"args":args}}},"codexConfigToml":toml,"claudeHooksJson":hooks("claude-hook"),"codexHooksJson":hooks("codex-hook")}),
            );
        }
        ensure!(
            event == "mcp" && input["jsonrpc"] == "2.0",
            "unsupported transport"
        );
        let id = &input["id"];
        let tools = [
            ("memory_search", "search"),
            ("memory_project_brief", "brief"),
            ("memory_core_rules", "rules"),
            ("memory_recent_reports", "reports"),
        ];
        let result = match s(input, "method") {
            m if m.starts_with("notifications/") => return Ok(Value::Null),
            "initialize" => {
                json!({"protocolVersion":input["params"]["protocolVersion"].as_str().unwrap_or("2024-11-05"),"capabilities":{"tools":{"listChanged":false}},"serverInfo":{"name":"dsh-memory-local","version":env!("CARGO_PKG_VERSION")}})
            }
            "ping" => json!({}),
            "tools/list" => {
                json!({"tools":tools.iter().map(|(name,op)|json!({"name":name,"description":format!("Read {op} for this project"),"inputSchema":{"type":"object","properties":{"query":{"type":"string"},"limit":{"type":"integer","minimum":1,"maximum":200},"offset":{"type":"integer","minimum":0}},"additionalProperties":false}})).collect::<Vec<_>>()})
            }
            "tools/call" => {
                let args = &input["params"]["arguments"];
                let Some((_, op)) = tools
                    .iter()
                    .find(|(name, _)| *name == input["params"]["name"])
                else {
                    return Ok(
                        json!({"jsonrpc":"2.0","id":id,"error":{"code":-32602,"message":"unknown tool"}}),
                    );
                };
                ensure!(args["projectKey"].is_null(), "scope fixed");
                let r = api(&mut self.db, op, &key, args);
                json!({"isError":r.is_err(),"content":[{"type":"text","text":r.unwrap_or_else(|_|json!({"error":"本次数据不可读"})).to_string()}]})
            }
            _ => {
                return Ok(
                    json!({"jsonrpc":"2.0","id":id,"error":{"code":-32601,"message":"unknown method"}}),
                );
            }
        };
        Ok(json!({"jsonrpc":"2.0","id":id,"result":result}))
    }
}

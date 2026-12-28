//! Hook events run in separate, short-lived processes. Persist only the
//! current pending receipt and the immediately preceding, permitted user
//! message. The Stop event must match the provider, project, session and turn.
use super::*;
use history::rx;
fn response(text: &str) -> Value {
    if text.is_empty() {
        return json!({});
    }
    json!({"hookSpecificOutput":{"hookEventName":"UserPromptSubmit","additionalContext":text}})
}
impl Engine {
    pub(super) fn hook(
        &mut self,
        event: &str,
        project: &Value,
        input: &Value,
        key: &str,
    ) -> Result<Value> {
        let raw = s(input, "session_id");
        ensure!(
            input["cwd"] == *project && !raw.is_empty() && raw.encode_utf16().count() <= 160,
            "hook scope"
        );
        let (provider, field) = if event == "claude-hook" {
            ("claude-code", "prompt_id")
        } else {
            ("codex", "turn_id")
        };
        let sid = format!("{provider}:{raw}");
        let session = json!({"id":sid,"cwd":project});
        let mid = s(input, field);
        let pair = (key.to_string(), sid.clone());
        let prior = format!(
            "hook-previous:{}",
            sha(json!([provider, raw, key]).to_string())
        );
        let writable = dispatch::policy(&self.db, key, &sid)?["write"] == true;
        if input["hook_event_name"] == "Stop" {
            let answer = s(input, "last_assistant_message");
            if !writable
                || mid.trim().is_empty()
                || input["stop_hook_active"] == true
                || answer.trim().is_empty()
            {
                return Ok(json!({}));
            }
            let Some(p) = recall::checked_report(&self.db, key, &sid)? else {
                return Ok(json!({}));
            };
            if p["turnKey"] != format!("id:{mid}") || p["outcome"] != "pending" {
                return Ok(json!({}));
            }
            self.reports.insert(pair.clone(), p);
            self.capture("event",&json!({"type":"assistant/message","session":session,"data":{"message":{"role":"assistant","source":{"kind":"assistant"},"content":answer}}}))?;
            if let Some(mut r) = self.reports.remove(&pair) {
                history::fields::finish(&mut r, false);
                let tx = self
                    .db
                    .transaction_with_behavior(TransactionBehavior::Immediate)?;
                if recall::valid_report(&tx,key,&r)?&&dispatch::policy(&tx,key,&sid)?["write"]==true&&tx.execute("UPDATE reports SET data=?1 WHERE scope=?2 AND sid=?3 AND json_extract(data,'$.turnKey')=?4 AND json_extract(data,'$.at')=?5 AND json_extract(data,'$.outcome')='pending'",params![r.to_string(),key,sid,s(&r,"turnKey"),r["at"].as_i64()])?==1{
                    tx.commit()?;
                    let _=reports::publish(&self.db,&sid,&r);
                }
            }
            return Ok(json!({}));
        }
        if input["hook_event_name"] != "UserPromptSubmit" {
            return Ok(json!({}));
        }
        let text = s(input, "prompt");
        if text.trim().is_empty() {
            return Ok(json!({}));
        }
        let remember_previous = rx!(r"^记住[。！!]*$").is_match(text.trim());
        if !writable
            || capture::private(text)
            || mid.trim().is_empty()
            || text.encode_utf16().count() > 20000
        {
            self.db.execute("DELETE FROM meta WHERE k=?", [&prior])?;
            if capture::sensitive(text) {
                return Ok(json!({}));
            }
        } else {
            let mut previous = if remember_previous {
                let data = self
                    .db
                    .query_row("SELECT v FROM meta WHERE k=?", [&prior], |r| {
                        r.get::<_, String>(0)
                    })
                    .optional()?;
                let Some(v) = data.and_then(|v| parse(v).ok()).filter(|v| {
                    contract::valid_previous(v)
                        && v["projectKey"] == key
                        && v["sessionId"] == raw
                        && v["client"] == provider
                }) else {
                    return Ok(response(
                        "本轮明确记住未保存，找不到同一会话的上一条用户消息。",
                    ));
                };
                v
            } else {
                json!({"version":1,"client":provider,"sessionId":raw,"projectKey":key,"messageId":mid,"text":text,"eventTime":now(),"timeZone":input["timeZone"]})
            };
            if !contract::valid_previous(&previous) {
                return Ok(json!({}));
            }
            if remember_previous || contract::explicit(text).is_some() {
                let value = remember(
                    &mut self.db,
                    key,
                    &json!({"originalUserMessage":previous["text"],"sessionId":sid,"messageId":previous["messageId"],"eventTime":previous["eventTime"],"timeZone":previous["timeZone"]}),
                );
                match value {
                    Ok(v) => previous["sourceId"] = v["sourceId"].clone(),
                    Err(_) => {
                        self.db.execute("DELETE FROM meta WHERE k=?", [&prior])?;
                        return Ok(response(
                            "本轮未保存，请检查原文、会话的保存设置或来源撤回状态。",
                        ));
                    }
                }
            }
            let tx = self
                .db
                .transaction_with_behavior(TransactionBehavior::Immediate)?;
            if previous["sourceId"].as_str().is_none_or(|id| {
                tx.prepare("SELECT 1 FROM denied WHERE id=?")
                    .and_then(|mut s| s.exists([id]))
                    .is_ok_and(|blocked| !blocked)
            }) && dispatch::policy(&tx, key, &sid)?["write"] == true
            {
                tx.execute(
                    "INSERT OR REPLACE INTO meta VALUES(?,?)",
                    [prior, previous.to_string()],
                )?;
            }
            tx.commit()?;
        }
        let mut turn = json!({"role":"user","content":text});
        if !mid.is_empty() {
            turn["id"] = json!(mid)
        }
        let r = self.recall(&json!({"session":session,"messages":[turn]}))?;
        let mut p = r["report"].clone();
        if p.is_object()
            && writable
            && !mid.is_empty()
            && p["private"] != true
            && p["reason"] != "disabled"
        {
            p["outcome"] = json!("pending");
            let tx = self
                .db
                .transaction_with_behavior(TransactionBehavior::Immediate)?;
            if !recall::valid_report(&tx, key, &p)?
                || dispatch::policy(&tx, key, &sid)?["write"] != true
            {
                return Ok(json!({}));
            }
            tx.execute("INSERT INTO reports VALUES(?,?,?) ON CONFLICT(scope,sid) DO UPDATE SET data=excluded.data WHERE json_extract(reports.data,'$.at')<=json_extract(excluded.data,'$.at') AND (json_extract(reports.data,'$.turnKey')<>json_extract(excluded.data,'$.turnKey') OR json_extract(reports.data,'$.outcome')='pending')",params![key,sid,p.to_string()])?;
            tx.commit()?;
            let _ = reports::publish(&self.db, &sid, &p);
        }
        Ok(response(s(&r, "block")))
    }
}

//! V2 journals use UTF-16 offsets. Retain every byte of the input ledger in
//! legacy. Replay only a validated, complete, single-source response locally.
use super::*;
pub fn offset(text: &str, utf16: u64) -> Option<usize> {
    let mut n = 0;
    for (at, ch) in text.char_indices() {
        if n == utf16 {
            return Some(at);
        }
        n += ch.len_utf16() as u64
    }
    (n == utf16).then_some(text.len())
}
fn replay_range(tx: &Connection, task: &Value) -> Result<Option<(String, usize, usize)>> {
    let entries = &task["segment"]["entries"];
    if entries.as_array().is_none_or(|a| a.len() != 1)
        || task["sourceIds"].as_array().is_none_or(|a| a.len() != 1)
    {
        return Ok(None);
    }
    let one = &entries[0];
    let src = s(one, "sourceId");
    if task["sourceIds"][0] != src || !valid(src) {
        return Ok(None);
    }
    let row:Option<String>=tx.query_row("SELECT data FROM sources WHERE id=? AND scope=? AND sid=? AND NOT EXISTS(SELECT 1 FROM denied WHERE id=sources.id)",[src,s(task,"projectKey"),s(task,"sessionId")],|r|r.get(0)).optional()?;
    let Some(row) = row else { return Ok(None) };
    let source = parse(row)?;
    let text = s(&source, "text");
    let p = dispatch::policy(tx, s(task, "projectKey"), s(task, "sessionId"))?;
    if source["role"] != "user"
        || source["sourceKind"] != "user"
        || source["textHash"] != sha(text)
        || capture::private(text)
        || p["write"] != true
        || p["writeFrom"]
            .as_i64()
            .is_some_and(|at| source["at"].as_i64().unwrap_or(0) <= at)
    {
        return Ok(None);
    }
    let (Some(from), Some(to)) = (
        one["from"].as_u64().and_then(|n| offset(text, n)),
        one["to"].as_u64().and_then(|n| offset(text, n)),
    ) else {
        return Ok(None);
    };
    Ok((from < to).then(|| (src.into(), from, to)))
}
pub fn import(tx: &Connection) -> Result<()> {
    let raw: Option<Vec<u8>> = tx
        .query_row(
            "SELECT content FROM legacy WHERE path='capture/capture-tasks.jsonl'",
            [],
            |r| r.get(0),
        )
        .optional()?;
    let Some(bytes) = raw else { return Ok(()) };
    let mut latest = std::collections::BTreeMap::new();
    for line in std::str::from_utf8(&bytes)?
        .lines()
        .filter(|l| !l.trim().is_empty())
    {
        let task: Value = serde_json::from_str(line)?;
        let id = s(&task, "id");
        ensure!(
            valid(id) && id.starts_with("cap_") && !s(&task, "sessionId").is_empty(),
            "invalid task"
        );
        let rev = task["revision"].as_i64().unwrap_or(1);
        let entry = latest.entry(id.to_string()).or_insert((0, Value::Null));
        ensure!(
            rev > 0 && (rev != entry.0 || entry.1 == task),
            "legacy task revision conflict"
        );
        if rev > entry.0 {
            *entry = (rev, task)
        }
    }
    let turns = tx
        .query_row(
            "SELECT content FROM legacy WHERE path='capture/capture-turns.jsonl'",
            [],
            |row| row.get::<_, Vec<u8>>(0),
        )
        .optional()?
        .unwrap_or_default();
    let mut latest_turn = std::collections::HashMap::<String, Value>::new();
    for line in std::str::from_utf8(&turns)?
        .lines()
        .filter(|l| !l.trim().is_empty())
    {
        let row: Value = serde_json::from_str(line)?;
        let id = s(&row, "id");
        ensure!(!id.is_empty(), "invalid intake");
        if latest_turn.get(id).is_none_or(|v| {
            v["noSave"] != true
                && (row["noSave"] == true
                    || v["revision"].as_i64().unwrap_or(1) <= row["revision"].as_i64().unwrap_or(1))
        }) {
            latest_turn.insert(id.into(), row);
        }
    }
    let authority =
        capture::authority::Authority::new(latest.values().map(|(_, v)| v), latest_turn.values());
    for (id, (revision, task)) in &latest {
        let status = s(&task, "status");
        let call = s(&task, "callState");
        let mut state = match status {
            "done" | "skipped" => status,
            _ if capture::receipts::uncertain(&task)
                || capture::receipts::restart(&task)["status"] == "unknown" =>
            {
                "unknown"
            }
            "partial" => "partial",
            _ => "blocked",
        };
        let mut data = json!({"legacy":true,"grants":task["sourceGrants"],"legacyRevision":revision,"legacyState":status,"sourceIds":task["sourceIds"],"reason":task["reason"],"resultFailureCode":task["resultFailureCode"],"locked":true});
        data["automaticBudget"] = capture::receipts::automatic(&task);
        let mut src = None;
        if state != "unknown"
            && matches!(status, "pending" | "running" | "failed")
            && call == "completed"
            && task["resultTruncated"] != true
            && task["result"].is_null()
            && task["resultText"].is_string()
            && authority.resolve(task, true).is_some()
        {
            if let Some((source, start, end)) = replay_range(tx, &task)? {
                let result = extract::parse_json(s(task, "resultText"))
                    .map(|(v, _)| v)
                    .unwrap_or_default();
                if result["complete"] == true && result["memories"].is_array() {
                    data["start"] = json!(start);
                    data["end"] = json!(end);
                    src = Some(source);
                    state = "received"
                }
            }
        }
        tx.execute("INSERT INTO tasks(id,scope,sid,src,state,due,attempt,part,data) VALUES(?,?,?,?,?,0,?,?,?)",params![id,s(&task,"projectKey"),s(&task,"sessionId"),src,state,task["attempts"].as_i64().unwrap_or(0),task["segment"]["index"].as_i64().unwrap_or(0),data.to_string()])?;
        if state == "received" {
            let request = sha(format!("legacy:{id}:{revision}"));
            let receipt = json!({"id":request,"text":task["resultText"]});
            tx.execute(
                "INSERT INTO requests VALUES(?,?,'completed',?,?)",
                params![
                    request,
                    id,
                    task["resultReceivedAt"].as_i64().unwrap_or(0),
                    receipt.to_string()
                ],
            )?;
        }
    }
    Ok(())
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn old_offsets_never_bisect_a_codepoint() {
        let text = "📒\n约定中文🟢a";
        for n in 0..=text.encode_utf16().count() + 2 {
            let expected = (0..=text.len())
                .find(|&i| text.get(..i).is_some_and(|p| p.encode_utf16().count() == n));
            assert_eq!(offset(text, n as u64), expected)
        }
    }
}

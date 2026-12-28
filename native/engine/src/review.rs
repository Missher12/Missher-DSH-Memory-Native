use super::*;
use std::collections::HashSet;
pub fn inspect(db: &Connection, i: &Value) -> Result<Value> {
    inspect_at(db, i, now(), false)
}
pub(crate) fn inspect_at(db: &Connection, i: &Value, clock: i64, compact: bool) -> Result<Value> {
    use unicode_normalization::UnicodeNormalization;
    let reason = i["reason"].as_str().unwrap_or("candidate");
    ensure!(
        matches!(reason, "candidate" | "conflict" | "duplicate" | "expired"),
        "invalid review type"
    );
    let offset = i["offset"].as_u64().unwrap_or(0) as usize;
    let mut flags = json!({"candidates":0,"expired":0,"duplicates":0,"conflicts":0,"ages":[0,0,0,0],"unknownAge":0,"byKind":{"decision":0,"fact":0,"preference":0,"episode":0},"bySource":{"user":0,"assistant":0,"quoted":0,"unknown":0}});
    let mut rows = manage::records(db, "")?;
    let mut seen = HashSet::new();
    let mut groups: HashMap<String, Vec<usize>> = HashMap::new();
    static SETTING: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(r"(?i)(?:端口|超时|阈值|限额|上限|下限|间隔|频率|保留期(?:限)?|并发数|每天|每日|每|port|timeout|threshold|interval|retention)\s*(?:设为|设置为|改为|调整为|是|为|:|=|is)?\s*(\d+(?:[.:]\d+)?)").unwrap()
    });
    for (n, v) in rows.iter_mut().enumerate() {
        if !matches!(s(v, "status"), "active" | "candidate") {
            continue;
        }
        let key = store::scope(v)?.to_owned();
        let kind = s(v, "kind").to_string();
        let origin = if v["quoted"] == true {
            "quoted"
        } else {
            match s(v, "evidenceRole") {
                "user" => "user",
                "assistant" => "assistant",
                _ => "unknown",
            }
        };
        v["origin"] = json!(origin);
        let mut reasons = vec![];
        if v["status"] == "candidate" {
            reasons.push("candidate");
            increment(&mut flags["candidates"]);
            increment(&mut flags["byKind"][kind.clone()]);
            increment(&mut flags["bySource"][origin]);
            if let Some(at) = v["createdAt"].as_i64().filter(|n| *n > 0) {
                let n = match clock.saturating_sub(at) / 86400000 {
                    ..=6 => 0,
                    7..=13 => 1,
                    14..=29 => 2,
                    _ => 3,
                };
                increment(&mut flags["ages"][n])
            } else {
                increment(&mut flags["unknownAge"])
            }
        }
        if v["validTo"].as_i64().is_some_and(|x| x <= clock) {
            reasons.push("expired");
            increment(&mut flags["expired"])
        } else if v["validFrom"].as_i64().is_none_or(|d| d <= clock) {
            let text = norm(&s(v, "content").nfkc().collect::<String>());
            let topic = s(v, "topic");
            if !seen.insert((key.clone(), kind.clone(), topic.to_string(), sha(&text))) {
                reasons.push("duplicate");
                increment(&mut flags["duplicates"])
            } else if !topic.is_empty()
                && let Some(value) = SETTING.captures(&text).and_then(|c| c.get(1))
            {
                let after = &text[value.end()..];
                if !after.starts_with(':')
                    && !after
                        .strip_prefix('.')
                        .is_some_and(|t| t.starts_with(|c: char| c.is_ascii_digit()))
                {
                    let signature =
                        sha(json!([key, topic, kind, &text[..value.start()], after]).to_string());
                    groups.entry(signature).or_default().push(n);
                }
            }
        }
        v["reasons"] = json!(reasons)
    }
    for (g, indices) in groups {
        if indices.len() > 1 {
            increment(&mut flags["conflicts"]);
            for n in indices {
                rows[n]["conflictGroup"] = json!(g);
                rows[n]["reasons"]
                    .as_array_mut()
                    .unwrap()
                    .push(json!("conflict"))
            }
        }
    }
    if compact {
        flags["review"] = json!(
            rows.iter()
                .filter(|v| v["reasons"].as_array().is_some_and(|a| !a.is_empty()))
                .map(|r| {
                    let mut out = json!({});
                    for k in [
                        "scope",
                        "projectKey",
                        "topic",
                        "kind",
                        "status",
                        "id",
                        "revision",
                        "reasons",
                        "origin",
                        "conflictGroup",
                    ] {
                        if let Some(v) = r.get(k) {
                            out[k] = v.clone()
                        }
                    }
                    out
                })
                .collect::<Vec<_>>()
        );
        return Ok(flags);
    }
    page(rows, reason, offset, flags, i)
}
pub(crate) fn page(
    mut rows: Vec<Value>,
    reason: &str,
    offset: usize,
    mut flags: Value,
    i: &Value,
) -> Result<Value> {
    rows.retain(|r| {
        r["reasons"]
            .as_array()
            .is_some_and(|a| a.contains(&json!(reason)))
            && ["kind", "origin"]
                .iter()
                .all(|&k| s(i, k).is_empty() || r[k] == i[k])
    });
    if reason == "conflict" {
        rows.sort_by_key(|v| {
            (
                v["conflictGroup"].as_u64(),
                s(v, "conflictGroup").to_owned(),
            )
        })
    }
    let mut end = offset.saturating_add(12).min(rows.len());
    let mut start = offset.min(end);
    if reason == "conflict" {
        while start > 0
            && start < rows.len()
            && rows[start]["conflictGroup"] == rows[start - 1]["conflictGroup"]
        {
            start -= 1
        }
        while end < rows.len()
            && end > 0
            && rows[end - 1]["conflictGroup"] == rows[end]["conflictGroup"]
        {
            end += 1
        }
    }
    flags["total"] = json!(rows.len());
    flags["items"] = json!(&rows[start..end]);
    flags["offset"] = json!(start);
    flags["pageSize"] = json!(end - start);
    let mut previous = start.saturating_sub(12);
    if reason == "conflict" && start > 0 {
        previous = 0;
        loop {
            let mut next = (previous + 12).min(start);
            while next < start && rows[next - 1]["conflictGroup"] == rows[next]["conflictGroup"] {
                next += 1
            }
            if next >= start {
                break;
            }
            previous = next
        }
    }
    flags["previousOffset"] = json!(previous);
    Ok(flags)
}
fn increment(v: &mut Value) {
    *v = json!(v.as_u64().unwrap_or_default() + 1)
}
pub fn decide(db: &mut Connection, i: &Value) -> Result<Value> {
    let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
    let action = s(i, "action");
    if action == "undo" {
        let k = format!("undo:{}", s(i, "token"));
        let receipt = parse(tx.query_row("SELECT v FROM meta WHERE k=?", [&k], |r| r.get(0))?)?;
        for r in receipt.as_array().context("undo")? {
            let mut previous = r.clone();
            let key = store::scope(r)?;
            let current = store::find(&tx, key, s(r, "id"))?;
            let rev = r["revision"].as_i64().unwrap();
            ensure!(current["revision"] == rev + 1, "stale undo");
            previous["revision"] = json!(rev + 2);
            previous["updatedAt"] = json!(now());
            store::append(&tx, &previous)?;
        }
        tx.execute("DELETE FROM meta WHERE k=?", [k])?;
        tx.commit()?;
        return Ok(json!({"undone":true}));
    }
    ensure!(matches!(action, "approve" | "adopt" | "archive"), "action");
    let key = store::scope(i)?;
    let members = i["members"].as_array().context("members")?;
    ensure!(
        !members.is_empty() && members.iter().any(|r| r["id"] == i["id"]),
        "review changed"
    );
    if action != "adopt" {
        ensure!(members.len() == 1, "invalid group")
    }
    static DIGITS: LazyLock<Regex> = LazyLock::new(|| Regex::new("[0-9]+").unwrap());
    let mut inverse = vec![];
    let mut group = None;
    for item in members {
        let v = store::find(&tx, key, s(item, "id"))?;
        ensure!(
            v["revision"] == item["revision"] && matches!(s(&v, "status"), "active" | "candidate"),
            "stale review"
        );
        if action == "adopt" {
            let normalized = DIGITS.replace_all(s(&v, "content"), "#").to_string();
            let signature = json!([v["topic"], v["kind"], normalized]);
            ensure!(
                group.get_or_insert(signature.clone()) == &signature,
                "invalid conflict"
            );
        }
        let patch =
            json!({"status":if action=="archive"||item["id"]!=i["id"]{"archived"}else{"active"}});
        operations::mutate(
            &tx,
            "update",
            key,
            &json!({"id":v["id"],"patch":patch,"expectedRevision":v["revision"]}),
        )?;
        inverse.push(v)
    }
    let token: String = tx.query_row("SELECT lower(hex(randomblob(16)))", [], |r| r.get(0))?;
    tx.execute(
        "INSERT INTO meta VALUES(?,?)",
        [format!("undo:{token}"), json!(inverse).to_string()],
    )?;
    tx.commit()?;
    Ok(json!({"changed":inverse.len(),"token":token}))
}

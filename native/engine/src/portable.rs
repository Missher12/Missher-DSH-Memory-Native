//! Offline V2 archive reader and change planner. Paths never cross this API.
//! Unlike automatic migration (fail closed), explicit salvage can list
//! corrupt lines for quarantine before a user chooses a recovery operation.
use super::*;
fn rows(v: &Value) -> &[Value] {
    v.as_array().map(Vec::as_slice).unwrap_or_default()
}
fn revision(r: &Value) -> i64 {
    r["revision"].as_i64().unwrap_or_default()
}
fn latest(data: &[Value]) -> Vec<usize> {
    let mut first = HashMap::with_capacity(data.len());
    let mut indexes = Vec::<usize>::with_capacity(data.len());
    for (index, v) in data.iter().enumerate() {
        let pos = *first.entry(s(v, "id")).or_insert_with(|| {
            indexes.push(index);
            indexes.len() - 1
        });
        if revision(v) > revision(&data[indexes[pos]]) {
            indexes[pos] = index
        }
    }
    indexes.sort_by_key(|n| data[*n]["createdAt"].as_i64().unwrap_or(0));
    indexes
}
fn decode(text: &str) -> Value {
    let mut lines = 0;
    let mut valid_rows = Vec::new();
    let mut bad = Vec::new();
    for line in text.lines().filter(|t| !t.trim().is_empty()) {
        lines += 1;
        if let Ok(v) = serde_json::from_str::<Value>(line)
            && !s(&v, "id").is_empty()
            && revision(&v) > 0
            && ["kind", "content", "status"]
                .iter()
                .all(|k| v[k].is_string())
        {
            valid_rows.push(v);
        } else {
            bad.push(line.chars().take(2000).collect::<String>())
        }
    }
    json!({"records":valid_rows,"lines":lines,"corrupt":bad.len(),"corruptLines":bad,"bytes":text.len()})
}
fn import(i: &Value) -> Result<Value> {
    // The in-memory database and the normal panel import share the same
    // transaction, protections and revision/index writer.
    let mut db = Connection::open_in_memory()?;
    db.execute_batch(include_str!("../migrations/001_core.sql"))?;
    for v in rows(&i["records"]) {
        store::append(&db, v)?;
    }
    for v in rows(&i["purged"]) {
        let id = v.as_str().context("invalid purge")?;
        db.execute(
            "INSERT OR IGNORE INTO meta VALUES(?,'1')",
            [format!("purge:{id}")],
        )?;
    }
    for v in rows(&i["revoked"]) {
        let id = s(v, "id");
        ensure!(valid(id), "invalid source");
        db.execute(
            "INSERT OR IGNORE INTO sources VALUES(?,?,?,?)",
            params![id, s(v, "projectKey"), s(v, "sessionId"), v.to_string()],
        )?;
        db.execute("INSERT OR IGNORE INTO denied VALUES(?)", [id])?;
    }
    let before: i64 = db.query_row("SELECT IFNULL(max(seq),0) FROM revisions", [], |r| r.get(0))?;
    let counts = recovery::import(&mut db, i)?;
    let mut st = db.prepare("SELECT body FROM revisions WHERE seq>? ORDER BY seq")?;
    let mut result = st.query([before])?;
    let mut added = vec![];
    while let Some(row) = result.next()? {
        added.push(parse(row.get(0)?)?)
    }
    Ok(json!({"counts":counts,"changes":added}))
}
pub(crate) fn operate(i: &Value) -> Result<Value> {
    let data = rows(&i["records"]);
    let id = s(i, "id");
    let at = i["now"].as_i64().unwrap_or_else(now);
    let head = || {
        data.iter()
            .filter(|v| v["id"] == id)
            .rev()
            .max_by_key(|v| revision(v))
    };
    let purged = rows(&i["purged"]);
    Ok(match s(i, "action") {
        "stats" | "activity" | "projectBrief" | "review" | "knowledgeGraph" => {
            let mut archive = Connection::open_in_memory()?;
            archive.execute_batch(include_str!("../migrations/001_core.sql"))?;
            let tx = archive.transaction()?;
            for row in data {
                store::append(&tx, row)?;
            }
            let input = &i["input"];
            match s(i, "action") {
                "stats" => {
                    let mut output = panel::stats(&tx, json!({}))?;
                    let trusted = s(i, "trusted");
                    if valid(trusted) && trusted != store::GLOBAL {
                        output["currentProjectKey"] = json!(trusted);
                        if (input["projectKey"].is_null() || input["projectKey"] == trusted)
                            && i["receipt"]["projectKey"] == trusted
                        {
                            output["lastRecall"] = i["receipt"].clone()
                        }
                    }
                    if output.get("lastRecall").is_none() {
                        output["lastRecall"] = Value::Null;
                    }
                    output
                }
                "review" => {
                    review::inspect_at(&tx, input, input["now"].as_i64().unwrap_or_else(now), true)?
                }
                "knowledgeGraph" => knowledge::graph(&tx, input, s(input, "projectKey"))?,
                "activity" => manage::activity(&tx, store::scope(input)?, input)?,
                _ => manage::brief(&tx, s(input, "projectKey"), input)?,
            }
        }
        "replace" => {
            let prev = head().context("missing previous revision")?;
            let next = &i["next"];
            ensure!(
                store::scope(prev)? == store::scope(next)?
                    && prev["status"] != "deleted"
                    && valid(s(next, "id"))
                    && next["revision"] == 1
                    && !data.iter().any(|v| v["id"] == next["id"])
                    && !purged.contains(&next["id"]),
                "replacement conflict"
            );
            let old = records::revise(
                prev,
                &json!({"status":"superseded","supersededBy":next["id"]}),
                at,
            )?;
            json!([old, next])
        }
        "reviewPage" => {
            let input = &i["input"];
            review::page(
                data.to_vec(),
                s(input, "reason"),
                input["offset"].as_u64().unwrap_or_default() as usize,
                json!({}),
                input,
            )?
        }
        "settingsPatch" => {
            let request = &i["input"];
            let patch = policy::panel_patch(request)?;
            json!({"patch":patch,"expected":request["expected"]})
        }
        "metadata" => {
            let mut m = i["meta"].clone();
            ensure!(
                m.is_object() && m["schemaVersion"].as_i64().unwrap_or(1) <= 2,
                "newer than supported"
            );
            m["schemaVersion"] = json!(2);
            m
        }
        "decode" => decode(s(i, "text")),
        "latest" => json!(latest(data)),
        "ordered" => {
            let mut order: Vec<_> = data
                .iter()
                .enumerate()
                .filter_map(|(n, v)| {
                    (i["includeDeleted"] == true || v["status"] != "deleted").then_some(n)
                })
                .collect();
            order.sort_by_key(|n| {
                std::cmp::Reverse(data[*n]["updatedAt"].as_i64().unwrap_or_default())
            });
            if let Some(k) = i["limit"].as_u64() {
                order.truncate(k as usize)
            }
            json!(order)
        }
        "history" => {
            let mut rows: Vec<_> = data.iter().filter(|r| r["id"] == id).collect();
            rows.sort_by_key(|r| std::cmp::Reverse(revision(r)));
            json!(rows)
        }
        "append" => {
            let next = &i["next"];
            ensure!(
                valid(id) && next["id"] == id && revision(next) > 0 && store::scope(next).is_ok(),
                "invalid record"
            );
            ensure!(
                !purged.contains(&next["id"])
                    && head()
                        .is_none_or(|v| v["status"] != "deleted" && revision(next) > revision(v)),
                "deleted, forgotten or stale record"
            );
            next.clone()
        }
        "revise" => {
            let Some(v) = head() else {
                return Ok(Value::Null);
            };
            if v["status"] == "deleted" || purged.contains(&v["id"]) {
                return Ok(Value::Null);
            }
            ensure!(
                i["expectedRevision"].is_null() || i["expectedRevision"] == v["revision"],
                "stale record"
            );
            records::revise(v, &i["patch"], at)?
        }
        "revoke" => {
            let sid = s(i, "sourceId");
            ensure!(valid(sid), "invalid source");
            let mut revoked = vec![];
            for n in latest(data) {
                let v = &data[n];
                if v["status"] != "deleted"
                    && rows(&v["sourceRefs"]).iter().any(|r| r["sourceId"] == sid)
                {
                    revoked.push(records::revise(v, &json!({"status":"deleted"}), at)?);
                }
            }
            json!(revoked)
        }
        "purge" => {
            ensure!(valid(id), "invalid id");
            json!(data.iter().filter(|v| v["id"] != id).collect::<Vec<_>>())
        }
        "import" => import(i)?,
        "export" => {
            let mut out = json!({"schemaVersion":2,"exportedAt":at,"global":[],"projects":{}});
            for v in data {
                let scope = store::scope(v)?;
                if v["status"] == "deleted" {
                    continue;
                }
                let dest = if scope == store::GLOBAL {
                    &mut out["global"]
                } else {
                    &mut out["projects"][scope]
                };
                if dest.is_null() {
                    *dest = json!([])
                }
                dest.as_array_mut().context("scope")?.push(v.clone());
            }
            out
        }
        "projectKey" => json!(valid(s(i, "value")) && s(i, "value") != store::GLOBAL),
        _ => bail!("unknown portable operation"),
    })
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn duplicate_revisions_preserve_first_and_creation_order() {
        for n in [1, 4, 16, 73, 500] {
            let rows: Vec<_> = (0..n)
                .map(|i| json!({"id":format!("r{}",i%11),"revision":1+i%5,"createdAt":(43*i)%17}))
                .collect();
            let result = latest(&rows);
            for &index in &result {
                for (i, row) in rows
                    .iter()
                    .enumerate()
                    .filter(|(_, r)| r["id"] == rows[index]["id"])
                {
                    assert!(
                        revision(row) < revision(&rows[index])
                            || revision(row) == revision(&rows[index]) && i >= index
                    );
                }
            }
            assert_eq!(result.len(), n.min(11));
        }
    }
}

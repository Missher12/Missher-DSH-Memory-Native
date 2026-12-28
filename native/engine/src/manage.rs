use super::*;
use std::collections::{BTreeMap, HashSet};
pub fn records(db: &Connection, key: &str) -> Result<Vec<Value>> {
    let mut stmt=db.prepare_cached("SELECT body FROM revisions WHERE head=1 AND status!='deleted' AND (?1='' OR scope=?1) ORDER BY updated DESC,id")?;
    let mut rows = stmt.query([key])?;
    let mut items = vec![];
    while let Some(r) = rows.next()? {
        items.push(parse(r.get(0)?)?)
    }
    Ok(items)
}
pub fn activity(db: &Connection, key: &str, i: &Value) -> Result<Value> {
    ensure!(
        i.get("days")
            .is_none_or(|d| d.as_u64().is_some_and(|n| (1..=3660).contains(&n))),
        "invalid activity window"
    );
    let days = i["days"].as_i64().unwrap_or(365);
    let mut stmt=db.prepare_cached("SELECT date(updated/1000,'unixepoch','localtime') day,kind,count(*) FROM revisions WHERE scope=?1 AND head=1 AND status!='deleted' AND updated>=unixepoch('now','localtime','start of day',?2,'utc')*1000 GROUP BY day,kind")?;
    let mut rows = stmt.query(params![key, format!("-{} days", days - 1)])?;
    let mut buckets = BTreeMap::new();
    let mut total = 0;
    while let Some(r) = rows.next()? {
        let day: String = r.get(0)?;
        let kind: String = r.get(1)?;
        let n: i64 = r.get(2)?;
        let v = buckets.entry(day.clone()).or_insert_with(
            || json!({"date":day,"count":0,"preference":0,"fact":0,"decision":0,"episode":0}),
        );
        v["count"] = json!(v["count"].as_i64().unwrap() + n);
        v[kind] = json!(n);
        total += n;
    }
    let count = buckets.len();
    Ok(
        json!({"days":buckets.into_values().collect::<Vec<_>>(),"total":total,"scope":i["scope"],"projectKey":i["projectKey"],"activeDays":count}),
    )
}
pub fn brief(db: &Connection, key: &str, i: &Value) -> Result<Value> {
    history::brief::read(db, key, i)
}
pub fn profile(db: &Connection, i: &Value) -> Result<Value> {
    let limit = i["limit"].as_u64().unwrap_or(10).clamp(1, 50) as usize;
    let clock = now();
    let mut rows = vec![];
    for r in records(db, store::GLOBAL)? {
        if r["status"] == "active"
            && r["kind"] == "preference"
            && r["validFrom"].as_i64().is_none_or(|t| t <= clock)
            && r["validTo"].as_i64().is_none_or(|t| t > clock)
            && recall::evidence(db, &r)?
        {
            rows.push(r)
        }
    }
    Ok(profile::derive(&rows, &json!({"limit":limit,"now":clock})))
}
pub fn topics(db: &Connection, key: &str) -> Result<Value> {
    let mut counts = BTreeMap::new();
    for r in records(db, key)? {
        if let Some(name) = r["topic"].as_str() {
            *counts.entry(name.to_string()).or_insert(0) += 1
        }
    }
    let mut suggestions = vec![];
    let sets = counts
        .keys()
        .map(|t| (t, search::grams(t).into_iter().collect::<HashSet<_>>()))
        .collect::<Vec<_>>();
    for (n, (a, x)) in sets.iter().enumerate() {
        for (b, y) in sets.iter().skip(n + 1) {
            let sim = x.intersection(y).count() as f64 / x.union(y).count().max(1) as f64;
            if sim >= 0.5 || a.contains(b.as_str()) || b.contains(a.as_str()) {
                suggestions.push(json!({"from":a,"to":b,"fromCount":counts[*a],"toCount":counts[*b],"similarity":sim}))
            }
        }
    }
    suggestions.sort_by(|a, b| {
        b["similarity"]
            .as_f64()
            .partial_cmp(&a["similarity"].as_f64())
            .unwrap()
    });
    suggestions.truncate(20);
    Ok(
        json!({"scope":if key==store::GLOBAL{"global"}else{"project"},"projectKey":(key!=store::GLOBAL).then_some(key),"topicCount":counts.len(),"suggestions":suggestions}),
    )
}
pub fn merge(db: &mut Connection, key: &str, i: &Value) -> Result<Value> {
    ensure!(
        !key.is_empty()
            && !s(i, "from").is_empty()
            && !s(i, "to").is_empty()
            && i["from"] != i["to"],
        "invalid topics"
    );
    let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
    let mut merged = 0;
    for r in records(&tx, key)? {
        if r["topic"] == i["from"] {
            operations::mutate(
                &tx,
                "update",
                key,
                &json!({"id":r["id"],"patch":{"topic":i["to"]}}),
            )?;
            merged += 1
        }
    }
    tx.commit()?;
    Ok(json!({"merged":merged,"from":i["from"],"to":i["to"]}))
}
pub fn bulk(db: &mut Connection, key: &str, i: &Value) -> Result<Value> {
    let action = s(i, "action");
    let ids = i["ids"].as_array().context("missing ids")?;
    ensure!(
        (1..=200).contains(&ids.len())
            && matches!(action, "archive" | "tag" | "delete" | "restore")
            && !key.is_empty(),
        "invalid batch"
    );
    let mut tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
    let mut updated = vec![];
    let mut failed = vec![];
    let mut seen = HashSet::new();
    for id in ids {
        let id = id.as_str().context("id")?;
        if !seen.insert(id) {
            continue;
        }
        let savepoint = tx.savepoint()?;
        let mut patch = json!({"status":"archived"});
        let method = match action {
            "restore" => "restoreMemory",
            "delete" => "removeMemory",
            "tag" => {
                let mut tags = store::find(&savepoint, key, id)?["tags"]
                    .as_array()
                    .cloned()
                    .unwrap_or_default();
                for t in i["tags"].as_array().context("tags")? {
                    if !tags.contains(t) {
                        tags.push(t.clone())
                    }
                }
                patch = json!({"tags":tags});
                "update"
            }
            _ => "update",
        };
        let request = json!({"id":id,"expectedRevision":i["expectedRevisions"][id],"patch":patch});
        match operations::mutate(&savepoint, method, key, &request) {
            Ok(_) => {
                savepoint.commit()?;
                updated.push(id)
            }
            Err(e) => failed.push(json!({"id":id,"reason":e.to_string()})),
        }
    }
    let rollback = i["atomic"] != false && !failed.is_empty();
    if rollback {
        tx.rollback()?;
        updated.clear()
    } else {
        tx.commit()?
    }
    Ok(
        json!({"action":action,"updated":updated,"failed":failed,"rolledBack":rollback,"rollbackFailed":[],"updatedCount":updated.len(),"failedCount":failed.len()}),
    )
}
pub fn rebuild(db: &mut Connection) -> Result<Value> {
    let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
    tx.execute_batch("INSERT INTO terms(terms) VALUES('delete-all')")?;
    let n = search::populate(&tx)?;
    tx.commit()?;
    Ok(json!({"indexed":n}))
}

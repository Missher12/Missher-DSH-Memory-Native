//! Group stable identities before reading bodies. A page spans all sections
//! and the directory is counted before a topic filter is applied.
use super::*;
use std::collections::HashSet;
use unicode_normalization::UnicodeNormalization;
const CATEGORIES: [(&str, &str); 5] = [
    ("rules", "置顶约定"),
    ("current", "当前事实与约束"),
    ("decisions", "已确认的决定"),
    ("history", "历史变化"),
    ("unresolved", "待确认与待生效"),
];
fn category(row: &Value, at: i64, directory: bool) -> Option<usize> {
    Some(match s(row, "status") {
        "candidate" => 4,
        "archived" | "superseded" => 3,
        "active" if row["validFrom"].as_i64().is_some_and(|n| n > at) => 4,
        "active"
            if row["validTo"].as_i64().is_some_and(|n| n <= at) || row["kind"] == "episode" =>
        {
            3
        }
        "active" if row["kind"] == "decision" => {
            if directory && row["pinned"] == true {
                0
            } else {
                2
            }
        }
        "active" => 1,
        _ => return None,
    })
}
fn page_settings(i: &Value) -> Option<(usize, usize)> {
    if !valid(s(i, "projectKey")) || i.get("now").is_some_and(|x| !x.is_number()) {
        return None;
    }
    let limit = i.get("limit").map_or(Some(100), Value::as_u64)?;
    let offset = i.get("offset").map_or(Some(0), Value::as_u64)?;
    ((1..=200).contains(&limit) && offset <= 9_007_199_254_740_991)
        .then_some((offset as usize, limit as usize))
}
fn page(i: &Value, rows: &[Value]) -> Result<Value> {
    let (offset, limit) = page_settings(i).context("projectKey or pagination invalid")?;
    let key = s(i, "projectKey");
    let at = i["now"].as_i64().unwrap_or_else(now);
    let related = !i["relatedTo"].is_null();
    let directory = !related && i["directory"] == true;
    let mut groups: [Vec<usize>; 5] = Default::default();
    let mut topics = vec![];
    let mut totals = HashMap::new();
    for (index, row) in rows.iter().enumerate() {
        if row["scope"] != "project" || row["projectKey"] != key {
            continue;
        }
        let Some(mut section) = category(row, at, directory) else {
            continue;
        };
        if related && row["conflict"] == true {
            section = 4
        }
        let topic = s(row, "topic");
        if directory && !topic.is_empty() {
            let total = totals.entry(topic).or_insert_with(|| {
                topics.push(topic);
                0usize
            });
            *total += 1;
        }
        if directory && !s(i, "topic").is_empty() && topic != s(i, "topic") {
            continue;
        }
        groups[section].push(index)
    }
    let mut total = 0;
    let mut remaining = limit;
    let mut sections = vec![];
    for ((id, title), group) in CATEGORIES.into_iter().zip(groups) {
        let start = offset.saturating_sub(total).min(group.len());
        let n = (group.len() - start).min(remaining);
        total += group.len();
        if n == 0 {
            continue;
        }
        sections.push(json!({"id":id,"title":title,"items":&group[start..start+n]}));
        remaining -= n;
    }
    let mut result = json!({"projectKey":key,"sections":sections,"total":total,"limit":limit,"offset":offset,"nextOffset":(offset+limit<total).then_some(offset+limit)});
    if directory {
        topics.sort_by_key(|&t| std::cmp::Reverse(totals[t]));
        result["directory"] = json!(
            topics
                .into_iter()
                .map(|t| json!({"name":t,"count":totals[t]}))
                .collect::<Vec<_>>()
        )
    }
    Ok(result)
}
fn collapse(rows: &[Value], at: i64) -> Vec<Value> {
    let mut out = vec![];
    let mut groups = HashMap::<String, usize>::new();
    let mut values = HashMap::<String, HashSet<String>>::new();
    let mut keys = vec![];
    for row in rows {
        let key = json!([
            row["content"],
            row["status"],
            row["kind"],
            row["validFrom"],
            row["validTo"],
            row["supersedesId"]
        ])
        .to_string();
        let index = *groups.entry(key).or_insert(out.len());
        if index == out.len() {
            let mut v = row.clone();
            v["members"] = json!([]);
            v["sourceRefs"] = json!([]);
            out.push(v);
            let t = norm(&s(row, "content").nfkc().collect::<String>());
            let pattern = rx!(r"[0-9]+(?:[:.][0-9]+)*");
            let mut numbers = pattern.find_iter(&t);
            if matches!(category(row, at, false), Some(1 | 2))
                && let Some(m) = numbers.next()
                && numbers.next().is_none()
            {
                let key = pattern.replace(&t, "#").to_string();
                values
                    .entry(key.clone())
                    .or_default()
                    .insert(m.as_str().into());
                keys.push((index, key));
            }
        }
        let v = &mut out[index];
        let members = v["members"].as_array_mut().unwrap();
        if !members.iter().any(|m| m["id"] == row["id"]) {
            members.push(json!({"id":row["id"],"revision":row["revision"]}))
        }
        let refs = v["sourceRefs"].as_array_mut().unwrap();
        for r in row["sourceRefs"].as_array().into_iter().flatten() {
            if !refs
                .iter()
                .any(|p| p["sourceId"] == r["sourceId"] && p["from"] == r["from"])
            {
                refs.push(r.clone())
            }
        }
    }
    for (n, key) in keys {
        if values[&key].len() > 1 {
            out[n]["conflict"] = json!(true)
        }
    }
    out
}
pub(crate) fn request(i: &Value) -> Result<Value> {
    let rows = i["rows"].as_array().map(Vec::as_slice).unwrap_or_default();
    match s(i, "action") {
        "validate" => Ok(json!(page_settings(i).is_some())),
        "page" => page(i, rows),
        "combine" => Ok(json!(collapse(rows, i["now"].as_i64().unwrap_or_else(now)))),
        _ => bail!("invalid brief operation"),
    }
}
fn quotes(db: &Connection, key: &str, v: &Value, at: i64) -> Vec<Value> {
    if v["evidenceRole"] != "user" || v["quoted"] == true {
        return vec![];
    }
    let mut refs = vec![];
    for r in v["sourceRefs"].as_array().into_iter().flatten() {
        if r["role"] != "user" || r["sourceKind"] != "user" {
            continue;
        }
        if !s(r, "sourceId").is_empty() {
            if source::verified_reference(db, key, r) {
                refs.push(r.clone())
            }
        } else if !s(r, "sessionId").is_empty() && !s(r, "messageId").is_empty() {
            let text = s(v, "content");
            let id = capture::archive::source_id(
                &json!({"role":"user","sessionId":r["sessionId"],"messageId":r["messageId"],"text":text}),
            );
            if let Ok(Some(src)) = source::read(db, key, &id, at)
                && src["text"] == text
            {
                refs.push(source::hit(&src, 0, text.len())["sourceRefs"][0].clone())
            }
        }
    }
    refs
}
pub(crate) fn read(db: &Connection, key: &str, request: &Value) -> Result<Value> {
    ensure!(valid(key), "projectKey required");
    let at = now();
    let mut i = request.clone();
    i["projectKey"] = json!(key);
    i["now"] = json!(at);
    if !s(&i, "topic").is_empty() {
        i["directory"] = json!(true)
    }
    let related = i["relatedTo"].as_str();
    let mut st=db.prepare_cached("SELECT seq,id,status,kind,topic,json_extract(body,'$.validFrom'),json_extract(body,'$.validTo'),json_extract(body,'$.pinned') FROM revisions WHERE scope=? AND head=1 AND status!='deleted' ORDER BY updated DESC,id")?;
    let mut cursor = st.query([key])?;
    let mut rows = vec![];
    while let Some(r) = cursor.next()? {
        rows.push(json!({"seq":r.get::<_,i64>(0)?,"scope":"project","projectKey":key,"id":r.get::<_,String>(1)?,"status":r.get::<_,String>(2)?,"kind":r.get::<_,String>(3)?,"topic":r.get::<_,Option<String>>(4)?,
            "validFrom":r.get::<_,Option<i64>>(5)?,"validTo":r.get::<_,Option<i64>>(6)?,"pinned":r.get::<_,Option<bool>>(7)?.unwrap_or(false)}))
    }
    let mut fetch = db.prepare_cached(
        "SELECT body FROM revisions WHERE seq=? AND scope=? AND head=1 AND status!='deleted'",
    )?;
    let mut load = |r: &Value| -> Result<Value> {
        let mut v =
            parse(fetch.query_row(params![r["seq"].as_i64(), key], |r| r.get::<_, String>(0))?)?;
        let refs = quotes(db, key, &v, at);
        v["provenance"] = json!(if refs.is_empty() {
            "record"
        } else {
            "original"
        });
        v["sourceRefs"] = json!(refs);
        Ok(v)
    };
    if let Some(anchor) = related {
        let mut group = vec![];
        if let Some(meta) = rows
            .iter()
            .find(|r| r["id"] == anchor && !s(r, "topic").is_empty())
            && load(meta)?["provenance"] == "original"
        {
            for row in &rows {
                if row["topic"] != meta["topic"] || row["status"] == "candidate" {
                    continue;
                }
                let full = load(row)?;
                for r in full["sourceRefs"].as_array().into_iter().flatten() {
                    let mut item = full.clone();
                    item["sourceRefs"] = json!([r]);
                    item["content"] = r["excerpt"].clone();
                    group.push(item)
                }
            }
        }
        rows = collapse(&group, at)
    }
    let mut out = page(&i, &rows)?;
    for section in out["sections"].as_array_mut().unwrap() {
        for row in section["items"].as_array_mut().unwrap() {
            let meta = &rows[row.as_u64().unwrap() as usize];
            *row = if related.is_some() {
                meta.clone()
            } else {
                load(meta)?
            };
        }
    }
    Ok(out)
}

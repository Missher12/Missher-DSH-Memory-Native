//! A route digest is a hint, never evidence. A hit is generated from the
//! actual file and the live parent, and rejected if either changed.
use super::*;
use crate::history::{notes, rx};
fn periods(input: &Value) -> &[Value] {
    input["times"].as_array().map_or(&[], Vec::as_slice)
}
fn eligible(status: &str, start: &Value, end: &Value, at: &Value, clock: i64) -> bool {
    let cutoff = at.as_i64().unwrap_or(clock);
    if !at.is_null() && (!at.is_i64() || !start.is_i64()) {
        return false;
    }
    if status != "active" && (status != "superseded" || at.is_null() || !end.is_i64()) {
        return false;
    }
    (start.is_null() || start.as_i64().is_some_and(|t| t <= cutoff))
        && (end.is_null() || end.as_i64().is_some_and(|t| cutoff < t))
}
fn allowed(v: &Value, key: &str, at: &Value, clock: i64) -> bool {
    v["quoted"] != true
        && (v["scope"] == "global" && v["projectKey"].is_null()
            || v["scope"] == "project" && v["projectKey"] == key && valid(key))
        && eligible(s(v, "status"), &v["validFrom"], &v["validTo"], at, clock)
}
fn has_proof(note: &Value, quote: &str, dated: bool) -> bool {
    let mut pieces = quote.lines().map(str::trim).collect::<Vec<_>>();
    let Some(last) = pieces.pop() else {
        return false;
    };
    if last.is_empty()
        || !notes::sections(note)
            .iter()
            .any(|(t, h)| (!h || dated) && t.contains(last))
    {
        return false;
    }
    if pieces.is_empty() {
        return true;
    }
    let mut headings: Vec<(usize, &str)> = vec![];
    let source = format!("{}\n{}", s(note, "title"), s(note, "body"));
    let mut prior = "";
    let mut fence = None;
    for raw in source.lines() {
        let t = raw.trim();
        if t.starts_with("```") || t.starts_with("~~~") {
            let token = &t[..3];
            if fence == Some(token) {
                fence = None
            } else if fence.is_none() {
                fence = Some(token)
            }
            prior = "";
            continue;
        }
        if fence.is_some() || t.starts_with('>') {
            prior = "";
            continue;
        }
        let depth = t.bytes().take_while(|c| *c == b'#').count();
        if depth > 0 {
            headings.retain(|(d, _)| *d < depth);
            headings.push((depth, t));
        } else if rx!(r"^(?:-{2,}|={2,})$").is_match(t) && !prior.is_empty() {
            let d = if t.starts_with('=') { 1 } else { 2 };
            headings.retain(|(n, _)| *n < d);
            headings.push((d, prior));
            headings.push((d, t));
        } else if t.contains(last)
            && headings
                .iter()
                .map(|x| x.1)
                .collect::<Vec<_>>()
                .ends_with(&pieces)
        {
            return true;
        }
        prior = t;
    }
    false
}
fn score(q: &str, t: &str) -> usize {
    let literal = t.to_lowercase();
    let words = search::tokenize(q, true);
    if words.is_empty() {
        return 0;
    }
    let common = words
        .iter()
        .filter(|x| literal.contains(x.as_str()))
        .count();
    if common == 0 {
        return 0;
    }
    let strong = literal.contains(&q.trim().to_lowercase());
    if !strong && words.len() > 2 && common * 5 < words.len() {
        return 0;
    }
    common + if strong { words.len() } else { 0 }
}
fn supports(query: &str, t: &str) -> bool {
    if query.trim().is_empty() || t.trim().is_empty() || capture::private(t) {
        return false;
    }
    if rx!(r"几点|几时|(?i:\bwhat time\b)").is_match(query)
        && !rx!(r"\d{1,2}[:：]\d\d|[一二三四五六七八九十\d]+点").is_match(t)
    {
        return false;
    }
    score(query, t) > 0
}
pub fn request(i: &Value) -> Result<Value> {
    let note = &i["note"];
    let key = s(i, "projectKey");
    let clock = i["now"].as_i64().unwrap_or_else(now);
    match s(i, "action") {
        "quote" => return Ok(json!(has_proof(note, s(i, "quote"), i["dated"] == true))),
        "slot" => return Ok(json!(supports(s(i, "query"), s(i, "quote")))),
        "route" => {
            let bucket = match s(note, "scope") {
                "project" => sha(s(note, "projectKey")),
                "global" => "global".to_string(),
                _ => "excluded".to_string(),
            };
            let status = if note["quoted"] == true {
                "excluded"
            } else {
                s(note, "status")
            };
            return Ok(json!([
                bucket,
                [status, note["validFrom"], note["validTo"]]
            ]));
        }
        "prefilter" => {
            let bucket = sha(key);
            let ids = i["routes"]
                .as_array()
                .context("routes")?
                .iter()
                .filter_map(|row| {
                    let p = &row[2];
                    if row[1] != "global" && row[1] != bucket {
                        return None;
                    }
                    (p.is_null()
                        || periods(i).iter().any(|at| {
                            eligible(p[0].as_str().unwrap_or(""), &p[1], &p[2], at, clock)
                        }))
                    .then_some(&row[0])
                })
                .collect::<Vec<_>>();
            return Ok(json!(ids));
        }
        "evidence" => (),
        _ => bail!("unsupported knowledge request"),
    }
    let parent = &i["parent"];
    let matching = note["memoryId"].is_null()
        && note["memoryScope"].is_null()
        && note["memoryProjectKey"].is_null()
        || note["memoryId"].is_string()
            && parent["id"] == note["memoryId"]
            && parent["status"] == "active"
            && (note["memoryScope"].is_null()
                || note["memoryScope"] == parent["scope"]
                    && note["memoryProjectKey"] == parent["projectKey"]);
    if !matching || capture::private(s(note, "title")) || capture::private(s(note, "body")) {
        return Ok(Value::Null);
    }
    let times = periods(i)
        .iter()
        .filter(|at| {
            allowed(note, key, at, clock)
                && (note["memoryId"].is_null() || allowed(parent, key, at, clock))
        })
        .collect::<Vec<_>>();
    let date = times.iter().any(|t| !t.is_null());
    let semantic = i["semantic"] == true;
    let mtime = note["mtimeMs"].as_f64().unwrap_or(0.0).floor() as i64;
    if times.is_empty() || semantic && mtime > clock {
        return Ok(Value::Null);
    }
    let query = s(i, "query");
    let mut passages = vec![];
    let mut candidates = vec![];
    let mut best = 0;
    let matches_alias = note["aliases"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(Value::as_str)
        .any(|t| !t.is_empty() && query.contains(t));
    for (t, dated) in notes::sections(note) {
        if dated && !date || t.starts_with("- [[") {
            continue;
        }
        candidates.push(json!({"text":t,"datedOnly":dated}));
        if !semantic {
            let n = score(query, t) + usize::from(matches_alias);
            if n > 0 {
                best = best.max(n);
                passages.push(json!({"quote":t,"score":n}))
            }
        }
    }
    if candidates.is_empty() || (!semantic && best == 0) {
        return Ok(Value::Null);
    }
    passages.sort_by_key(|p| std::cmp::Reverse(p["score"].as_u64()));
    let proof = sha(format!("{}:{}", note, parent["revision"]));
    Ok(
        json!({"score":best,"passages":passages,"record":{"id":format!("note:{}",s(note,"file")),"revision":proof,"noteFile":note["file"],
 "title":note["title"],"body":note["body"],"kind":"knowledge","content":format!("{}\n{}",s(note,"title"),s(note,"body")),"projectKey":note["projectKey"],
 "scope":note["scope"],"status":note["status"],"noteReferenceTimes":times,"semanticSections":candidates,
 "updatedAt":mtime,"memoryId":note["memoryId"]}}),
    )
}

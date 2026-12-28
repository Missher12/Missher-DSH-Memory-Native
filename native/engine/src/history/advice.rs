//! Advice retrieves the person's own constraints. Joint ownership, intent to
//! ask, and references to other speakers do not establish a preference.
use super::*;
use std::collections::HashSet;
fn direct(t: &str) -> bool {
    !unsure(t)&&!rx!(r"(?i)\b(?:she|he|they|her|his|their|sold|gave away|recommendations?|example|fiction|neighbor|roommate|colleague)\b|她的|他的|朋友|同事|转述|售出|举例|引用").is_match(t)
}

// Prefer an active compact fact when it faithfully describes the exact
// source and the requested object. Keep the original grant for revocation.
pub(crate) fn linked(v: &Value, passage: &Value) -> bool {
    let t = s(v, "content");
    let r = &v["sourceRefs"][0];
    let source = &passage["sourceRefs"][0];
    let quote = s(passage, "selectedQuote");
    if v["status"] != "active"
        || v["quoted"] == true
        || v["evidenceRole"] != "user"
        || !v["captureTaskId"].is_null()
        || v["sourceRefs"].as_array().is_none_or(|a| a.len() != 1)
        || v["projectKey"] != passage["projectKey"]
        || v["scope"] != "project"
        || passage["provenance"] != "passage"
        || r["role"] != "user"
        || r["sourceKind"] != "user"
        || r["sourceId"] != source["sourceId"]
        || quote.is_empty()
        || ["sessionId", "messageId", "eventSeq"]
            .iter()
            .any(|k| !r[*k].is_null() && r[*k] != source[*k])
        || !intent::valid_at(v, None, false)
        || capture::private(t)
        || unsure(t)
    {
        return false;
    }
    let original = terms(quote);
    let compact = terms(t);
    original
        .windows(4)
        .any(|w| compact.windows(4).any(|x| x == w))
}
fn compact(db: &Connection, key: &str, at: i64, passage: &Value) -> Result<Option<Value>> {
    let source = s(&passage["sourceRefs"][0], "sourceId");
    let mut sql=db.prepare_cached("SELECT body FROM refs JOIN revisions USING(seq) WHERE source=? AND scope=? AND head=1 AND status='active' ORDER BY seq DESC")?;
    let mut rows = sql.query([source, key])?;
    while let Some(row) = rows.next()? {
        let v = parse(row.get(0)?)?;
        if v["observedAt"].as_i64().is_some_and(|x| x > at) || !linked(&v, passage) {
            continue;
        }
        let mut h = binding::record_hit(&v);
        // A summary can change the speaker's meaning. Only deliver the
        // exact approved claim while counting the associated record once.
        h["text"] = passage["text"].clone();
        h["selectedQuote"] = passage["selectedQuote"].clone();
        h["sourceRefs"] = passage["sourceRefs"].clone();
        h["original"] = passage.clone();
        h["provenance"] = json!("original");
        return Ok(Some(h));
    }
    Ok(None)
}
pub(super) fn grounded(
    db: &Connection,
    key: &str,
    at: i64,
    q: &str,
    spans: &[Fragment],
    include_passages: bool,
) -> Result<Option<Vec<Value>>> {
    let Some(mut parts) = select(q, spans) else {
        return Ok(None);
    };
    for p in &mut parts {
        let mut kept = vec![];
        for h in p["injected"].as_array().into_iter().flatten() {
            if let Some(row) = compact(db, key, at, h)? {
                kept.push(row)
            } else if include_passages {
                kept.push(h.clone())
            }
        }
        *p = slot(q, kept);
    }
    Ok(Some(parts))
}
fn related_context(span: &Fragment, subject: &str) -> bool {
    let text = s(span.v, "text");
    let before = &text[..span.start];
    let Some(head) = before.trim_end().strip_suffix('?') else {
        return false;
    };
    let head = head
        .rsplit(['.', '!', '?', '\n'])
        .next()
        .unwrap_or_default()
        .trim();
    if head.starts_with('>')
        || !direct(head)
        || !head.to_lowercase().contains(subject)
        || !rx!(r"(?i)^i\b.*\b(?:organizing|tidy|organize|clean|arrange|sort)\b").is_match(head)
    {
        return false;
    }
    let Some(noun) = rx!(r"(?i)(?:use|using|place|put) my ([a-z -]+)$").captures(head) else {
        return false;
    };
    let next = span.text().to_lowercase();
    direct(&next) && next.starts_with("i ") && next.contains(&noun[1].to_lowercase())
}
pub(super) fn select(q: &str, spans: &[Fragment]) -> Option<Vec<Value>> {
    if !rx!(r"(?i)\b(?:any (?:tips|recommendations|suggestions|advice)|can you (?:suggest|recommend)|what (?:tips|advice)|how (?:can|do) I)\b|有什么建议|怎么选|推荐一下").is_match(q){return None}
    let mut subjects: Vec<String> = vec![];
    for m in rx!(r"(?i)\b(?:my|for my|trip to|travel to|visit to) ([a-z][a-z-]+)").captures_iter(q)
    {
        subjects.push(m[1].to_lowercase());
    }
    if let Some(re) =
        rx!(r"(?i)\b([a-z][a-z-]+) (?:recipe|recipes|recommendations|accessories)\b").captures(q)
    {
        subjects.push(re[1].to_lowercase())
    }
    if let Some(c) = rx!(r"(?:想做个|想做|想买|想学|想要)([^，,。？?]{2,24})").captures(q)
    {
        subjects.push(c[1].to_owned())
    }
    if subjects.is_empty() {
        return None;
    }
    let mut seen = HashSet::new();
    let mut hits = vec![];
    for span in spans {
        let text = span.text().to_lowercase();
        if !direct(&text) || !rx!(r"^(?:i\b|my\b|during my\b|我)").is_match(&text) {
            continue;
        }
        let found=subjects.iter().any(|subject|{
            let related=text.contains(subject);
            let owned=!rx!(r"\b(?:wrote about|write about|read about|need help|am thinking about)\b").is_match(&text);
            let factual=rx!(r"\b(?:own|use|using|new|cracked|looking for|having|bought|organize|leaking|enjoyed|prefer|allergic|avoid|need|trying|visit|have)\b|平时|偏好|喜欢|习惯|过敏|不吃|常用").is_match(&text);
            related&&owned&&factual||related_context(span,subject)
        });
        if found && seen.insert(norm(&text)) {
            hits.push(span.hit())
        }
    }
    if hits.is_empty() {
        None
    } else {
        Some(vec![slot(q, hits)])
    }
}

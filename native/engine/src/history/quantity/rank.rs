//! Resolve a ranking only if the owner, channel and title agree. A
//! later ranking supersedes earlier links, even when it has no metric.
use super::*;
fn seq(r: &Value) -> i64 {
    r["eventSeq"]
        .as_i64()
        .or_else(|| r["eventTime"].as_i64())
        .unwrap_or_default()
}
fn id(r: &Value) -> &str {
    s(r, "sessionId")
}
fn link(row: &Value) -> Value {
    source::hit(row, 0, s(row, "text").len())
}
pub(super) fn find(p: &Value, rows: &[Value]) -> Vec<(Value, Vec<Value>)> {
    let mut out = vec![];
    let name = s(&p["quantity"], "subject").to_lowercase();
    let Some(m) = rx!(r"^most popular (\w+) video$").captures(&name) else {
        return out;
    };
    let channel = &m[1];
    let mut newest = HashMap::<&str, &Value>::new();
    for row in rows {
        let text = s(row, "text").to_lowercase();
        if id(row).is_empty()
            || unsure(&text)
            || !text.contains(channel)
            || !text.contains("my most popular video")
            || !text.contains("my ")
            || text.contains(['?', '？'])
        {
            continue;
        }
        if newest.get(id(row)).is_none_or(|old| seq(old) < seq(row)) {
            newest.insert(id(row), row);
        }
    }
    for (session, anchor) in newest {
        let intro = s(anchor, "text").to_lowercase();
        let title =
            rx!(r"(?:sharing|posting|uploaded) my ([\w ]+?) tutorial on (\w+)").captures(&intro);
        let mut reduced = p.clone();
        reduced["quantity"]["subject"] = json!("most popular video");
        for row in rows {
            if id(row) != session || seq(row) == seq(anchor) {
                continue;
            }
            let text = s(row, "text").to_lowercase();
            if seq(row) > seq(anchor) {
                if !text.starts_with("my most popular video ")
                    || !rx!(r"^my most popular video (?:has|had|received|got) \d").is_match(&text)
                {
                    continue;
                }
            } else {
                let Some(title) = &title else { continue };
                if &title[2] != channel {
                    continue;
                }
                let described = format!("tutorial about {} on {channel}", &title[1]);
                if !text.starts_with(&format!("my {described} ")) {
                    continue;
                }
                reduced["quantity"]["subject"] = json!(described);
            }
            for (a, b, value) in proof::witnesses(&reduced, s(row, "text")) {
                out.push((value, vec![link(anchor), source::hit(row, a, b)]));
            }
            reduced["quantity"]["subject"] = json!("most popular video");
        }
    }
    out
}
pub(super) fn channel(p: &Value) -> Option<&str> {
    let n = s(&p["quantity"], "subject");
    channel_name(n)
}
pub(super) fn channel_name(n: &str) -> Option<&str> {
    let c = rx!(r"(?i)^most popular (\w+) video$").captures(n)?;
    Some(c.get(1)?.as_str())
}
pub(super) fn english(mut h: Value) -> Value {
    h["text"] = json!(s(&h, "text").replacen("- [原文] ", "- [Original] ", 1));
    h["label"] = json!("original");
    h
}

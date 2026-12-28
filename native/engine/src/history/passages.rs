//! UTF-16 passage identifiers are part of the v2 receipt format. Construct
//! them from verified originals, never a model excerpt or a cached snippet.
use super::*;
fn remember(text: &str) -> &str {
    let t = text.trim();
    let start=rx!(r"(?i)^(?:请(?:你|帮我)?|帮我)?(?:记住|记一下|记下这个|长期保存|remember\b(?: this| that)?|please remember\b)[，,：:\s]*").find(t);
    start.map_or(t, |m| &t[m.end()..])
}
pub(crate) fn statement(t: &str, tail: bool) -> Option<&str> {
    let mut t = t.trim();
    if tail
        && let Some(m) =
            rx!(r"(?i),\s*(?:have|do|did|can|could|would|will|are|were)\s+you\b[^?？]*[?？]$")
                .find(t)
    {
        t = t[..m.start()].trim_end();
        if rx!(r#"(?i)^(?:["'“‘「『]|(?:if|unless|when|assuming|suppose|imagine|hypothetically|given|what if|have|has|had|do|does|did|can|could|would|should|will|are|were|was|is|please|tell me)\b)"#).is_match(t){return None}
    }
    let value = remember(t);
    if value.encode_utf16().take(4).count()<=3||rx!(r"(?i)[？?]|^(?:>|\x60\x60\x60|引用|举例|例如|比方|假设|虚构|请|帮我|麻烦|能不能|是不是|是否|what\b|which\b|who\b|when\b|where\b|why\b|how\b)|(?:是什么|是多少|为什么|多少|多久|吗|呢)[。\s]*$").is_match(value){
        return None
    }
    Some(t)
}
pub(crate) fn permitted(v: &Value) -> bool {
    let text = s(v, "text");
    if v["role"] != "user" || v["sourceKind"] != "user" || capture::private(text) {
        return false;
    }
    let body = planning::body(text).trim_start();
    if rx!(r"^(?:>|\x60\x60\x60|引用(?:示例|内容)?[:：]|虚构(?:测试|验收)?(?:材料|资料))")
        .is_match(body)
    {
        return false;
    }
    let body = remember(body);
    let mut offset = 0;
    for (pos, c) in body.char_indices() {
        let end = pos + c.len_utf8();
        if "。！？!?\n".contains(c)
            || c == '.' && body[end..].chars().next().is_none_or(char::is_whitespace)
        {
            if statement(&body[offset..end], true).is_some() {
                return true;
            }
            offset = end;
        }
    }
    statement(&body[offset..], true).is_some()
}
fn boundaries(text: &str) -> Vec<(usize, usize)> {
    use unicode_segmentation::UnicodeSegmentation;
    let mut table = vec![(0, 0)];
    let mut units = 0;
    for (pos, g) in text.grapheme_indices(true) {
        units += g.encode_utf16().count();
        table.push((units, pos + g.len()))
    }
    table
}
fn windows(t: &str) -> Vec<(usize, usize)> {
    let boundaries = boundaries(t);
    let mut ranges = vec![];
    let mut start = 0;
    while start + 1 < boundaries.len() {
        let offset = boundaries[start].0;
        let mut end = boundaries
            .partition_point(|(pos, _)| *pos <= offset + 420)
            .saturating_sub(1)
            .max(start + 1);
        if end + 1 < boundaries.len() {
            let floor = boundaries.partition_point(|(pos, _)| *pos <= offset + 210);
            if let Some(split) = (floor..=end)
                .rev()
                .find(|&n| t[..boundaries[n].1].ends_with(['。', '！', '？', '\n']))
            {
                end = split
            }
        }
        ranges.push((start, end));
        if end + 1 == boundaries.len() {
            break;
        }
        let next = boundaries[end].0.saturating_sub(64);
        start = boundaries
            .partition_point(|(pos, _)| *pos <= next)
            .saturating_sub(1)
            .max(start + 1)
    }
    ranges
        .into_iter()
        .map(|(a, b)| (boundaries[a].0, boundaries[b].0))
        .collect()
}
fn portion(v: &Value, from: usize, to: usize, t: &str, n: usize, digest: &str) -> Value {
    let mut r = json!({"sourceId":v["id"],"sessionId":v["sessionId"],"messageId":v["messageId"],
        "role":"user","sourceKind":"user","from":from,"to":to,"excerpt":t,"at":v["at"]});
    for field in ["eventTime", "eventSeq", "timeZone"] {
        if !v[field].is_null() && (field != "timeZone" || v["eventTime"].is_i64()) {
            r[field] = v[field].clone()
        }
    }
    let mut record = json!({"id":format!("source:{}:{from}:{to}",s(v,"id")),"kind":"source","scope":"project","projectKey":v["projectKey"],
        "status":"active","content":t,"contentHash":sha(t),"sourceHash":digest,"sourceLength":n,"revision":1,"confidence":1,"importance":0.5,"tags":[],
        "observedAt":v["at"],"updatedAt":v["at"],"validFrom":null,"validTo":null,"evidenceRole":"user","remembered":v["remembered"]==true,"sourceRefs":[r]});
    if source::source_id(s(v, "previousUserSourceId")) {
        record["previousUserSourceId"] = v["previousUserSourceId"].clone()
    }
    record
}
pub(crate) fn request(i: &Value) -> Result<Value> {
    let v = &i["source"];
    match s(i, "action") {
        "permitted" => return Ok(json!(permitted(v))),
        "statement" => return Ok(json!(statement(s(i, "text"), i["tail"] == true))),
        "passages" | "one" => {}
        _ => bail!("invalid passage operation"),
    }
    let t = s(v, "text");
    let hash = sha(t);
    ensure!(
        source::source_id(s(v, "id")) && v["textHash"] == hash && permitted(v),
        "unverified source"
    );
    let n = t.encode_utf16().count();
    let body = planning::body(t);
    let skip = if t.len() == body.len() {
        0
    } else {
        t[..t.len() - body.len()].encode_utf16().count()
    };
    if i["action"] == "one" {
        let mut from = i["from"].as_u64().context("start")?;
        if from == 0 {
            from = skip as u64
        }
        let end = i["to"].as_u64().context("end")?;
        ensure!(from >= skip as u64 && from < end, "invalid passage");
        let x = journal::offset(t, from).context("unpaired surrogate")?;
        let y = journal::offset(t, end).context("invalid passage end")?;
        return Ok(portion(v, from as usize, end as usize, &t[x..y], n, &hash));
    }
    let mut result = vec![];
    let mut last = 0;
    let mut rest = t;
    for (from, end) in windows(t) {
        let from = from.max(skip);
        let x = journal::offset(rest, (from - last) as u64).context("offset")?;
        rest = &rest[x..];
        last = from;
        let y = journal::offset(rest, (end - from) as u64).context("width")?;
        result.push(portion(v, from, end, &rest[..y], n, &hash))
    }
    Ok(Value::Array(result))
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn overlapping_windows_never_drop_the_last_cluster() {
        for k in [1, 2, 5, 79, 109, 112, 210, 419, 420, 421, 1003] {
            for g in ["🙂", "👩🏽‍💻", "简。", "x\u{301}", "A", "🅰️\r\n"] {
                let t = g.repeat(k);
                let mut n = 0;
                for (a, b) in windows(&t) {
                    assert!(a <= n && b > a && b - a <= 420);
                    assert!(journal::offset(&t, a as u64).is_some());
                    assert!(journal::offset(&t, b as u64).is_some());
                    n = b
                }
                assert_eq!(n, t.encode_utf16().count())
            }
        }
    }
}

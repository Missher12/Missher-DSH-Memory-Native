//! Metadata shared by the local hooks and the CLI. No executable or
//! filesystem access takes place in these pure validation operations.
use super::*;
use history::rx;
fn bounded(t: &str, n: usize) -> bool {
    !t.trim().is_empty() && t.encode_utf16().take(n + 1).count() <= n
}
pub(super) fn valid_previous(v: &Value) -> bool {
    v["version"] == 1
        && valid(s(v, "projectKey"))
        && rx!(r"^[0-9a-zA-Z._-]{1,40}$").is_match(s(v, "client"))
        && bounded(s(v, "sessionId"), 160)
        && bounded(s(v, "messageId"), 200)
        && v["text"].is_string()
        && s(v, "text").encode_utf16().count() <= 20000
        && (v["sourceId"].is_null() || history::source::source_id(s(v, "sourceId")))
}
pub(crate) fn explicit(t: &str) -> Option<&str> {
    let t = history::planning::body(t).trim();
    let m=rx!(r"(?i)^(?:(?:请你?|帮我|麻烦你?)\s*)?(?:记住|记下|记一下|别忘了?)\s*|^(?:please\s+)?remember(?:\s+(?:this|that))?(?:\s+|[:：,，])").find(t)?;
    let tail = &t[m.end()..];
    let tail = rx!(r"^这(?:个|些|点|件事|条)\s*[:：,，]")
        .find(tail)
        .map_or(tail, |m| &tail[m.end()..]);
    let tail = tail.trim_start_matches(|c: char| c.is_whitespace() || ":：,，".contains(c));
    if rx!(r"(?i)^(?:这个功能|这个词|这句话|的|意味着|代表|好了?|刚才|上面|前面|what\b)")
        .is_match(tail)
        || capture::private(t)
    {
        return None;
    }
    history::passages::statement(tail, false)
}
pub(super) fn segments(text: &str) -> Result<Vec<Value>> {
    use unicode_segmentation::UnicodeSegmentation;
    ensure!(
        text.encode_utf16().count() <= 20000,
        "original user message is required"
    );
    let mut pos = 0;
    let mut at = vec![(0, 0)];
    for (idx, g) in text.grapheme_indices(true) {
        pos += g.encode_utf16().count();
        at.push((pos, idx + g.len()));
    }
    let mut out = vec![];
    let mut a = 0;
    while a + 1 < at.len() {
        let mut b = at
            .partition_point(|&(u, _)| u <= at[a].0 + 420)
            .saturating_sub(1)
            .max(a + 1);
        if b + 1 < at.len() {
            let floor = at.partition_point(|&(u, _)| u <= at[a].0 + 220);
            if let Some(k) = (floor..=b)
                .rev()
                .find(|&p| text[..at[p].1].ends_with(['。', '？', '！', '.', '!', '?', '\n']))
            {
                b = k
            }
            if pos - at[b].0 < 5 {
                b = at.len() - 1
            }
        }
        ensure!(at[b].0 - at[a].0 <= 500, "unsplittable grapheme");
        out.push(json!({"from":at[a].0,"to":at[b].0,"content":&text[at[a].1..at[b].1]}));
        a = b;
    }
    Ok(out)
}
pub(super) fn project<'a>(input: &'a str, bound: &'a str) -> Result<&'a str> {
    let requested = if input.is_empty() { bound } else { input };
    ensure!(valid(requested), "a valid project key is required");
    ensure!(
        bound.is_empty() || requested == bound,
        "request is outside the client bound project"
    );
    Ok(requested)
}
pub(crate) fn origin(host: &str, port: u64) -> bool {
    (1..=65535).contains(&port) && host == format!("127.0.0.1:{port}")
}
pub(crate) fn request(i: &Value) -> Result<Value> {
    let v = &i["value"];
    Ok(match s(i, "action") {
        "segments" => json!(segments(s(i, "text"))?),
        "previous" => json!(valid_previous(v)),
        "project" => {
            ensure!(
                i["input"].is_null() || valid(s(i, "input")),
                "a valid project key is required"
            );
            json!(project(s(i, "input"), s(i, "bound"))?)
        }
        "origin" => json!(origin(s(i, "host"), i["port"].as_u64().unwrap_or(0))),
        "node" => {
            let allowed = rx!(r"^v(\d+)\.(\d+)\.(\d+)")
                .captures(s(i, "version").trim())
                .and_then(|c| Some((c[1].parse::<u64>().ok()?, c[2].parse::<u64>().ok()?)))
                .is_some_and(|v| v >= (22, 19));
            json!(allowed)
        }
        "service" => json!(
            v["version"] == 1
                && v["instanceId"].is_string()
                && v["profileIdentity"].is_string()
                && s(v, "token").len() >= 32
                && v.get("pid").is_some_and(|p| p.is_null()
                    || p.as_u64()
                        .is_some_and(|n| (1..=9007199254740991).contains(&n)))
                && v.get("port").is_some_and(
                    |p| p.is_null() || p.as_u64().is_some_and(|n| (1..=65535).contains(&n))
                )
        ),
        _ => bail!("unknown sharing operation"),
    })
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn segmented_prompts_reassemble_with_exact_utf16_offsets() {
        for size in [
            5, 215, 220, 418, 419, 420, 421, 422, 423, 424, 425, 8192, 8800,
        ] {
            let t = format!("{}🙂试验。\n{}", "字".repeat(size), "e\u{301}".repeat(330));
            let mut full = String::new();
            for part in segments(&t).unwrap() {
                assert_eq!(part["from"], full.encode_utf16().count());
                full.push_str(s(&part, "content"));
                assert_eq!(part["to"], full.encode_utf16().count())
            }
            assert_eq!(full, t)
        }
    }
}

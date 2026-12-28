//! Budget for the routed model, after the host's actual visible history,
//! pending messages, output and the system/tool reserve.
use super::*;
pub fn tokens(t: &str) -> usize {
    tenths(t).div_ceil(10)
}
pub(crate) fn tenths(t: &str) -> usize {
    t.chars()
        .map(|c| if search::cjk(c) { 10 } else { 3 })
        .sum::<usize>()
}
pub fn budget(c: &Value, limit: usize) -> usize {
    let Some(window) = c["window"].as_u64().filter(|n| *n > 0) else {
        return limit;
    };
    let measured = c["occupied"].as_f64().unwrap_or_default().ceil() as u64;
    let visible = c["visible"]
        .as_array()
        .into_iter()
        .flatten()
        .map(|m| 4 + tokens(m.as_str().unwrap_or("")))
        .sum::<usize>()
        + tokens(s(c, "tools"));
    let reserved = (window / 8).clamp(256, 4096);
    let output = c["output"].as_u64().filter(|v| *v > 0).unwrap_or(reserved);
    let pending = c["pending"]
        .as_array()
        .into_iter()
        .flatten()
        .map(|m| {
            ((4 + tokens(s(m, "text"))) as u64)
                .max(m["meter"].as_f64().unwrap_or_default().ceil() as u64)
        })
        .fold(0u64, u64::saturating_add);
    let headroom = window.div_ceil(25).clamp(128, 2048);
    limit.min(
        window
            .saturating_sub(measured.max(visible as u64))
            .saturating_sub(output)
            .saturating_sub(pending)
            .saturating_sub(headroom) as usize,
    )
}
pub fn continuation<'a>(q: &'a str, opening: &Value) -> Option<&'a str> {
    if opening["step"].as_u64().is_some_and(|n| n != 1)
        || opening["inherited"].as_u64().unwrap_or_default() > 0
        || q.contains(['?', '？'])
    {
        return None;
    }
    let events = opening["events"].as_array()?;
    if events.len() > 64
        || events.iter().any(|v| {
            matches!(
                s(v, "type"),
                "step/start" | "assistant/message" | "turn/end"
            )
        })
        || events
            .iter()
            .filter(|e| e["type"] == "user/message" && (e["kind"].is_null() || e["kind"] == "user"))
            .count()
            > 1
    {
        return None;
    }
    static SUBJECT: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(r"(?i)^(?:(?:继续|接着)(?:改(?:一下)?|做|处理|调整|优化|完善)?\s*|(?:continue|resume|get back to)\s+(?:(?:working on|with|the)\s+)*)([\p{L}\p{N}][\p{L}\p{N} ._/-]{1,47})[。.!！]?$").unwrap()
    });
    let t = q.trim();
    if matches!(
        t.to_lowercase().trim_end_matches(['。', '.', '！', '!']),
        "继续" | "继续上次的工作" | "接着做" | "continue" | "resume"
    ) {
        return Some("");
    }
    Some(SUBJECT.captures(t)?.get(1)?.as_str().trim())
}
pub fn brief(
    db: &Connection,
    key: &str,
    subject: &str,
    at: i64,
    room: usize,
    intro: &str,
    end: &str,
) -> Result<Option<(Value, String, usize)>> {
    let mut stmt=db.prepare_cached("SELECT body FROM revisions WHERE scope=? AND status='active' AND head=1 AND kind='decision' AND json_extract(body,'$.pinned')=1 ORDER BY updated DESC,id")?;
    let mut rows = stmt.query([key])?;
    while let Some(r) = rows.next()? {
        let v = parse(r.get(0)?)?;
        let text = s(&v, "content");
        if !text.to_lowercase().contains(&subject.to_lowercase())
            || v["validTo"].as_i64().is_some_and(|n| n <= at)
            || v["validFrom"].as_i64().is_some_and(|n| n > at)
            || capture::sensitive(text)
            || !recall::evidence(db, &v)?
        {
            continue;
        }
        let line = format!(
            "- [项目档案] {}\n",
            text.replace('<', "‹").replace('>', "›")
        );
        let cost = tokens(&format!("{intro}{line}{end}"));
        if cost > room.min(92) {
            continue;
        }
        let h = json!({"verified":true,"text":line,"provenance":"record","id":v["id"],"kind":v["kind"],"revision":v["revision"],"scope":v["scope"],"projectKey":v["projectKey"],"sourceRefs":v["sourceRefs"]});
        return Ok(Some((h, line, cost)));
    }
    Ok(None)
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn increasing_context_cannot_increase_budget() {
        for window in [1u64, 1024, 1500, 16000, 120000] {
            let mut last = 8000;
            for occupied in (0..=window + 50).step_by(13) {
                let n = budget(
                    &json!({"window":window,"occupied":occupied,"pending":[{"text":"请继续","meter":61}]}),
                    8000,
                );
                assert!(n <= last);
                last = n;
            }
            assert_eq!(last, 0)
        }
    }
    #[test]
    fn new_session_only() {
        for kind in ["turn/end", "assistant/message", "step/start"] {
            let q = "接着改备份";
            assert_eq!(continuation(q, &json!({"events":[]})), Some("备份"));
            assert!(continuation(q, &json!({"events":[{"type":kind}]})).is_none());
        }
    }
}

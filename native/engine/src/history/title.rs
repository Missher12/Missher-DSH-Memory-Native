//! Match the full title of a current agreement. For an explicit category
//! request the record kind is necessary, and a shared verb isn't sufficient.
use super::*;
fn title(q: &str) -> Option<&str> {
    let q = q.trim().trim_end_matches(['?', '？', '。']);
    for re in [
        rx!(r#"^关于[「“"](.+?)[」”"]，(?:我们)?有什么约定$"#),
        rx!(r"^我们对(.+?)有什么要求$"),
        rx!(r"^请按约定把(.+?)处理一下$"),
        rx!(r"^(?:我的)?(.+?)(?:偏好是什么|怎么定的)$"),
        rx!(r"^我偏好什么(.+?)$"),
    ] {
        if let Some(m) = re.captures(q) {
            return m.get(1).map(|x| x.as_str());
        }
    }
    None
}
pub(crate) fn explicit(q: &str) -> bool {
    (q.contains("偏好") && (q.contains("单位") || q.contains("回答风格"))) || title(q).is_some()
}
pub(super) fn resolve(
    db: &Connection,
    key: &str,
    q: &str,
    at: i64,
    originals: &[Value],
) -> Result<Option<Vec<Value>>> {
    if !explicit(q) || rx!(r"以前|之前|原来|上回|截至|过去|上一版").is_match(q) {
        return Ok(None);
    }
    let metric = q.contains("单位") && q.contains("偏好");
    let style = q.contains("回答风格") && q.contains("偏好");
    let term = title(q).unwrap_or("");
    let query = if style || metric {
        "SELECT body FROM revisions WHERE scope IN (?1,'@global') AND head=1 AND status='active' AND kind='preference' AND ?2 IS NOT NULL"
    } else {
        "SELECT body FROM revisions WHERE scope IN (?1,'@global') AND head=1 AND status='active' AND kind IN ('decision','preference','rule') AND topic=?2"
    };
    let mut st = db.prepare_cached(query)?;
    let mut rows = st.query([key, term])?;
    let mut choices = std::collections::BTreeMap::new();
    while let Some(row) = rows.next()? {
        let v = parse(row.get(0)?)?;
        let t = s(&v, "content");
        if v["validFrom"].as_i64().is_some_and(|x| x > at)
            || v["validTo"].as_i64().is_some_and(|x| x <= at)
            || capture::private(t)
            || !recall::evidence(db, &v)?
        {
            continue;
        }
        if metric && !rx!(r"公制|英制|国际单位制|计量单位|度量衡").is_match(t) {
            continue;
        }
        if style&& (!rx!(r"回答|答复|回复|作答").is_match(t)||!rx!(r"风格|简短|精简|简洁|简明|详细|易懂|分点|直白|中文|英文|语气|用词|简练|先说结论").is_match(t)){continue}
        let mut h = binding::record_hit(&v);
        for r in v["sourceRefs"].as_array().into_iter().flatten() {
            if let Some(o) = originals.iter().find(|o| {
                !s(r, "sessionId").is_empty()
                    && !s(r, "messageId").is_empty()
                    && r["sessionId"] == o["sessionId"]
                    && r["messageId"] == o["messageId"]
                    && t == s(o, "text")
                    && (r["sourceId"].is_null() || r["sourceId"] == o["id"])
            }) {
                let original = source::hit(o, 0, t.len());
                h["provenance"] = json!("original");
                h["sourceRefs"] = original["sourceRefs"].clone();
                h["original"] = original;
                break;
            }
        }
        choices.entry(t.to_owned()).or_insert(h);
    }
    if choices.is_empty() && !(metric || style) {
        return Ok(None);
    }
    let hits = if choices.len() == 1 {
        choices.into_values().collect()
    } else {
        vec![]
    };
    Ok(Some(vec![slot(q, hits)]))
}

//! A model can propose an edit only to a revision it actually saw. A change
//! of value retires the previous fact in the same SQLite transaction.
use super::*;
use history::rx;
fn assignment(text: &str) -> Option<(&str, &str)> {
    let body =
        rx!(r"^(?:请记住|记住|请记录|请保存|目前|现在|当前)[，,：:\s]*").replace(text.trim(), "");
    let body = &text.trim()[text.trim().len() - body.len()..];
    let m=rx!(r"(?i)^([^?？。!\n；;]{3,100}?)(?:现在|已经)?\s*(改为|换成|改成|更新为|调整为|变更为|变成|设置为|是|为|[:：=]|\s+is\s+|\s+changed to\s+)\s*[^?？\n]+$").captures(body)?;
    Some((m.get(1)?.as_str().trim(), m.get(2)?.as_str()))
}
pub(super) fn existing(
    db: &Connection,
    key: &str,
    text: &str,
    records: &mut Vec<Value>,
) -> Result<()> {
    if records.len() >= 6 {
        return Ok(());
    }
    let focus = assignment(text).map_or(text, |a| a.0);
    let mut terms = search::grams(extract::prefix(focus, 600));
    terms.retain(|t| t.chars().count() > 1);
    terms.sort();
    terms.dedup();
    if terms.is_empty() {
        return Ok(());
    }
    let words = terms
        .iter()
        .take(24)
        .map(|g| format!("\"{g}\""))
        .collect::<Vec<_>>()
        .join(" OR ");
    let mut st=db.prepare_cached("SELECT body FROM terms JOIN revisions r ON terms.rowid=r.seq WHERE terms MATCH ? AND r.scope=? AND head=1 AND status='active' ORDER BY rank, r.updated DESC LIMIT 32")?;
    let mut rows = st.query(params![words, key])?;
    while let Some(row) = rows.next()? {
        let v = parse(row.get(0)?)?;
        let content = s(&v, "content");
        if records.iter().any(|row| row["id"] == v["id"])
            || private(content)
            || !intent::valid_at(&v, None, false)
            || !recall::evidence(db, &v)?
        {
            continue;
        }
        let exact = assignment(content)
            .zip(assignment(text))
            .is_some_and(|(x, y)| x.0 == y.0);
        if !exact
            && terms
                .iter()
                .filter(|g| content.contains(g.as_str()))
                .take(3)
                .count()
                < 3
        {
            continue;
        }
        if exact {
            records.insert(0, v)
        } else {
            records.push(v)
        }
        if records.len() >= 6 {
            break;
        }
    }
    Ok(())
}
pub(super) fn target(
    db: &Connection,
    key: &str,
    range: &Value,
    item: &Value,
    observed: i64,
) -> Result<Option<Value>> {
    let id = s(item, "targetId");
    if !valid(id) || range["offered"].get(id).is_none() {
        return Ok(None);
    }
    let expected = &range["offered"][id];
    let Some(raw)=db.prepare_cached("SELECT body FROM revisions WHERE scope=? AND id=? AND rev=? AND status='active' AND head=1")?
           .query_row(params![key,id,expected.as_i64()],|r|r.get::<_,String>(0)).optional()?else{return Ok(None)};
    let old = parse(raw)?;
    if (!item["targetRevision"].is_null() && item["targetRevision"] != *expected)
        || old["pinned"] == true
        || old["quoted"] == true
        || old["kind"] != item["kind"]
        || old["observedAt"].as_i64().is_none_or(|at| at >= observed)
        || old["validFrom"].as_i64().is_some_and(|at| at > observed)
        || old["validTo"].as_i64().is_some_and(|at| at <= observed)
        || !recall::evidence(db, &old)?
    {
        return Ok(None);
    }
    let new = s(item, "content");
    if rx!(r"(?i)可能|假如|也许|暂时|如果|举例|示例|暂定|不要|并非|尚未|不改|未改|没改|待确认|[?？]|\b(?:maybe|would|if|not|unless)\b").is_match(new){return Ok(None)}
    let previous = s(&old, "content");
    let positive = match s(item, "op") {
        "SUPERSEDE" => assignment(previous)
            .zip(assignment(new))
            .is_some_and(|(a, b)| {
                a.0 == b.0
                    && matches!(
                        b.1,
                        "改为"
                            | "改成"
                            | "更新为"
                            | "调整为"
                            | "变更为"
                            | "换成"
                            | "变成"
                            | " changed to "
                    )
            }),
        "UPDATE" => new.starts_with(previous) && new.len() > previous.len(),
        _ => false,
    };
    Ok(positive.then_some(old))
}

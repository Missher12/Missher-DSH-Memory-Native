//! Look up an explicitly supplied record as a whole, before clause splitting.
//! A matching summary is an index key. Only authorized text can support a reply.
use super::*;
use std::collections::HashSet;

pub(crate) fn requested(q: &str) -> Option<&str> {
    let q = q.trim();
    if !q.contains("这条") && !q.starts_with(|c: char| c.is_ascii_alphabetic()) {
        return None;
    }
    let start = rx!(r"(?i)^(?:(?:请(?:你|帮我)?|帮我)?(?:回忆|核对|查找|查询|还记得)(?:一下)?(?:此前|之前|上次|原来)?(?:保存|确认|记下|记录)?的?这条(?:记忆|记录|决策|约定)|(?:please )?(?:recall|check|find) this (?:saved )?(?:memory|record))\s*[,，:：]\s*").find(q)?;
    let body = q[start.end()..].trim_end_matches(['?', '？']).trim();
    let unquoted = [('「', '」'), ('“', '”'), ('"', '"'), ('『', '』')]
        .into_iter()
        .find_map(|(left, right)| body.strip_prefix(left)?.strip_suffix(right))
        .unwrap_or(body)
        .trim();
    (!unquoted.is_empty()).then_some(unquoted)
}

fn relevant(summary: &HashSet<String>, passage: &str) -> usize {
    let terms = search::grams(passage).into_iter().collect::<HashSet<_>>();
    let common = summary.intersection(&terms).count();
    // A short list of identifiers can be fully present in one longer sentence.
    // Require at least 80% coverage and eight shared tokens for that shape.
    let near_complete = common >= 8 && 5 * common >= 4 * summary.len() && 3 * common >= terms.len();
    if common >= 4 && common * 3 >= summary.len() && (common * 2 >= terms.len() || near_complete) {
        common
    } else {
        0
    }
}

fn attached(v: &Value, r: &Value) -> bool {
    v["sourceRefs"].as_array().is_some_and(|refs| {
        refs.iter().any(|x| {
            x["sourceId"] == r["sourceId"]
                && x["role"] == "user"
                && x["sourceKind"] == "user"
                && ["sessionId", "messageId"]
                    .iter()
                    .all(|k| x[*k].is_null() || x[*k] == r[*k])
        })
    })
}

pub(crate) fn linked(v: &Value, h: &Value) -> bool {
    let original = &h["original"];
    let quote = s(original, "selectedQuote");
    h["match"] == "saved-text"
        && h["verified"] == false
        && original["verified"] == false
        && original["provenance"] == "passage"
        && v["scope"] == "project"
        && original["projectKey"] == v["projectKey"]
        && h["sourceRefs"] == original["sourceRefs"]
        && v["status"] == "active"
        && v["quoted"] != true
        && v["evidenceRole"] == "user"
        && intent::valid_at(v, None, false)
        && !capture::private(s(v, "content"))
        && !capture::sensitive(quote)
        && attached(v, &original["sourceRefs"][0])
        && relevant(&search::grams(s(v, "content")).into_iter().collect(), quote) > 0
}

fn original(db: &Connection, key: &str, v: &Value, at: i64) -> Result<Option<Value>> {
    if v["projectKey"] != key || v["evidenceRole"] != "user" {
        return Ok(None);
    }
    let summary = search::grams(s(v, "content")).into_iter().collect();
    let mut best = None;
    let mut score = 0;
    let mut tied = false;
    let mut seen = HashSet::new();
    for reference in v["sourceRefs"].as_array().into_iter().flatten() {
        let id = s(reference, "sourceId");
        if !seen.insert(id) {
            continue;
        }
        // A denied source cannot be rescued by a second, similar source.
        let Some(row) = source::read(db, key, id, at).ok().flatten() else {
            return Ok(None);
        };
        if reference["role"] != "user"
            || reference["sourceKind"] != "user"
            || ["sessionId", "messageId", "eventSeq"]
                .iter()
                .any(|k| !reference[*k].is_null() && reference[*k] != row[*k])
        {
            return Ok(None);
        }
        for span in fragments(std::slice::from_ref(&row)) {
            let t = span.text();
            let rank = relevant(&summary, t);
            if rank == 0 || rank < score || capture::sensitive(t) || unsure(t) {
                continue;
            }
            if rank == score {
                tied |= best.as_ref().is_some_and(|h| s(h, "selectedQuote") != t);
                continue;
            }
            best = Some(span.hit());
            score = rank;
            tied = false;
        }
    }
    let Some(mut quote) = best.filter(|_| !tied) else {
        return Ok(None);
    };
    quote["verified"] = json!(false);
    let mut h = binding::record_hit(v);
    for field in ["text", "sourceRefs", "selectedQuote"] {
        h[field] = quote[field].clone()
    }
    h["verified"] = json!(false);
    h["provenance"] = json!("original");
    h["original"] = quote;
    h["match"] = json!("saved-text");
    Ok(linked(v, &h).then_some(h))
}

pub(super) fn resolve(
    db: &Connection,
    key: &str,
    q: &str,
    at: i64,
    include_passages: bool,
) -> Result<Option<Vec<Value>>> {
    let Some(needle) = requested(q) else {
        return Ok(None);
    };
    let needle = norm(needle);
    let digest = sha(&needle);
    let mut part = slot(q, vec![]);
    part["savedLookup"] = json!(true);
    if capture::private(&needle) {
        return Ok(Some(vec![part]));
    }
    // Use the existing (scope,hash) index. Do not turn a missing or withdrawn
    // named record into a search for a loosely related item in a different scope.
    let mut sql=db.prepare_cached("SELECT body FROM revisions WHERE scope=? AND hash=? AND head=1 AND status='active' ORDER BY updated DESC,id")?;
    for scope in [key, store::GLOBAL] {
        let mut rows = sql.query([scope, &digest])?;
        while let Some(row) = rows.next()? {
            let v = parse(row.get(0)?)?;
            if norm(s(&v, "content")) != needle
                || v["quoted"] == true
                || v["evidenceRole"] == "assistant"
                || !intent::valid_at(&v, None, false)
                || v["observedAt"].as_i64().is_some_and(|t| t > at)
                || ["recallQuote", "recallEventPeriod", "recallResolvedEvent"]
                    .iter()
                    .any(|k| !s(&v, k).is_empty())
            {
                continue;
            }
            let hit = if recall::evidence(db, &v)? {
                Some(binding::record_hit(&v))
            } else if include_passages {
                original(db, key, &v, at)?
            } else {
                None
            };
            if let Some(h) = hit {
                if h["verified"] == false {
                    part["evidenceNote"] = json!("整条摘要待核实。仅以下关联片段有原文依据。\n")
                }
                part["injected"] = json!([h]);
                part["found"] = json!(1);
                return Ok(Some(vec![part]));
            }
        }
    }
    Ok(Some(vec![part]))
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn exact_lookup_requires_a_live_head_in_the_requested_scope() -> Result<()> {
        let tmp = tempfile::tempdir()?;
        let db = store::open(tmp.path(), "isolated")?;
        for index in 0..72 {
            let key = "project";
            let content = format!("霁兰第 {index} 组，发货清单和收据均与测试单分开。");
            let q = format!("请核对这条记录：「{content}」");
            let id = format!("mem_{index}");
            let mut row = store::record(key, &id, &content);
            let get = |scope| -> Result<Value> {
                let result = resolve(&db, scope, &q, now(), true)?.context("saved lookup")?;
                ensure!(result.len() == 1, "split named record");
                Ok(result[0]["injected"].clone())
            };
            store::append(&db, &row)?;
            assert_eq!(get(key)?[0]["id"], id);
            assert_eq!(get("unrelated")?, json!([]));
            row["revision"] = json!(2);
            match index % 9 {
                0 => row["status"] = json!("candidate"),
                1 => row["status"] = json!("archived"),
                2 => row["status"] = json!("superseded"),
                3 => row["status"] = json!("deleted"),
                4 => row["validTo"] = json!(now()),
                5 => row["quoted"] = json!(true),
                6 => row["evidenceRole"] = json!("assistant"),
                7 => row["recallQuote"] = json!("未经授权的覆盖内容。"),
                _ => {
                    row["content"] = json!("新版本。");
                    row["contentHash"] = json!(sha("新版本。"))
                }
            }
            store::append(&db, &row)?;
            assert_eq!(get(key)?, json!([]));
        }
        Ok(())
    }
    #[test]
    fn explicit_record_delimiters_must_not_reinterpret_an_ordinary_turn() {
        for prefix in [
            "请核对这条记忆：",
            "回忆一下此前确认的这条记录，",
            "CHECK THIS MEMORY: ",
        ] {
            for separator in [
                "，", "与", "、", "和", "
", "。", "；", " ; ",
            ] {
                let value = format!("收据与清单{separator}留给负责人。");
                assert_eq!(
                    requested(&format!("{prefix}「{value}」？")),
                    Some(value.as_str())
                );
                assert!(requested(&format!("编写测试 {prefix}「{value}」")).is_none());
                assert!(requested(&value).is_none());
            }
        }
        assert!(requested("再问一下付款时限是多少？").is_none());
        assert!(requested("请核对这条记忆：").is_none());
        let ask = search::grams("A01 B02 C03 D04 E05 F06 G07 H08 J09")
            .into_iter()
            .collect();
        assert!(
            relevant(
                &ask,
                "A01 B02 C03 D04 E05 F06 G07 H08 用于历史订单的四次批量检查。"
            ) >= 8
        );
        assert_eq!(relevant(&ask, "A01 B02 C03 只是另外一项订单中的标签。"), 0);
    }
}

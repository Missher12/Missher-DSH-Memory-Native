//! Pack complete statements. Coverage is charged for a support and its
//! dependent together. Never shorten a statement to get it past a budget.
use super::*;
use std::collections::HashSet;
fn text(t: &str) -> String {
    t.split_whitespace()
        .collect::<Vec<_>>()
        .join(" ")
        .replace('<', "‹")
        .replace('>', "›")
}
fn evidence(v: &Value) -> &str {
    let quote = s(v, "recallQuote").trim();
    if quote.is_empty() {
        s(v, "content")
    } else {
        quote
    }
}
pub(crate) fn line(v: &Value, validity: &str, resolved: bool) -> String {
    let payload = text(evidence(v));
    let period = text(s(v, "recallEventPeriod"));
    if period.starts_with("≤ ") {
        return format!("- [User quote · Return after event] {payload}");
    }
    if !period.is_empty() {
        let label = if v["unverifiedRecall"] == true {
            "待核实的用户原文"
        } else {
            "用户原文"
        };
        let mut t = format!("- [{label} · 原话所述日期 {period}] {payload}");
        let event = text(s(v, "recallResolvedEvent"));
        if resolved && !event.is_empty() {
            let label = if v["recallResolvedLanguage"] == "en" {
                "Date-resolved statement"
            } else {
                "已换算日期的陈述"
            };
            t += &format!("\n  [{label}] {event}");
        }
        return t;
    }
    let kind = match s(v, "kind") {
        "preference" => "偏好",
        "decision" => "决策",
        "episode" => "经历",
        "rule" => "规则",
        "procedure" => "流程",
        _ => "事实",
    };
    let validity = if validity.is_empty() && v["status"] == "superseded" {
        "[历史，已失效] "
    } else {
        validity
    };
    format!("- [{kind}] {validity}{payload}")
}
fn list(a: &Value) -> &[Value] {
    a.as_array().map(Vec::as_slice).unwrap_or_default()
}
struct Row<'a> {
    id: &'a str,
    parent: &'a str,
    body: String,
    cost: usize,
    matches: HashSet<usize>,
    quote: String,
}
fn compile(ranked: &Value, o: &Value) -> Value {
    let limit = o["maxItems"].as_u64().unwrap_or(6) as usize;
    let budget = o["maxTokens"].as_u64().unwrap_or(600) as usize;
    let header = "<memory-context source=\"dsh-memory\" note=\"历史资料，仅供参考\">";
    let end = "</memory-context>";
    let mut cost = context::tokens(header) + context::tokens(end) + 1;
    let mut lines = vec![header.to_owned()];
    let mut ids = vec![];
    let mut profile_ids = vec![];
    let mut positions = HashMap::new();
    let mut rows = vec![];
    for hit in list(ranked) {
        let v = &hit["record"];
        let id = s(v, "id");
        let quote = text(evidence(v));
        if id.is_empty() || positions.contains_key(id) || quote.is_empty() {
            continue;
        }
        let body = line(v, "", true);
        positions.insert(id, rows.len());
        rows.push(Row {
            id,
            parent: s(hit, "relationFromId"),
            cost: context::tokens(&body) + 1,
            body,
            matches: HashSet::new(),
            quote,
        });
    }
    let mut open = HashSet::new();
    for (index, slot) in list(&o["evidenceSlots"]).iter().enumerate() {
        for id in list(slot).iter().filter_map(Value::as_str) {
            if let Some(&n) = positions.get(id) {
                rows[n].matches.insert(index);
                open.insert(index);
            }
        }
    }
    let mut included = HashSet::new();
    while !open.is_empty() && ids.len() < limit {
        let mut best = None;
        for (n, row) in rows.iter().enumerate() {
            if included.contains(row.id) {
                continue;
            }
            let mut extra = None;
            let mut price = row.cost;
            let mut count = row.matches.intersection(&open).count();
            if !row.parent.is_empty() && !included.contains(row.parent) {
                let Some(&k) = positions.get(row.parent) else {
                    continue;
                };
                let support = &rows[k];
                if k == n
                    || ids.len() + 2 > limit
                    || !support.parent.is_empty() && !included.contains(support.parent)
                {
                    continue;
                }
                price += support.cost;
                count += support
                    .matches
                    .intersection(&open)
                    .filter(|i| !row.matches.contains(i))
                    .count();
                extra = Some(k);
            }
            if count > 0
                && price + cost <= budget
                && best.is_none_or(|(_, _, p, c)| price * c < p * count)
            {
                best = Some((n, extra, price, count))
            }
        }
        let Some((n, extra, price, _)) = best else {
            break;
        };
        for index in extra.into_iter().chain([n]) {
            let row = &rows[index];
            included.insert(row.id);
            ids.push(row.id);
            lines.push(row.body.clone());
            for i in &row.matches {
                open.remove(i);
            }
        }
        cost += price;
    }
    let profiles: Vec<_> = list(&o["profileLines"])
        .iter()
        .filter_map(Value::as_str)
        .map(text)
        .filter(|l| !l.is_empty())
        .take(o["profileLimit"].as_u64().unwrap_or(3) as usize)
        .collect();
    if !profiles.is_empty() {
        let block = format!("## 用户画像\n{}", profiles.join("\n"));
        let price = context::tokens(&block) + 1;
        if cost + price <= budget {
            cost += price;
            lines.push(block);
            for row in &rows {
                if profiles.iter().any(|line| {
                    line.split_once("] ").is_some_and(|(_, body)| {
                        body.strip_prefix(&row.quote)
                            .is_some_and(|tail| tail.is_empty() || tail.starts_with('（'))
                    })
                }) && included.insert(row.id)
                {
                    profile_ids.push(row.id)
                }
            }
        }
    }
    for row in &rows {
        if ids.len() >= limit {
            break;
        }
        if included.contains(row.id)
            || cost + row.cost > budget
            || !row.parent.is_empty() && !ids.contains(&row.parent)
        {
            continue;
        }
        included.insert(row.id);
        ids.push(row.id);
        lines.push(row.body.clone());
        cost += row.cost;
    }
    if lines.len() == 1 {
        return Value::Null;
    }
    lines.push(end.into());
    let block = lines.join("\n");
    let spent = context::tokens(&block);
    if spent > budget {
        return Value::Null;
    }
    json!({"text":block,"ids":ids,"itemCount":ids.len(),"profileIds":profile_ids,"estimatedTokens":spent})
}
pub(crate) fn inspect(op: &str, i: &Value) -> Option<Value> {
    let a = &i["args"];
    match op {
        "compileMemoryContext" => Some(compile(&a[0], &a[1])),
        "formatMemoryLine" => Some(json!(line(&a[0], "", a[1]["includeResolved"] != false))),
        _ => None,
    }
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn no_dangling_relation_or_overflow() {
        for width in [1, 13, 77, 540] {
            let records = json!([{"record":{"id":"b","content":"owner".repeat(width)}},{"record":{"id":"child","content":"chosen answer"},"relationFromId":"b"}]);
            for items in 0..4 {
                for budget in (0..700).step_by(13) {
                    let r = compile(
                        &records,
                        &json!({"maxItems":items,"maxTokens":budget,"evidenceSlots":[["child","b","b"],["child"]]}),
                    );
                    assert!(context::tokens(s(&r, "text")) <= budget);
                    let ids = list(&r["ids"]);
                    assert!(ids.len() <= items);
                    assert!(!ids.iter().any(|id| id == "child") || ids[0] == "b");
                }
            }
        }
    }
}

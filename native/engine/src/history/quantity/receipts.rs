//! Completed one-way trips, receipts and personal donations. The arithmetic
//! is attached to the exact set of delivered observations. A repeated receipt
//! does not increase a total. An inconsistent price invalidates it.
use super::*;
use std::collections::{BTreeMap, BTreeSet};
fn road_name(t: &str) -> String {
    t.trim().trim_end_matches(['.', '!']).to_lowercase()
}
fn driving(q: &str, goal: usize, spans: &[Fragment]) -> Value {
    let mut denied = BTreeSet::new();
    let mut trips = BTreeMap::new();
    let mut context = false;
    for f in spans {
        let t = f.text();
        if let Some(c) =
            rx!(r"(?i)^(?:actually, )?I (?:never drove|did not drive|didn't drive) to (.+)$")
                .captures(t)
        {
            denied.insert(road_name(&c[1]));
            continue;
        }
        if rx!(r"(?i)\b(?:round[ -]trip|back from|for work|for (?:groceries|a delivery)|commut\w*|suppose|planned|would|said|reported|could|almost|about \d+)\b").is_match(t){continue}
        let (name,amount,linked)=if let Some(c)=rx!(r"(?i)\bmy (?:recent |last )?(?:road )?trip to (.+?) - (?:it (?:only )?took me|I drove for) ([\w.-]+) hours? to (?:drive there|get there)\b").captures(t){
            (road_name(&c[1]),c[2].to_lowercase(),true)
        }else if let Some(c)=rx!(r"(?i)^(?:I (?:have |'ve )?had (?:some )?.*?, like when |I've had .*?, like when )?I drove for ([\w.-]+) hours? to ([\p{L} .'-]+?)(?: recently| on my (?:last |recent )?(?:road )?trip|[.!]?$)").captures(t){
            (road_name(&c[2]),c[1].to_lowercase(),t.contains("trip")||t.contains("like when"))
        }else{continue};
        let Some(value) = number::parse(&amount).filter(|v| *v > 0. && *v < 1e6 && v.fract() == 0.)
        else {
            continue;
        };
        let choices = trips.entry(name).or_insert_with(BTreeMap::new);
        let entry = choices
            .entry(value as u64)
            .or_insert_with(|| (f.hit(), linked));
        if linked {
            *entry = (f.hit(), true);
            context = true
        }
    }
    let mut rows = vec![];
    let mut hits = vec![];
    let mut complete = context && goal > 0 && trips.len() == goal;
    for (name, mut alternatives) in trips {
        if denied.contains(&name) || alternatives.len() != 1 {
            complete = false;
            continue;
        }
        let (n, (hit, _)) = alternatives.pop_first().unwrap();
        if context {
            rows.push((n, name));
            hits.push(hit)
        }
    }
    rows.sort();
    let mut p = slot(q, hits);
    p["detail"] = json!("elapsed-interval");
    p["elapsed"] = Value::Null;
    let unknown = "The one-way driving total is unknown.";
    p["evidenceNotice"] = json!(unknown);
    if complete {
        let total = rows.iter().map(|r| r.0).sum::<u64>();
        let sum = rows
            .iter()
            .map(|r| format!("{} hours", r.0))
            .collect::<Vec<_>>()
            .join(" + ");
        p["elapsed"] = json!({"hours":total,"trips":rows});
        p["atomicRelation"] = json!(true);
        p["conclusion"] = json!(format!(
            "Verified one-way driving time: {sum} = {total} hours."
        ));
    } else {
        p["evidenceNote"] = json!(format!("{unknown}\n"))
    }
    p
}
fn hour_claims(text: &str) -> Vec<u64> {
    number::lexer()
        .find_iter(text)
        .filter(|m| rx!(r"^\s*hours?\b").is_match(&text[m.end()..]))
        .filter_map(|m| {
            number::parse(m.as_str()).map(|n| if n.fract() == 0. { n as u64 } else { u64::MAX })
        })
        .collect()
}
fn route_agrees(v: &Value, a: &str) -> bool {
    let Some(total) = v["hours"].as_u64() else {
        return false;
    };
    if rx!(r"round[ -]trip|return journey|including the return|each way|approximately").is_match(a)
    {
        return false;
    }
    let trips = list(&v["trips"]);
    let mut claims = hour_claims(a);
    let Some(i) = claims.iter().position(|x| *x == total) else {
        return false;
    };
    if a.contains('=')
        && a.split_once('=')
            .is_none_or(|(_, v)| hour_claims(v).first() != Some(&total))
    {
        return false;
    }
    claims.remove(i);
    claims.sort();
    let mut expected = trips
        .iter()
        .filter_map(|x| x[0].as_u64())
        .collect::<Vec<_>>();
    expected.sort();
    if !claims.is_empty() && claims != expected {
        return false;
    }
    for c in rx!(r"(\d+) hours? (?:for|to) ([^,\n]+)").captures_iter(a) {
        let name = road_name(&c[2]);
        if !trips
            .iter()
            .any(|r| r[0].as_u64() == c[1].parse().ok() && r[1] == name)
        {
            return false;
        }
    }
    true
}
fn unknown(q: &str, detail: &str, hits: Vec<Value>, notice: &str) -> Value {
    let mut p = slot(q, vec![]);
    p["found"] = json!(hits.len());
    p["hits"] = json!(hits);
    p["detail"] = json!(detail);
    p["evidenceNotice"] = json!(notice);
    p
}
fn charity(q: &str, spans: &[Fragment]) -> Value {
    let mut totals = BTreeMap::new();
    let mut parts = vec![];
    for f in spans {
        let t = f.text();
        if unsure(t)
            || !rx!(r"(?i)^I (?:ran|completed|raised|personally raised|managed to raise)")
                .is_match(t)
            || !rx!(r"(?i)\bcharity\b").is_match(t)
        {
            continue;
        }
        if let Some(c)=rx!(r"(?i)^I (?:personally )?raised \$([\d,]+(?:\.\d+)?) (?:in total for charity|for charity in total)[.!]?$").captures(t) && let Some(n)=number(&c[1]){
            totals.entry(n).or_insert_with(||f.hit());
        }else if rx!(r"(?i)\b(?:raised|managed to raise) \$[\d,]+").is_match(t){parts.push(f.hit())}
    }
    if totals.len() != 1 {
        return unknown(
            q,
            "personal-total",
            parts,
            "The personal total is unknown. Collective proceeds and partial amounts are not a personal total.",
        );
    }
    let (amount, hit) = totals.pop_first().unwrap();
    let mut p = slot(q, vec![hit]);
    p["detail"] = json!("personal-total");
    p["total"] = json!(display(amount));
    p["evidenceNote"] = json!(format!("Verified personal total: ${}.\n", display(amount)));
    p
}
fn sales(q: &str, spans: &[Fragment]) -> Value {
    let mut receipts = BTreeMap::new();
    let mut disputed = false;
    let mut possible = vec![];
    for f in spans {
        let t = f.text().replace('’', "'").to_lowercase();
        if unsure(&t)
            || rx!(
                r"\b(?:your|their|her|his|our|friend's|said|wrote|example|pretend|might|planned)\b"
            )
            .is_match(&t)
        {
            continue;
        }
        let Some(c)=rx!(r"(?:^|, | - )i (?:just |even )?sold (\d+) (.+?) at (?:the )?(.+? market)(?: on ([\w, -]+?))?(?:, earning (?:a total of )?| for )\$([\d,]+(?:\.\d+)?)( each)?(?:[.,!]|$)").captures(&t) else{continue};
        possible.push(f.hit());
        let Some(n) = c[1].parse::<u64>().ok().filter(|n| *n > 0) else {
            disputed = true;
            continue;
        };
        let description = c[2].split(" from ").next().unwrap_or("");
        let product = description.split_whitespace().next_back().unwrap_or("");
        let unit = description.split_once(" of ").map(|x| x.0).unwrap_or("");
        let each = c.get(6).is_some();
        let Some(amount) =
            number(&c[5]).and_then(|x| x.checked_mul(if each { i128::from(n) } else { 1 }))
        else {
            disputed = true;
            continue;
        };
        let when = c.get(4).map(|x| x.as_str()).unwrap_or("");
        let key = (c[3].to_owned(), when.to_owned(), product.to_owned());
        let row = json!({"product":product,"goods":&c[2],"unit":unit,"quantity":n,"market":&c[3],"value":display(amount)});
        let formula = each.then(|| format!("{} × ${} = ${}", n, &c[5], display(amount)));
        let entry = receipts
            .entry(key)
            .or_insert_with(|| (amount, row.clone(), formula, f.hit()));
        disputed |= entry.1 != row
    }
    let total = receipts
        .values()
        .try_fold(0i128, |sum, r| sum.checked_add(r.0));
    if disputed || receipts.is_empty() || total.is_none() {
        return unknown(
            q,
            "market-sales",
            possible,
            "The market proceeds total is unknown.",
        );
    }
    let total = display(total.unwrap());
    let mut hits = vec![];
    let mut items = vec![];
    let mut details = vec![];
    for (_, (_, row, formula, h)) in receipts {
        hits.push(h);
        items.push(row);
        details.extend(formula)
    }
    let mut p = slot(q, hits);
    p["atomicRelation"] = json!(true);
    p["evidenceNotice"] = json!("The market proceeds total is unknown.");
    p["detail"] = json!("market-sales");
    p["total"] = json!(total);
    p["receipts"] = json!(items);
    p["conclusion"] = json!(format!(
        "Recorded market proceeds: ${total}. {}",
        details.join(", ")
    ));
    p
}
fn sales_answer(p: &Value, a: &str) -> bool {
    let Some(total) = p["total"].as_str() else {
        return false;
    };
    let rows = list(&p["receipts"]);
    if rx!(r"\b(?:each|per|average|mean|team|friend['’]s|his|hers|their|approximate)\b").is_match(a)
    {
        return false;
    }
    let money = rx!(r"\$([\d,]*\d(?:\.\d+)?)");
    let mut total_seen = false;
    if a.contains('=') {
        let Some(c) =
            rx!(r"((?:\$[0-9.,]+ *\+ *)+\$[0-9.,]+) *= *\$([0-9]+(?:\.[0-9]+)?)").captures(a)
        else {
            return false;
        };
        if &c[2] != total {
            return false;
        }
        let mut addends = money
            .captures_iter(&c[1])
            .map(|m| m[1].to_owned())
            .collect::<Vec<_>>();
        let mut expected = rows
            .iter()
            .map(|r| s(r, "value").to_owned())
            .collect::<Vec<_>>();
        addends.sort();
        expected.sort();
        if addends != expected {
            return false;
        }
    }
    for m in money.captures_iter(a) {
        let raw = m.get(0).unwrap();
        let value = &m[1];
        let prefix = &a[..raw.start()];
        let tail = &a[raw.end()..];
        if value == total {
            total_seen = true;
            continue;
        }
        let target = if let Some(t) = tail.strip_prefix(" from ") {
            Some(
                t.split(" and $")
                    .next()
                    .unwrap_or("")
                    .split([',', '.', '\n', ';'])
                    .next()
                    .unwrap_or(""),
            )
        } else if let Some(lead) = prefix.trim().strip_suffix(" earning") {
            Some(
                lead.rsplit([',', '.', '\n', ';'])
                    .next()
                    .unwrap_or("")
                    .rsplit(" and ")
                    .next()
                    .unwrap_or(""),
            )
        } else {
            None
        };
        if !rows.iter().filter(|r| r["value"] == value).any(|r| {
            let Some(t) = target else { return true };
            if !t.split_whitespace().any(|w| r["product"] == w)
                && (s(r, "market").is_empty() || !t.contains(s(r, "market")))
            {
                return false;
            }
            if let Some(n) = rx!(r"\b(\d+)\s+").captures(t) {
                let rest = &t[n.get(0).unwrap().end()..];
                if r["quantity"].as_u64() != n[1].parse().ok() || !rest.starts_with(s(r, "unit")) {
                    return false;
                }
            }
            true
        }) {
            return false;
        }
    }
    total_seen
}
pub(in crate::history) fn agrees(p: &Value, answer: &str) -> bool {
    let a = answer.to_lowercase();
    if unsure(&a) {
        return false;
    }
    match s(p, "detail") {
        "elapsed-interval" => route_agrees(&p["elapsed"], &a),
        "market-sales" => sales_answer(p, &a),
        "personal-total" => {
            let values = rx!(r"\$([\d,]*\d(?:\.\d+)?)")
                .captures_iter(&a)
                .map(|c| c[1].to_owned())
                .collect::<Vec<_>>();
            !values.is_empty()
                && values.iter().all(|n| n.as_str() == s(p, "total"))
                && !rx!(r"\b(?:we|team|together|our|collective|helped)\b").is_match(&a)
                && rx!(r"\b(?:you (?:personally )?raised|personal total)\b").is_match(&a)
        }
        _ => false,
    }
}
pub(in crate::history) fn resolve(q: &str, spans: &[Fragment]) -> Option<Vec<Value>> {
    let a = q.to_lowercase();
    if let Some(c) = rx!(
        r"^how many hours (?:in total )?did i spend driving to my (\w+) road[ -]trip destinations"
    )
    .captures(&a)
    {
        let n = number::parse(&c[1])?;
        return Some(vec![driving(q, n as usize, spans)]);
    }
    if rx!(r"^how much (?:money )?did i (?:personally )?raise for charity in total").is_match(&a) {
        return Some(vec![charity(q, spans)]);
    }
    if a.contains("total")
        && rx!(r"\b(?:i earned|did i earn) from selling my products at (?:the )?markets?\b")
            .is_match(&a)
    {
        return Some(vec![sales(q, spans)]);
    }
    None
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn equal_sums_do_not_validate_wrong_routes_or_price_breakdowns() {
        for a in 2..50 {
            let b = 100 - a;
            let trips = json!({"hours":100,"trips":[[a,"oak"],[b,"bay"]]});
            assert!(route_agrees(
                &trips,
                &format!("{a} hours + {b} hours = 100 hours.")
            ));
            assert!(!route_agrees(
                &trips,
                &format!("{} hours + {} hours = 100 hours.", a - 1, b + 1)
            ));
            assert!(!route_agrees(
                &trips,
                &format!("100 hours. {b} hours for oak, {a} hours for bay.")
            ));
            let receipt = json!({"total":"100","receipts":[{"value":a.to_string(),"product":"jars"},{"value":b.to_string(),"product":"plants"}]});
            assert!(sales_answer(
                &receipt,
                &format!("${a} from jars and ${b} from plants, total $100.")
            ));
            assert!(!sales_answer(
                &receipt,
                &format!("${b} from jars and ${a} from plants, total $100.")
            ));
        }
    }
}

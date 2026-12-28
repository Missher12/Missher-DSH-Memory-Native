//! Scoped arithmetic over delivered evidence. Amounts use six fixed
//! decimal places. A missing or incompatible operand cannot become zero.
use super::*;
mod answer;
mod discount;
pub(crate) mod expenses;
mod intent;
mod proof;
mod rank;
pub(super) mod receipts;
const SCALE: i128 = 1_000_000;
fn number(x: &str) -> Option<i128> {
    let x = x.replace(',', "");
    let (whole, frac) = x.split_once('.').unwrap_or((&x, ""));
    if frac.len() > 6
        || !frac.bytes().all(|v| v.is_ascii_digit())
        || !whole.bytes().all(|v| v.is_ascii_digit())
    {
        return None;
    }
    whole
        .parse::<i128>()
        .ok()?
        .checked_mul(SCALE)?
        .checked_add(format!("{frac:0<6}").parse::<i128>().ok()?)
}
fn display(v: i128) -> String {
    let n = v.unsigned_abs();
    let full = format!(
        "{}{}.{:06}",
        if v < 0 { "-" } else { "" },
        n / 1_000_000,
        n % 1_000_000
    );
    full.trim_end_matches('0').trim_end_matches('.').to_string()
}
fn list(v: &Value) -> &[Value] {
    v.as_array().map_or(&[], Vec::as_slice)
}
fn describe(plans: &[Value], proofs: &[Value]) -> Value {
    let Some(first) = plans.first() else {
        return Value::Null;
    };
    let q = &first["quantity"];
    if q["scope"]["role"] == "discount" {
        return discount::describe(proofs);
    }
    let scope = &q["scope"];
    let role = s(scope, "role");
    let op = s(q, "operation");
    let estimate = scope["estimated"] == true;
    let unit = proofs.first().map_or("", |v| s(v, "unit"));
    let subjects: Vec<_> = plans.iter().map(|p| s(&p["quantity"], "subject")).collect();
    let mut check = json!({"result":null,"unit":null,"subjects":subjects,"scopeRole":role,"measure":q["measure"],"operation":op,"estimated":estimate,"entity":scope["entity"],"spender":scope["spender"],"route":scope["route"]});
    if role == "trip" && proofs.len() != 2
        || proofs.len() != plans.len()
        || unit.is_empty()
        || op == "nonadditive"
        || proofs.iter().any(|v| {
            s(v, "unit") != unit
                || v["ambiguous"] == true
                || v["approximate"] == true && !estimate
                || v["related"] == true
        })
        || role == "trip"
            && (s(&proofs[0], "tripKey").is_empty() || proofs[0]["tripKey"] != proofs[1]["tripKey"])
        || matches!(role, "trip" | "property")
            && proofs
                .iter()
                .any(|v| s(v, "owner").is_empty() || v["owner"] != proofs[0]["owner"])
    {
        return check;
    }
    let Some(mut amounts) = proofs
        .iter()
        .map(|v| number(s(v, "amount")))
        .collect::<Option<Vec<_>>>()
    else {
        return check;
    };
    if op == "absolute-difference" {
        amounts.sort_unstable_by(|a, b| b.cmp(a))
    }
    let Some(result) = amounts.iter().skip(1).try_fold(amounts[0], |x, &y| {
        if op == "sum" {
            x.checked_add(y)
        } else {
            x.checked_sub(y)
        }
    }) else {
        return check;
    };
    let nums = amounts.into_iter().map(display).collect::<Vec<_>>();
    let result = display(result);
    let formatted = match unit {
        "cny" => format!("{result}元"),
        _ if q["language"] == "zh" && q["measure"].is_string() => format!("{result}{unit}"),
        "$" | "£" | "€" | "¥" | "₹" => format!("{unit}{result}"),
        _ => format!("{result} {unit}"),
    };
    check["result"] = json!(result);
    check["unit"] = json!(unit);
    check["expression"] = json!(format!(
        "{}{}{}",
        nums.join(if op == "sum" { " + " } else { " − " }),
        if estimate { " ≈ " } else { " = " },
        formatted
    ));
    check["equation"] = json!({"operands":nums,"operator":if op=="sum"{"+"}else{"-"}});
    check
}
fn format_note(parts: &[Value], facts: &[Value], check: &Value) -> String {
    let zh = parts[0]["quantity"]["language"] == "zh";
    let sum = check["operation"] == "sum" || !check["measure"].is_null();
    let label = match (zh, sum) {
        (true, true) => "合计",
        (true, false) => "差额",
        (false, true) => "Total",
        _ => "Difference",
    };
    let mut line = if check["result"].is_null() {
        if check["spender"] == true && !zh {
            "The total cannot be determined. These are individual item amounts only.".to_owned()
        } else {
            format!(
                "{label} = {}",
                if zh {
                    "无依据"
                } else {
                    "insufficient evidence"
                }
            )
        }
    } else {
        s(check, "expression").to_string()
    };
    if check["scopeRole"] == "reach" {
        line = if check["result"].is_string() {
            format!("Per-channel sum · {line}")
        } else {
            "Combined reach is unknown. Actual reach is unknown for channels without a measured audience.".into()
        }
    }
    if check["scopeRole"] == "count"
        && check["result"].is_null()
        && !zh
        && parts.iter().any(|p| rank::channel(p).is_some())
    {
        line = String::from("Total cannot be determined from the available counts.");
        for (p, v) in parts.iter().zip(facts) {
            if !s(v, "amount").is_empty() {
                line.push_str(&format!(
                    "\n- {} · {} {}",
                    s(&p["quantity"], "subject").to_lowercase(),
                    s(v, "amount"),
                    s(v, "unit")
                ))
            }
        }
        return format!("{}\n", line.replace('<', "‹").replace('>', "›"));
    }
    for (p, v) in parts.iter().zip(facts) {
        let q = &p["quantity"];
        let name = if q["scope"]["role"] == "property" && q["index"] == 0 {
            if zh {
                "获批借款上限"
            } else {
                "Borrowing ceiling"
            }
        } else {
            s(q, "subject")
        };
        let value = if v["ambiguous"] == true {
            if zh {
                "原话有冲突"
            } else {
                "conflicting evidence"
            }
        } else if v.is_null() {
            if zh { "无依据" } else { "no evidence" }
        } else {
            s(v, "value")
        };
        line.push_str(&format!(
            "\n- {name} = {}{value}",
            if v["approximate"] == true {
                if zh { "约" } else { "about " }
            } else {
                ""
            }
        ));
    }
    format!("{}\n", line.replace('<', "‹").replace('>', "›"))
}
fn key(v: &Value) -> String {
    json!([
        v["amount"],
        v["unit"],
        v["owner"],
        v["tripKey"],
        v["approximate"]
    ])
    .to_string()
}
fn summary(values: &[Value]) -> Value {
    match values {
        [] => Value::Null,
        [v] => v.clone(),
        _ => json!({"ambiguous":true}),
    }
}
// Followers are a different measure. A related excerpt may be
// inspected and withdrawn in the panel, never counted as delivered reach.
fn contextual_reach(p: &Value, row: &Value) -> Option<(Value, Value)> {
    let subject = s(&p["quantity"], "subject").to_lowercase();
    let (channel, object) = subject.split_once(' ')?;
    let text = s(row, "text");
    let sections = proof::pieces(text);
    for (n, &(a, b)) in sections.iter().enumerate() {
        let body = text[a..b].to_lowercase();
        if unsure(&body) {
            continue;
        }
        let start = sections[n.saturating_sub(2)].0;
        let context = text[start..a].to_lowercase();
        if object.contains("creator")
            && context.contains(channel)
            && body.contains("creator")
            && body.contains("promot")
            && rx!(r"[\d,]+ followers").is_match(&body)
        {
            let mut h = source::hit(row, a, b);
            h["measure"] = json!("followers");
            h["verified"] = json!(false);
            return Some((Value::Null, h));
        }
        if context.contains(&subject)
            && body.contains(&format!("my previous {object}"))
            && !text[start..a].contains('\n')
        {
            let mut reduced = p.clone();
            reduced["quantity"]["subject"] = json!(object);
            if let Some((_, _, value)) = proof::witnesses(&reduced, &text[a..b]).into_iter().next()
            {
                return Some((value, source::hit(row, start, b)));
            }
        }
    }
    None
}
pub(super) fn resolve(
    db: &Connection,
    project: &str,
    query: &str,
    at: i64,
    rows: &[Value],
) -> Result<Option<Vec<Value>>> {
    if let Some(slots) = discount::resolve(db, project, query, at, rows)? {
        return Ok(Some(slots));
    }
    let mut plans = intent::plan(query);
    if plans.is_empty() {
        return Ok(None);
    }
    let mut facts = vec![];
    for p in &mut plans {
        let q = &p["quantity"];
        let scope = &q["scope"];
        let name = s(q, "subject");
        let term = match s(scope, "role") {
            "fundraiser" => s(scope, "entity"),
            "property" if !s(scope, "entity").is_empty() => s(scope, "entity"),
            "property" if q["index"] == 0 => "pre-approval",
            "property" => "sale price",
            "trip" => "trip",
            _ => name,
        };
        let mut hits = vec![];
        let mut values = vec![];
        let mut known = std::collections::HashSet::new();
        for row in rows {
            let raw = s(row, "text");
            for (start, end, v) in proof::witnesses(p, raw) {
                if known.insert(key(&v)) {
                    values.push(v);
                    hits.push(source::hit(row, start, end))
                }
            }
        }
        for row in binding::live(db, project, term, at)? {
            for (_, _, v) in proof::witnesses(p, s(&row, "content")) {
                if known.insert(key(&v)) {
                    values.push(v);
                    hits.push(binding::record_hit(&row))
                }
            }
        }
        if hits.is_empty() && scope["role"] == "count" && rank::channel(p).is_some() {
            for (v, links) in rank::find(p, rows) {
                if known.insert(key(&v)) {
                    values.push(v);
                    hits.extend(links.into_iter().map(rank::english));
                }
            }
        }
        let mut related = vec![];
        if scope["role"] == "reach" {
            for row in rows {
                if let Some((v, h)) = contextual_reach(p, row) {
                    if v.is_null() {
                        related.push(h)
                    } else if known.insert(key(&v)) {
                        values.push(v);
                        hits.push(h)
                    }
                }
            }
        }
        let mut fact = summary(&values);
        let hide_disputed = scope["role"] == "paired" && values.len() > 1;
        if let Some(v) = fact.as_object_mut() {
            v.remove("quote");
        }
        p["quantityProof"] = fact.clone();
        facts.push(fact);
        p["found"] = json!(hits.len() + related.len());
        if hide_disputed {
            p["hits"] = json!(hits);
            hits.clear();
        }
        if hits.is_empty() && !related.is_empty() {
            p["hits"] = json!(related);
            p["differentMeasure"] = json!(true);
            p["evidenceNotice"] =
                json!("Combined reach is unknown. No verified actual reach is available.");
        }
        p["injected"] = json!(hits);
        p["atomicRelation"] = json!(true)
    }
    // General item-price recall may have a useful related passage when
    // no amount can be attributed to either requested item. An explicit
    // payment query must never fall back to a catalogue price or a bundle.
    if facts.iter().all(Value::is_null)
        && plans[0]["quantity"]["scope"]["role"] == "item-price"
        && plans[0]["quantity"]["scope"]["paid"] != true
    {
        for p in &mut plans {
            let name = s(p, "query").to_lowercase();
            let words = name.split_whitespace().collect::<Vec<_>>();
            if words.len() < 2 {
                continue;
            }
            for row in rows {
                let text = s(row, "text");
                for (a, b) in proof::pieces(text) {
                    let piece = &text[a..b];
                    if unsure(piece) || piece.ends_with(['?', '？']) {
                        continue;
                    }
                    let normalized = piece.to_lowercase();
                    let parts = normalized
                        .split(|x: char| !x.is_alphanumeric())
                        .filter(|x| !x.is_empty())
                        .collect::<Vec<_>>();
                    let matched = parts
                        .iter()
                        .enumerate()
                        .filter(|(_, t)| **t == words[0])
                        .any(|(i, _)| {
                            let mut required = words.iter().skip(1).peekable();
                            for word in parts.iter().skip(i + 1).take(words.len() + 3) {
                                if required.peek() == Some(&word) {
                                    required.next();
                                }
                            }
                            required.peek().is_none()
                        });
                    if !matched || !normalized.contains(" and ") || normalized.contains(&name) {
                        continue;
                    }
                    let hit = source::hit(row, a, b);
                    p["found"] = json!(1);
                    p["injected"] = json!([hit]);
                    p["relatedOnly"] = json!(true);
                    p["deepSource"] = json!({"query":name,"tokens":context::tokens(piece)});
                    break;
                }
                if p["found"] == 1 {
                    break;
                }
            }
        }
    }
    let check = describe(&plans, &facts);
    if let Some(index) = facts.iter().position(|v| !v.is_null()) {
        if check["estimated"] == true && check["result"].is_null() {
            let Some(n) = facts.iter().position(Value::is_null) else {
                return Ok(Some(plans));
            };
            let missing = s(&plans[n], "query").replace('<', "‹").replace('>', "›");
            for p in &mut plans {
                p["hits"] = p["injected"].take();
                p["injected"] = json!([]);
                p["quantityProof"] = Value::Null;
            }
            plans[0]["evidenceNotice"] = json!(format!(
                "The savings cannot be calculated from the recorded fares. No verified {missing} fare is available."
            ));
        } else {
            plans[index]["evidenceNote"] = json!(format_note(&plans, &facts, &check));
        }
    }
    for p in &mut plans {
        if list(&p["injected"])
            .first()
            .is_some_and(|h| h["label"] == "original")
        {
            let name = s(p, "query")
                .to_lowercase()
                .replace('<', "‹")
                .replace('>', "›");
            p["evidenceNote"] = json!(format!(
                "{}Evidence for the same item above ({name})\n",
                s(p, "evidenceNote")
            ));
        }
    }
    Ok(Some(plans))
}
pub(crate) fn delivered(parts: &mut [Value]) -> Option<Value> {
    if !parts.first()?["quantity"].is_object() {
        return None;
    }
    let mut facts = vec![];
    for p in parts.iter_mut() {
        if list(&p["injected"]).is_empty() {
            p["quantityProof"] = Value::Null;
        }
        p.as_object_mut()?.remove("evidenceNote");
        facts.push(p["quantityProof"].clone());
    }
    if facts.iter().all(Value::is_null)
        && parts
            .iter()
            .all(|p| p["found"] == 0 || p["relatedOnly"] == true)
    {
        return None;
    }
    Some(describe(parts, &facts))
}
pub(crate) use answer::{agrees, assess};
pub(crate) fn inspect(op: &str, i: &Value) -> Option<Value> {
    let a = &i["args"];
    let t = a[1].as_str().unwrap_or("");
    Some(match op {
        "quantityRecallPlan" => json!(intent::plan(a[0].as_str()?)),
        "quantityEvidence" => summary(
            &proof::witnesses(&a[0], t)
                .into_iter()
                .map(|x| x.2)
                .collect::<Vec<_>>(),
        ),
        "describeQuantities" => describe(list(&a[0]), list(&a[1])),
        "quantityResultCovered" | "unsupportedQuantityResult" => {
            let mut check = a[0].clone();
            reports::legacy::read_check(&mut check);
            json!(if op == "quantityResultCovered" {
                answer::covered(&check, t)
            } else {
                answer::unsupported(&check, t)
            })
        }
        _ => return None,
    })
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn sums_are_decimal_symmetric_and_require_every_operand() {
        let p = intent::plan("What is the total cost of the screen and keyboard?");
        for a in [0, 1, 2, 9999, 999999, 1_000_000, 17_000_005] {
            for b in [0, 1, 3, 999, 12_000_000] {
                let proof = |x| json!({"amount":display(x),"unit":"$"});
                let sum = describe(&p, &[proof(a), proof(b)]);
                assert_eq!(sum["result"], display(a + b));
                assert_eq!(sum["result"], describe(&p, &[proof(b), proof(a)])["result"]);
                for bad in [
                    Value::Null,
                    json!({"ambiguous":true}),
                    json!({"unit":"€","amount":display(b)}),
                    json!({"unit":"$","amount":display(b),"approximate":true}),
                ] {
                    assert!(describe(&p, &[proof(a), bad])["result"].is_null());
                }
            }
        }
        assert!(number("0.0000001").is_none());
        assert!(number("9999999999999999999999999999999999999999999").is_none());
    }
    #[test]
    fn reference_owner_and_operand_identity_are_not_interchangeable() {
        for (one, two) in [("North", "South"), ("Cedar", "Maple"), ("Hill", "Blue")] {
            let query = format!(
                "How much more was the pre-approval amount for {one} House than the final sale price of {one} House?"
            );
            let plans = intent::plan(&query);
            let bad = format!(
                "I mentioned {one} House earlier. The final sale price for {two} House was $400 while {one} House was being discussed."
            );
            assert!(proof::witnesses(&plans[1], &bad).is_empty());
            let trip = intent::plan(
                "How much more did I have to pay for the trip after the initial quote?",
            );
            for rev in [one, two] {
                let price = |a, b: &str| json!({"amount":a,"unit":"$","owner":"shop","tripKey":b});
                let result = describe(&trip, &[price("12.45", one), price("2.15", rev)]);
                assert_eq!(result["result"].is_string(), one == rev);
                if one == rev {
                    assert!(answer::covered(
                        &result,
                        "The difference was $12.45 - $2.15 = $10.30."
                    ));
                    assert!(!answer::covered(
                        &result,
                        "The difference was $12.40 - $2.10 = $10.30."
                    ));
                }
            }
        }
    }
    #[test]
    fn removing_any_witness_also_removes_the_derived_total() {
        let plans = intent::plan("What is the total cost of the latch and hook?");
        for i in 0..2 {
            let mut parts = plans.clone();
            for p in &mut parts {
                p["found"] = json!(1);
                p["quantityProof"] = json!({"amount":"18.12","unit":"$"});
                p["injected"] = json!([{"verified":true}]);
            }
            assert_eq!(delivered(&mut parts).unwrap()["result"], "36.24");
            parts[i]["injected"] = json!([]);
            assert!(delivered(&mut parts).unwrap()["result"].is_null());
            assert!(parts[i]["quantityProof"].is_null());
        }
    }
}

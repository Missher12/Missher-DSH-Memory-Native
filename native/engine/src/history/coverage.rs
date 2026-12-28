//! Validate what the answer actually says, separately from retrieval.
use super::*;
fn match_state(p: &Value, answer: &str, value: &str) -> bool {
    let state = &p["stateField"];
    let field = regex::escape(s(state, "field"));
    let past = state["phase"] == "previous";
    let language = s(state, "language");
    if unsure(answer) {
        return false;
    }
    let pattern = if language == "zh" {
        if !answer.contains(s(state, "field")) {
            return false;
        }
        let words = if past {
            "原来|之前|以前|曾经"
        } else {
            "现在|如今|目前|当前"
        };
        format!(r#"(?:{words})(?:是|为)(?:在)?[“「‘"]?([^，,；;。！？!”」’"\s]+)"#)
    } else if state["kind"] == "work" {
        r"(?i)(?:your (?:previous|old|former) (?:job|occupation|role|work role) was|you were) (?:an? )?([^.;,]+)".to_owned()
    } else if past {
        format!(
            r"(?i)your (?:previous|old|former) {field}(?: before you (?:changed|updated|renamed|replaced) it)? (?:was|were) ([^.;,]+)"
        )
    } else {
        format!(r"(?i)your (?:current|new) {field} (?:is|are) ([^.;,]+)")
    };
    let Ok(re) = Regex::new(&pattern) else {
        return false;
    };
    let mut found = false;
    for c in re.captures_iter(answer) {
        if state["kind"] == "work"
            && rx!(r"(?i)^(?:familiar with|interested in|aware of|responsible for) ")
                .is_match(&c[1])
        {
            continue;
        }
        if c[1].trim().to_lowercase() != value {
            return false;
        }
        found = true;
    }
    found
}
fn match_personal(q: &str, answer: &str, value: &str) -> bool {
    let q = personal::canonical(q);
    let answer = personal::canonical(answer);
    let answer = answer.trim_end_matches(['.', '!', '。']);
    if unsure(answer) {
        return false;
    }
    if answer == value {
        return true;
    }
    if let Some(c) = rx!(r"^where did i (?:complete|finish|earn|get) my (.+?)\??$").captures(&q) {
        let Ok(re) = Regex::new(&format!(
            r"^you (?:completed|finished|earned|got) your {} (?:at|from) {}$",
            regex::escape(&c[1]),
            regex::escape(value)
        )) else {
            return false;
        };
        return re.is_match(answer);
    }
    if let Some(c)=rx!(r"^what did my (.+?) (?:give|gave|buy|get) (?:to )?me (?:as a |for my )?(\w+) (?:gift|present)").captures(&q){
        let Ok(re)=Regex::new(&format!(r"^your {} (?:gave|bought|got|sent) you {}(?: for your {}| as a {} (?:gift|present))?$",
            regex::escape(&c[1]),regex::escape(value),regex::escape(&c[2]),regex::escape(&c[2])))else{return false};
        return re.is_match(answer)
    }
    false
}
// A procedural answer may replace "authorization" with "sign-off", but
// must keep the responsible party and every attested form of approval.
fn approval(quote: &str, answer: &str) -> bool {
    let requirement = rx!(
        r"(?i)\brequires? (written|signed|recorded|verbal) (?:authorization|approval|sign-off) (?:from|by) (?:the )?([a-z]+(?: [a-z]+){0,3})[.!]?$"
    );
    let Some(fields) = requirement.captures(quote) else {
        return false;
    };
    if rx!(r"(?i)\b(?:no|never|not|without|unless|instead|or|doesn.t|don.t|optional|unnecessary)\b")
        .is_match(answer)
    {
        return false;
    }
    let Ok(rule) = Regex::new(&format!(
        r"(?i)^(?:please )?(?:get|obtain|secure|request) {} (?:approval|authorization|sign-off) (?:from|by) (?:the )?{}[.!]?$",
        regex::escape(&fields[1]),
        regex::escape(&fields[2])
    )) else {
        return false;
    };
    rule.is_match(answer.trim())
}
pub fn assess(p: &Value, answer: &str) -> Option<Value> {
    let hits = p["injected"].as_array()?;
    let value = s(p, "proofValue");
    if (p["orderUnknown"] == true
        || p["detail"] == "personal-total"
        || p["detail"] == "market-sales"
        || p["detail"] == "dated-expenses")
        && hits.is_empty()
    {
        return Some(json!({"answerCoverage":"not-injected","answerExcerpt":null}));
    }
    let ok = if hits.is_empty()
        && p["differentMeasure"] == true
        && answer
            .to_lowercase()
            .contains(&s(p, "query").to_lowercase())
        && rx!(r"(?i)reach(?:ed)? [^.!?]*\d").is_match(answer)
    {
        false
    } else if hits.is_empty() {
        return Some(json!({"answerCoverage":"no-evidence","answerExcerpt":null}));
    } else if p["valueConflict"] == true {
        let kind = s(p, "detail");
        let mut reported = fields::extract(kind, answer);
        let mut values = hits
            .iter()
            .flat_map(|h| fields::extract(kind, s(h, "text")))
            .collect::<Vec<_>>();
        reported.sort();
        values.sort();
        values.dedup();
        !values.is_empty()
            && values == reported
            && rx!(r"矛盾|不一致|冲突").is_match(answer)
            && !rx!(r"确认现行|最终为|确定是|已经核实").is_match(answer)
    } else if hits.iter().any(|h| h["verified"] != true) {
        false
    } else if matches!(
        s(p, "detail"),
        "market-sales" | "elapsed-interval" | "personal-total"
    ) {
        quantity::receipts::agrees(p, answer)
    } else if p["detail"] == "dated-expenses" {
        quantity::expenses::agrees(&p["expenses"], answer)
    } else if p["quantity"].is_object() {
        quantity::agrees(p, answer)
    } else if hits.iter().any(|h| h["provenance"] == "selection") {
        !unsure(answer)
            && hits.iter().all(|h| {
                !s(h, "selectedQuote").is_empty()
                    && (answer
                        .to_lowercase()
                        .contains(&s(h, "selectedQuote").to_lowercase())
                        || h["kind"] == "knowledge" && approval(s(h, "selectedQuote"), answer))
            })
    } else if let Some(ok) = count::leadership(p, answer) {
        ok
    } else if p["declaredCount"]["derived"] == true {
        derived::agrees(&p["declaredCount"], answer)
    } else if p["declaredCount"].is_object() {
        count::matches(answer, &p["declaredCount"])
    } else if p["eventLocation"].is_object() {
        hits.len() == 2 && place::agrees(&p["eventLocation"], answer)
    } else if p["eventOrder"].is_object() {
        interval::order::agrees(answer, &p["eventOrder"])
    } else if p["durationAtEvent"].is_object() {
        interval::anchored::agrees(answer, &p["durationAtEvent"])
    } else if p["eventAge"].is_object() {
        interval::matches(answer, &p["eventAge"])
            && !(rx!(r"(?i)\b(?:was|happened|occurred) (?:just )?today\b|就是今天")
                .is_match(answer)
                && p["eventAge"]["days"] != 0)
    } else if p["eventEndpoint"] == true {
        interval::documents::endpoint_agrees(p, answer)
    } else if p["calendar"]["delivery"] == true {
        interval::documents::agrees(answer, &p["calendar"])
    } else if p["detail"] == "calendar-interval" {
        interval::matches(answer, &p["calendar"])
    } else if p["physicalQuantity"].is_object() {
        unit::agree(&p["physicalQuantity"], answer)
    } else if p["weekend"].is_object() {
        calendar::weekend_answer(&p["weekend"], answer)
    } else if p["eventCount"].is_object() {
        p["eventCount"]["confirmed"] == calendar::delivered_count(&p["eventCount"], hits.len())
            && calendar::count_agrees(&p["eventCount"], answer)
    } else if p["personalBest"].is_object() {
        race::best_agrees(&p["personalBest"], answer)
    } else if p["race"].is_object() {
        race::compare(answer, p)
    } else if p["timeMeasure"]["kind"] == "routine" {
        routine::agrees(&p["timeMeasure"], answer)
    } else if p["timeMeasure"].is_object() {
        return Some(measure::grade(p, answer));
    } else if value.is_empty() && rx!(r"(?i)\b(?:gift|present)\b").is_match(s(p, "query")) {
        let selected = hits
            .iter()
            .map(|h| json!({"text":s(h,"selectedQuote")}))
            .collect::<Vec<_>>();
        let q = s(p, "query");
        personal::lookup(q, &fragments(&selected)).is_some_and(|slots| {
            let value = s(&slots[0], "proofValue");
            !value.is_empty() && match_personal(q, answer, value)
        })
    } else if value.is_empty() {
        return None;
    } else if p["stateField"].is_object() {
        match_state(p, answer, value)
    } else {
        match_personal(s(p, "query"), answer, value)
    };
    Some(if ok {
        json!({"answerCoverage":"covered","answerExcerpt":answer.chars().take(240).collect::<String>()})
    } else {
        json!({"answerCoverage":"unverified","answerExcerpt":null})
    })
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn phase_cannot_be_swapped() {
        for n in 1..=32 {
            let old = format!("蓝树{n}");
            let new = format!("青鸟{n}");
            let p = json!({"injected":[{"verified":true}],"stateField":{"field":"通道","language":"zh","phase":"previous"},"proofValue":old});
            for (a, b, expect) in [(&old, &new, "covered"), (&new, &old, "unverified")] {
                let answer = format!("通道原来是{a}，现在是{b}。");
                assert_eq!(assess(&p, &answer).unwrap()["answerCoverage"], expect);
            }
        }
    }
}

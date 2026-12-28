//! A set of dated, independently supported payments establishes a subtotal.
//! Even complete coverage of a local archive cannot prove full annual spend.
use super::*;
use chrono::{Datelike, NaiveDate};
use std::collections::{BTreeMap, BTreeSet};
use unicode_normalization::UnicodeNormalization;
fn plan(query: &str, at: i64, zone: &str) -> Option<Value> {
    let t = query.nfkc().collect::<String>().to_lowercase();
    let c=rx!(r"^how much(?: total)?(?: money)?(?: in total)? (?:have|did) (i|we) (?:spent|spend|paid|pay) (?:in total )?(?:on|for) ([\pL][\pL\pN -]{1,38}?)(?:[- ]related)? (?:expenses|purchases|costs) (?:this year|year[- ]to[- ]date|since the (?:start|beginning) of (?:this|the) year)[?!。]*$").captures(t.trim())?;
    let category = c[2].trim();
    if rx!(r"\b(and|or|all|other)\b").is_match(category) {
        return None;
    }
    let day = calendar::civil(at, zone)?;
    Some(
        json!({"actor":&c[1],"category":category,"year":day.year(),"through":day.to_string(),"timeZone":zone,
        "search":format!("{category} bought purchased spent paid cost installed replaced repair receipt refund returned")}),
    )
}
fn item(t: &str) -> String {
    rx!(r"^(?:(?:a|an|the|my|our|new|set of|pair of)\s+)+")
        .replace(t.trim(), "")
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ")
}
fn category(p: &Value) -> Option<Regex> {
    Regex::new(&format!(r"(?i)\b{}s?\b", regex::escape(s(p, "category")))).ok()
}
fn within(day: NaiveDate, zone: &str, through: NaiveDate, request_zone: &str) -> bool {
    if day.year() != through.year() || day > through {
        return false;
    }
    if zone == request_zone {
        return true;
    }
    // Require the entire local day to be inside the request's year-to-date.
    fn boundary(day: NaiveDate, zone: &str) -> Option<jiff::Timestamp> {
        let date = day.to_string().parse::<jiff::civil::Date>().ok()?;
        Some(
            date.at(0, 0, 0, 0)
                .to_zoned(jiff::tz::TimeZone::get(zone).ok()?)
                .ok()?
                .timestamp(),
        )
    }
    let range = || {
        Some(
            boundary(day, zone)? >= boundary(through.with_ordinal(1)?, request_zone)?
                && boundary(day.succ_opt()?, zone)? <= boundary(through.succ_opt()?, request_zone)?,
        )
    };
    range() == Some(true)
}
fn payments(plan: &Value, spans: &[Fragment]) -> Option<Value> {
    let through: NaiveDate = s(plan, "through").parse().ok()?;
    let actor = s(plan, "actor");
    let pattern = category(plan)?;
    let mut refunded = BTreeSet::new();
    let mut ledger: BTreeMap<(String, NaiveDate), BTreeMap<(String, i128), Vec<usize>>> =
        BTreeMap::new();
    let mut service: Option<(usize, NaiveDate, usize)> = None;
    let mut place_dates: BTreeMap<(String, String), BTreeMap<(NaiveDate, String), usize>> =
        BTreeMap::new();
    let mut charges = vec![];
    let seller = Regex::new(&format!(
        r"\b(?:the|my|our) ((?:local )?{} (?:shop|store|dealer)(?: downtown)?)\b",
        regex::escape(s(plan, "category"))
    ))
    .ok()?;
    for (index, f) in spans.iter().enumerate() {
        let text = f.text();
        let t = text.nfkc().collect::<String>().to_lowercase();
        let prev = service
            .take()
            .filter(|(n, _, _)| std::ptr::eq(spans[*n].v, f.v));
        if proof::denied(&t)||rx!(r#"(?i)\b(unless|would|could|hypothetical|quoted|claimed|said|heard|guessed|expected to|planning to|going to|want to|instead of|annually|per|each|not)\b|^\s*["“>]"#).is_match(&t){continue}
        if let Some(c) =
            rx!(r"\b(i|we)(?:['’]ve| have)? (?:returned|got a refund for) ([^.,!?]+)").captures(&t)
            && &c[1] == actor
        {
            refunded.insert(item(&c[2]));
        }
        if rx!(r"\b(returned|refund(?:ed)?|cancel(?:l)?ed|credited|rebate|borrowed|rented)\b")
            .is_match(&t)
        {
            continue;
        }
        let relevant = pattern.is_match(&t);
        let zone = s(f.v, "timeZone");
        let date = interval::date(text, f.v);
        let shop = seller.captures(&t).map(|c| c[1].to_string());
        if relevant && let Some(day) = date {
            if let Some(c)=rx!(r"\b(i|we) (?:remember taking|took|brought|took in) (?:my|our|the) .+? (?:in )?(?:for|to get) (?:a |an |the )?(?:tune-up|servic(?:e|ing)|repairs?)\b").captures(&t)&&&c[1]==actor{
                service=Some((index,day,2));
                continue
            }
            if let Some(ref place)=shop&&let Some(c)=rx!(r"(?i)\b(i|we)(?:['’]ve| have)? (?:bought|purchased|got) (.{2,78}?) (?:from|on|at)\b").captures(text)&&c[1].to_lowercase()==actor&&rx!(r"\b\p{Lu}[\pL\pN'-]+ \p{Lu}[\pL\pN'-]+").is_match(&c[2]){
                place_dates.entry((item(&c[2].to_lowercase()),place.clone())).or_default().insert((day,zone.to_owned()),index);
            }
        }
        let amounts = proof::amounts(&t)
            .into_iter()
            .filter(|m| !m.unit.is_empty())
            .collect::<Vec<_>>();
        let [money] = amounts.as_slice() else {
            continue;
        };
        let before = t[..money.start].trim_end();
        let after = &t[money.end..];
        let mut linked = None;
        let name=if let Some(c)=rx!(r"\b(i|we)(?:['’]ve| have)? (?:(?:just|actually|recently|also|already) ){0,3}(?:paid|spent)$").captures(before)&&&c[1]==actor{
            let Some(c)=rx!(r"^\s+(?:on|for) ([\pL\pN '’+-]{2,79}?)(?:\s+(?:on|in|at|yesterday|today)\b|[,.!?]|$)").captures(after)else{continue};
            item(&c[1])
        }else{
            if !rx!(r"^(?:\s*[.!]?$|\s*[,;]|\s+(?:on|at|from|yesterday|today)\b)").is_match(after){continue}
            if let Some(c)=rx!(r"\b(i|we)(?:['’]ve| have)? (?:(?:just|actually|recently|also|already) ){0,3}(?:bought|purchased|paid for) ([\pL\pN '’+-]{2,79}) for$").captures(before)&&&c[1]==actor{
                item(&c[2])
            }else if let Some(c)=rx!(r"\b(i|we) (?:got|had) ([\pL\pN '’+-]{2,79}) (?:installed|repaired|replaced),? (?:which (?:was|were)|for|and it cost (?:me|us))$").captures(before)&&&c[1]==actor{
                if t.contains("while i was there")||t.contains("while we were there"){linked=prev}
                item(&c[2])
            }else if let Some(c)=rx!(r"\b(?:replace|repair|install) ([\pL\pN '’+-]{2,79}), which (i|we) did,? and it cost (me|us)$").captures(before)&&&c[2]==actor&&(&c[3]=="me")== (actor=="i")&&prev.is_some(){
                linked=prev;
                item(&c[1])
            }else{continue}
        };
        if name.is_empty() || !relevant && linked.is_none() {
            continue;
        }
        if let Some((n, day, left)) = linked
            && left > 1
        {
            service = Some((n, day, left - 1))
        }
        charges.push((
            name,
            index,
            money.unit.to_owned(),
            money.amount,
            date,
            zone,
            shop,
            linked,
        ));
    }
    for (name, n, unit, value, date, zone, shop, linked) in charges {
        if refunded.contains(&name) {
            continue;
        }
        let mut proof = vec![n];
        let (day, zone) = if let Some((idx, day, _)) = linked {
            proof.insert(0, idx);
            (date.unwrap_or(day), zone)
        } else if let Some(d) = date {
            (d, zone)
        } else if let Some(place) = shop
            && let Some(matches) = place_dates.get(&(name.clone(), place))
            && matches.len() == 1
        {
            let ((d, z), idx) = matches.first_key_value()?;
            proof.push(*idx);
            (*d, z.as_str())
        } else {
            continue;
        };
        if !within(day, zone, through, s(plan, "timeZone")) {
            continue;
        }
        let candidates = ledger.entry((name, day)).or_default();
        let row = candidates.entry((unit, value)).or_default();
        if row.is_empty() || proof.len() < row.len() {
            *row = proof
        }
    }
    let mut total = 0i128;
    let mut currency = None;
    let mut indices = BTreeSet::new();
    for ((name, day), entries) in &ledger {
        if entries.len() != 1 {
            continue;
        }
        let ((unit, amount), rows) = entries.first_key_value()?;
        let zone = s(spans[*rows.first()?].v, "timeZone");
        if [day.pred_opt(), day.succ_opt()]
            .into_iter()
            .flatten()
            .any(|other| {
                ledger.get(&(name.clone(), other)).is_some_and(|m| {
                    m.values()
                        .flatten()
                        .any(|n| s(spans[*n].v, "timeZone") != zone)
                })
            })
        {
            continue;
        }
        if currency.replace(unit).is_some_and(|prev| prev != unit) {
            return None;
        }
        total = total.checked_add(*amount)?;
        indices.extend(rows.iter().copied());
    }
    let unit = currency?;
    let subtotal = if unit == "cny" {
        format!("{}元", display(total))
    } else {
        format!("{}{}", unit, display(total))
    };
    let summary = format!(
        "The full total is unknown, and the records confirm a subtotal of {subtotal} for {}-related expenses this year.",
        s(plan, "category")
    );
    Some(
        json!({"summary":summary,"indices":indices,"expenses":{"subtotal":subtotal,"category":plan["category"],"year":plan["year"],"fullTotalKnown":false}}),
    )
}
pub(in crate::history) fn agrees(p: &Value, answer: &str) -> bool {
    let text = answer
        .nfkc()
        .collect::<String>()
        .to_lowercase()
        .replace(['*', '_'], "");
    let a = proof::amounts(&text)
        .into_iter()
        .filter(|m| !m.unit.is_empty())
        .collect::<Vec<_>>();
    let Some(expected) = proof::amounts(s(p, "subtotal")).into_iter().next() else {
        return false;
    };
    let [m] = a.as_slice() else { return false };
    let before = text[..m.start]
        .rsplit_once(['.', '!', '?'])
        .map_or(&text[..m.start], |(_, v)| v);
    let after = text[m.end..].split(['.', '!', '?']).next().unwrap_or("");
    let line = format!("{before} {after}");
    m.unit==expected.unit&&m.amount==expected.amount&&p["fullTotalKnown"]==false&&category(p).is_some_and(|re|re.is_match(&line))
    &&rx!(r"\b(?:records? (?:confirm|show|indicate)|documented|recorded|verified|subtotal|at least)\b").is_match(&line)
    &&rx!(r"\b(?:full|complete|actual|true|exact|annual) (?:yearly |annual )?total (?:is unknown|cannot be (?:determined|confirmed|calculated)|is not known)\b").is_match(&text)
    &&!rx!(r"\b(?:(?:last|previous|next) year|(?:this|last|next) (?:month|week)|today|yesterday|(?:spent|paid) (?:a )?total of)\b|(?:full|complete|actual|true|exact|annual|yearly) (?:yearly |annual )?(?:total|spending|expenses) (?:is|was|comes to|totals) (?:exactly )?(?:[\p{Sc}\d]|(?:usd|cad|gbp|eur)\s)").is_match(&text)
    &&rx!(r"\b(?:in|during|for) ([12]\d{3})\b").captures_iter(&text).all(|m|m[1].parse::<i64>().ok()==p["year"].as_i64())
}
pub(in crate::history) fn resolve(
    q: &str,
    at: i64,
    zone: &str,
    spans: &[Fragment],
) -> Option<Vec<Value>> {
    let plan = plan(q, at, zone)?;
    let result = payments(&plan, spans).unwrap_or(Value::Null);
    let hits = result["indices"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(|n| Some(spans.get(n.as_u64()? as usize)?.hit()))
        .collect();
    let mut part = slot(q, hits);
    part["detail"] = json!("dated-expenses");
    part["atomicRelation"] = json!(true);
    part["evidenceNotice"] = json!("The full total is unknown.");
    if result.is_object() {
        part["expenses"] = result["expenses"].clone();
        part["conclusion"] = result["summary"].clone();
    }
    Some(vec![part])
}
pub(crate) fn request(i: &Value) -> Result<Value> {
    match s(i, "action") {
        "plan" => Ok(json!(plan(
            s(i, "query"),
            i["clock"]["eventTime"].as_i64().context("clock")?,
            s(&i["clock"], "timeZone")
        ))),
        "answer" => Ok(json!(agrees(&i["proof"], s(i, "answer")))),
        "payments" => {
            let rows = i["rows"].as_array().context("rows")?;
            let spans = fragments(rows);
            let mut value = payments(&i["plan"], &spans).unwrap_or(Value::Null);
            if value.is_object() {
                value["selected"] = json!(
                    value["indices"]
                        .as_array()
                        .unwrap()
                        .iter()
                        .map(|index| {
                            let f = spans[index.as_u64().unwrap() as usize];
                            json!({"index":f.v["index"],"text":f.text()})
                        })
                        .collect::<Vec<_>>()
                )
            }
            Ok(value)
        }
        _ => bail!("invalid expense operation"),
    }
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn year_to_date_respects_the_request_zone_at_new_year() {
        let query = "How much have we spent on book purchases this year?";
        let at = chrono::DateTime::parse_from_rfc3339("2025-12-31T16:00:00Z")
            .unwrap()
            .timestamp_millis();
        for (zone, last, first) in [
            ("UTC", 2025, 2025),
            ("Asia/Shanghai", 2025, 2026),
            ("America/Los_Angeles", 2025, 2025),
            ("Pacific/Kiritimati", 2026, 2026),
        ] {
            assert_eq!(plan(query, at - 1, zone).unwrap()["year"], last);
            assert_eq!(plan(query, at, zone).unwrap()["year"], first);
        }
        assert!(plan(query, at, "unknown/nonzone").is_none());
    }
    #[test]
    fn duplicate_receipts_conflicts_and_refunds_never_inflate_subtotals() {
        let plan = plan(
            "How much have we spent on book purchases this year?",
            1715230000000,
            "UTC",
        )
        .unwrap();
        for n in 1..20 {
            let t = format!("On April 2, 2024, we bought a book for $3.{n:02}.");
            let mut rows = vec![json!({"text":t,"timeZone":"UTC"}); n];
            let check = |r: &[Value]| payments(&plan, &fragments(r));
            let p = check(&rows).unwrap();
            assert_eq!(
                p["expenses"]["subtotal"],
                format!("$3.{n:02}").trim_end_matches('0')
            );
            assert!(agrees(&p["expenses"], s(&p, "summary")));
            rows.push(
                json!({"text":"On April 2, 2024, we bought a book for $6.","timeZone":"UTC"}),
            );
            assert!(check(&rows).is_none());
            rows.pop();
            rows.push(json!({"text":"We returned the book.","timeZone":"UTC"}));
            assert!(check(&rows).is_none());
        }
    }
}

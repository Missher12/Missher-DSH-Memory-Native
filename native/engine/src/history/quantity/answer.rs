use super::*;
use proof::{amounts, pieces};
fn comparative(t: &str) -> bool {
    rx!(r"(?i)\b(?:difference|more|less|lower|higher|exceeded|savings?|save[ds]?)\b|差额|相差|比.+[高低多]").is_match(t)
}
fn approximate(t: &str) -> bool {
    rx!(r"(?i)\b(?:approximately|roughly|around|about)\b|大约|约").is_match(t)
}
fn result_clause(t: &str) -> bool {
    comparative(t)||rx!(r"(?i)\b(?:totals?|combined|overall|altogether|sum)\b|总额|总价|一共|合计|总共|加起来|共计|=").is_match(t)
}
fn split(t: &str) -> impl Iterator<Item = &str> {
    pieces(t)
        .into_iter()
        .flat_map(move |(a, b)| rx!(r",? (?:while|and|against) (?:the |your )?|，").split(&t[a..b]))
}
fn subject(t: &str, q: &Value) -> bool {
    let n = s(q, "subject").to_lowercase();
    let first = q["index"] == 0;
    match s(&q["scope"], "role") {
        "fundraiser" => {
            if first {
                t.contains("raised")
            } else {
                rx!(r"(?:initial|original) (?:fundraising )?goal").is_match(t)
            }
        }
        "trip" => {
            if first {
                rx!(r"corrected|revised").is_match(t)
            } else {
                t.contains("initial quote")
            }
        }
        "property" => {
            if first {
                rx!(r"pre[- ]?approval|获批借款上限|贷款预批").is_match(t)
            } else {
                rx!(r"final sale price|实际成交价").is_match(t)
            }
        }
        "meal" => {
            t.contains(&n) && t.contains(s(q, "measure").split_whitespace().next().unwrap_or(""))
        }
        "count" => {
            (t.contains(&n)
                || t.contains(n.trim_start_matches("recent "))
                || rank::channel_name(&n).is_some_and(|ch| {
                    t.contains(&format!("most popular videos on {}", ch.to_lowercase()))
                }))
                && t.contains(&s(q, "measure").to_lowercase())
        }
        _ => t.contains(&n),
    }
}
fn single_unit(v: &proof::Amount, unit: &str, measure: &Value) -> bool {
    if measure.is_string() {
        v.unit.is_empty()
    } else {
        v.unit == unit
    }
}
pub(crate) fn agrees(p: &Value, answer: &str) -> bool {
    let q = &p["quantity"];
    if q["scope"]["role"] == "discount" {
        return discount::amount(p, answer);
    }
    let a = &answer.to_lowercase();
    let mut proof = p["quantityProof"].clone();
    if proof.is_null()
        && let Some(h) = list(&p["injected"]).first()
        && let Some((_, _, v)) = proof::witnesses(p, s(h, "text")).first()
    {
        proof = v.clone()
    }
    let mut found = false;
    for t in pieces(a)
        .into_iter()
        .map(|(i, j)| &a[i..j])
        .filter(|t| !(t.contains("total number") && t.contains(" and ")))
        .flat_map(split)
    {
        if !subject(t, q) || comparative(t) || t.contains('=') {
            continue;
        }
        for v in amounts(t) {
            if display(v.amount) != proof["amount"]
                || !single_unit(&v, s(&proof, "unit"), &q["measure"])
                || approximate(t) != (proof["approximate"] == true)
            {
                return false;
            }
            found = true
        }
    }
    found
}
fn bare(t: &str) -> bool {
    let a = amounts(t);
    a.len() == 1
        && t[..a[0].start].trim().is_empty()
        && t[a[0].end..].trim_matches(['.', '。', ' ', '!']).is_empty()
}
pub(super) fn unsupported(check: &Value, answer: &str) -> bool {
    let a = &answer.to_lowercase();
    let subjects = list(&check["subjects"]);
    pieces(a).into_iter().any(|(i, j)| {
        let t = &a[i..j];
        if amounts(t).is_empty() {
            return false;
        }
        if t.contains("most popular videos on ")
            && subjects
                .iter()
                .filter_map(|x| rank::channel_name(x.as_str()?))
                .filter(|v| t.contains(&v.to_lowercase()))
                .count()
                == 1
        {
            return false;
        }
        if !comparative(t)
            && subjects.len() > 1
            && subjects
                .iter()
                .filter(|x| t.contains(&x.as_str().unwrap_or("").to_lowercase()))
                .count()
                == 1
        {
            return false;
        }
        result_clause(t) || bare(t) || check["spender"] == true && t.contains("spent")
    })
}
fn equation(check: &Value, t: &str) -> bool {
    let (left, _) = t.split_once(['=', '≈']).unwrap();
    let mut vals = amounts(left);
    let op = s(&check["equation"], "operator");
    if op.is_empty() {
        return false;
    }
    if vals
        .iter()
        .any(|x| !x.unit.is_empty() && x.unit != check["unit"])
    {
        return false;
    }
    for w in vals.windows(2) {
        if left[w[0].end..w[1].start].trim().replace('−', "-") != op {
            return false;
        }
    }
    let mut expected = list(&check["equation"]["operands"])
        .iter()
        .filter_map(|x| number(x.as_str()?))
        .collect::<Vec<_>>();
    let mut got = vals.drain(..).map(|x| x.amount).collect::<Vec<_>>();
    if op == "+" {
        expected.sort_unstable();
        got.sort_unstable()
    }
    !expected.is_empty() && got == expected
}
pub(super) fn covered(check: &Value, answer: &str) -> bool {
    if !check["result"].is_string() {
        return false;
    }
    let a = &answer.to_lowercase();
    let role = s(check, "scopeRole");
    if role == "discount" {
        return discount::covered(check, answer);
    }
    let subjects = list(&check["subjects"])
        .iter()
        .filter_map(Value::as_str)
        .map(str::to_lowercase)
        .collect::<Vec<_>>();
    let mut found = false;
    for (i, j) in pieces(a) {
        let t = a[i..j]
            .rsplit_once("，合计")
            .map_or(&a[i..j], |(before, _)| &a[i + before.len() + "，".len()..j]);
        if !bare(t) && !result_clause(t) && !(check["spender"] == true && t.contains("spent")) {
            continue;
        }
        let values = amounts(t);
        if values.is_empty() {
            continue;
        }
        if check["estimated"] == true && !approximate(t) {
            return false;
        }
        if role == "fundraiser"
            && (t.contains("less")
                || t.contains("event") && !t.contains(&s(check, "entity").to_lowercase())
                || !bare(t) && !comparative(t))
        {
            return false;
        }
        if role == "fare" && subjects.len() == 2 {
            let pos = [t.find(&subjects[0]), t.find(&subjects[1])];
            if let [Some(x), Some(y)] = pos
                && (x > y) != (check["estimated"] == true)
            {
                return false;
            }
        }
        if role == "item-price" && t.contains(" on ") && subjects.iter().any(|n| !t.contains(n)) {
            return false;
        }
        if t.contains(['=', '≈']) && check["equation"].is_object() {
            if !equation(check, t) {
                return false;
            }
        } else if values.len() > 1 && !(t.contains('=') && !check["equation"].is_object()) {
            return false;
        }
        let v = values.last().unwrap();
        if display(v.amount) != check["result"]
            || !single_unit(v, s(check, "unit"), &check["measure"])
        {
            return false;
        }
        if let Some(m) = check["measure"].as_str() {
            let suffix = t[v.end..].trim_matches(['.', ' ', '。']);
            if !suffix.is_empty()
                && !suffix.starts_with(&m.to_lowercase())
                && !suffix.starts_with("in total")
            {
                return false;
            }
        }
        found = true
    }
    found
}
pub(crate) fn assess(report: &mut Value, answer: &str) {
    let check = &report["quantityCheck"];
    if !check.is_object() {
        return;
    }
    let mut status = if check["result"].is_null() {
        if unsupported(check, answer) {
            "unverified"
        } else {
            "no-evidence"
        }
    } else if covered(check, answer) {
        "covered"
    } else {
        "unverified"
    };
    if status == "covered" {
        let a = &answer.to_lowercase();
        for p in list(&report["questions"]) {
            let explicit = split(a).any(|t| {
                subject(t, &p["quantity"])
                    && !comparative(t)
                    && !result_clause(t)
                    && !amounts(t).is_empty()
            });
            if explicit && p["answerCoverage"] != "covered" {
                status = "unverified";
                break;
            }
        }
    }
    report["quantityCheck"]["answerCoverage"] = json!(status);
}

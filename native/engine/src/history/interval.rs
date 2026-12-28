//! Resolve intervals using civil dates. Each end needs its own authorized
//! observation. A duration, a file's timestamp, or a return is not a date.
use super::*;
use chrono::{Datelike, Days, Months, NaiveDate as Day};
use std::collections::BTreeMap;
pub(crate) mod anchored;
pub(super) mod documents;
pub(crate) mod order;
fn epoch() -> Day {
    Day::from_ymd_opt(1970, 1, 1).unwrap()
}
fn label(day: i64) -> Option<String> {
    Some(
        epoch()
            .checked_add_signed(chrono::TimeDelta::try_days(day)?)?
            .to_string(),
    )
}
fn serial(day: Day) -> i64 {
    (day - epoch()).num_days()
}
fn plan(q: &str) -> Option<Value> {
    let raw = q.trim().trim_end_matches(['?', '？', '.']);
    let (left,right,unit,ordered)=if let Some(c)=rx!(r"(?i)^how many (weeks|days) (?:had )?(?:passed|elapsed|gone by) since (I .+?) when (I .+)$").captures(raw){
 (format!("the day {}",&c[2]),format!("the day {}",&c[3]),c[1].to_lowercase(),true)
 }else if let Some(c)=rx!(r"(?i)^when (I .+?), how many (weeks|days) (?:had )?(?:passed|elapsed|gone by) since (I .+)$").captures(raw){
 (format!("the day {}",&c[3]),format!("the day {}",&c[1]),c[2].to_lowercase(),true)
 }else if let Some(c)=rx!(r"(?i)^how many (weeks|days) (?:(?:had )?(?:passed|elapsed|gone by) )?between (.+?) and ((?:the |my ).+)$").captures(raw){
 (c[2].to_owned(),c[3].to_owned(),c[1].to_lowercase(),false)
 }else{return None};
    Some(
        json!({"events":[left,right],"ordered":ordered,"unit":unit,"requiresBothDates":true,"personalSince":ordered}),
    )
}
fn prove(plan: &Value, groups: &Value) -> Option<Value> {
    let events = plan["events"].as_array()?;
    if groups.as_array()?.len() != 2 || events.len() != 2 {
        return None;
    }
    let choices = |i: usize| -> Option<Vec<i64>> {
        let mut set: Option<Vec<i64>> = None;
        for proof in groups[i].as_array()? {
            let mut possible = if let Some(ds) = proof["days"].as_array() {
                ds.iter().map(Value::as_i64).collect::<Option<Vec<_>>>()?
            } else {
                vec![proof["day"].as_i64()?]
            };
            possible.sort_unstable();
            possible.dedup();
            if let Some(old) = set.as_mut() {
                old.retain(|x| possible.binary_search(x).is_ok())
            } else {
                set = Some(possible)
            }
        }
        set
    };
    let (first, last) = (choices(0)?, choices(1)?);
    let mut pair = None;
    for a in first {
        for &b in &last {
            if plan["ordered"] == true && b < a {
                continue;
            }
            if pair.replace((a, b)).is_some() {
                return None;
            }
        }
    }
    let (a, b) = pair?;
    let j = usize::from(a > b);
    Some(
        json!({"days":a.abs_diff(b),"unit":plan["unit"],"events":[events[j],events[1-j]],"dates":[label(a.min(b))?,label(a.max(b))?],"personalSince":plan["personalSince"]}),
    )
}
fn amount(n: i64, unit: &str) -> String {
    format!("{n} {unit}{}", if n == 1 { "" } else { "s" })
}
fn weeks(n: i64) -> String {
    let mut out = amount(n / 7, "week");
    if n % 7 != 0 {
        out.push_str(&format!(" and {}", amount(n % 7, "day")))
    }
    out
}
fn format_interval(v: &Value) -> String {
    let d = v["days"].as_i64().unwrap_or_default();
    if v["unit"] == "weeks" {
        format!(
            "[Verified date interval] {} ({})\n",
            weeks(d),
            amount(d, "day")
        )
    } else {
        format!(
            "[日期差核对] {} − {} = {d} 天\n",
            v["dates"][1].as_str().unwrap_or_default(),
            v["dates"][0].as_str().unwrap_or_default()
        )
    }
}
fn date_pattern() -> &'static Regex {
    rx!(
        r"(?i)\b(?:\d{4}-\d{2}-\d{2}|(?:January|February|March|April|May|June|July|August|September|October|November|December) \d{1,2}, \d{4})\b"
    )
}
fn date_literal(t: &str) -> Option<Day> {
    t.parse()
        .ok()
        .or_else(|| Day::parse_from_str(t, "%B %e, %Y").ok())
}
pub(super) fn date(text: &str, clock: &Value) -> Option<Day> {
    let mut dates = date_pattern().find_iter(text);
    if let Some(d) = dates.next() {
        if dates.next().is_some() {
            return None;
        }
        return date_literal(d.as_str());
    }
    let base = calendar::source_day(clock)?;
    if rx!(r"(?i)\b(?:today|yesterday)\b|今天|昨天|前天")
        .find_iter(text)
        .count()
        > 1
    {
        return None;
    }
    if rx!(r"(?i)\byesterday\b|昨天").is_match(text) {
        return base.pred_opt();
    }
    if rx!(r"(?i)\btoday\b|今天").is_match(text) {
        return Some(base);
    }
    if text.contains("前天") {
        return base.checked_sub_days(Days::new(2));
    }
    for n in number::lexer().find_iter(text) {
        let Some(c) = rx!(r"(?i)^\s*(?:个)?(days?|weeks?|months?|天|周|月)\s*(?:ago|前)")
            .captures(&text[n.end()..])
        else {
            continue;
        };
        let count = number::parse(n.as_str())?;
        if count.fract() != 0. || count > 1_000_000. {
            return None;
        }
        return match &*c[1].to_lowercase() {
            "月" | "month" | "months" => base.checked_sub_months(Months::new(count as u32)),
            "周" | "week" | "weeks" => base.checked_sub_days(Days::new(7 * count as u64)),
            _ => base.checked_sub_days(Days::new(count as u64)),
        };
    }
    None
}
fn uncertain(text: &str) -> bool {
    unsure(text)||rx!(r"(?i)\b(?:may|might|maybe|if|planned|planning|probably|nearly|around|about|approximately|recently|never|not|didn't|allegedly|suggested|intend|hope)\b|大约|差不多|计划|并未|没有").is_match(text)
}
fn event_date(text: &str, event: &str, clock: &Value) -> Option<Day> {
    if uncertain(text) {
        return None;
    }
    let t = text.to_lowercase();
    let e = event.to_lowercase();
    if let Some(name) = e.strip_prefix("the day i ") {
        let t = rx!(r"\bi(?: just| finally)? ").replace_all(&t, "i ");
        let name = rx!(r"^repotted\b").replace(name, "repot");
        let t = rx!(r"\brepotted\b").replace_all(&t, "repot");
        let (_, rest) = t.split_once(&format!("i {name}"))?;
        // The clock must refer to this action, not the following clause.
        if !rx!(r"^(?:\s+(?:from (?:the |my )?[\pL -]+?|every (?:morning|evening)))?\s+(?:today|yesterday|\d+ (?:days|weeks) ago)\b").is_match(rest){return None}
    } else if !t.contains(&e) {
        return None;
    }
    date(&t, clock)
}
fn evidence(row: &Value, event: &str) -> Option<Value> {
    if event.is_empty() {
        return None;
    }
    let content = s(row, "content");
    let mut agreed = None;
    for r in row["sourceRefs"].as_array()? {
        if r["sourceKind"] != "user"
            || r["role"] != "user"
            || s(r, "excerpt").is_empty()
            || !content.contains(s(r, "excerpt"))
        {
            continue;
        }
        if let Some(d) = event_date(s(r, "excerpt"), event, r).map(serial) {
            if agreed.replace(d).is_some_and(|v| v != d) {
                return None;
            }
        }
    }
    let d = agreed?;
    Some(json!({"day":d,"days":[d]}))
}
fn direction_ok(answer: &str, v: &Value) -> bool {
    let mut positions = [None, None];
    for (i, p) in positions.iter_mut().enumerate() {
        let event = v["events"][i].as_str().unwrap_or_default().to_lowercase();
        let key = event
            .split_whitespace()
            .rev()
            .take(2)
            .collect::<Vec<_>>()
            .into_iter()
            .rev()
            .collect::<Vec<_>>()
            .join(" ");
        if !key.is_empty() {
            *p = answer.find(&key)
        }
    }
    for (i, m) in date_pattern().find_iter(answer).enumerate() {
        let Some(day) = date_literal(m.as_str()) else {
            return false;
        };
        let index = (0..2)
            .filter(|&j| positions[j].is_some_and(|p| p < m.start()))
            .max_by_key(|&j| positions[j])
            .unwrap_or(i);
        if v["dates"].get(index) != Some(&json!(day.to_string())) {
            return false;
        }
    }
    if let [Some(a), Some(b)] = positions {
        let middle = &answer[a.min(b)..a.max(b)];
        let reversed = rx!(r"\bafter\b").is_match(middle);
        if (b < a) != reversed && (reversed || rx!(r"\b(?:before|to|when)\b").is_match(middle)) {
            return false;
        }
    }
    true
}
pub(crate) fn matches(answer: &str, v: &Value) -> bool {
    let Some(expected) = v["days"].as_i64() else {
        return false;
    };
    let answer = answer.to_lowercase();
    if uncertain(&answer)||rx!(r"\b(?:at least|at most|few|between|several|or so|more than|less than)\b|\b(?:\d+|zero|one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve) (?:or|to) (?:\d+|[a-z]+) (?:weeks?|days?)\b").is_match(&answer)||!direction_ok(&answer,v){return false}
    let mut values: Vec<f64> = vec![];
    let mut week = None;
    let answer = rx!(r"\bdays? in a week\b").replace_all(&answer, "days per week");
    let answer = rx!(r"\b(?:a|an) (week|day|month)\b").replace_all(&answer, "1 $1");
    for n in number::lexer().find_iter(&answer) {
        let Some(c) =
            rx!(r"^\s*(?:个)?(weeks?\b|days?\b|months?\b|周|天|月)").captures(&answer[n.end()..])
        else {
            continue;
        };
        let Some(q) = number::parse(n.as_str()) else {
            return false;
        };
        let end = n.end() + c[0].len();
        match &c[1] {
            "weeks" | "week" | "周" => {
                week = Some(end);
                values.push(q * 7.)
            }
            "day" | "days" | "天" => {
                if rx!(r"^ (?:per|in) (?:a |1 )?week").is_match(&answer[end..]) {
                    if q != 7. {
                        return false;
                    }
                    continue;
                }
                if week.take().is_some_and(|at| {
                    rx!(r"^(?:\s*(?:and|,|又)?\s*)$").is_match(&answer[at..n.start()])
                }) {
                    *values.last_mut().unwrap() += q
                } else {
                    values.push(q)
                }
            }
            _ => {
                if v["months"] != q as i64 || q.fract() != 0. {
                    return false;
                }
                values.push(expected as f64)
            }
        }
    }
    !values.is_empty() && values.iter().all(|&n| n == expected as f64)
}
pub(crate) fn inspect(op: &str, i: &Value) -> Option<Value> {
    let a = &i["args"];
    let text = |n: usize| a[n].as_str().unwrap_or_default();
    Some(match op {
        "calendarComparison" => plan(text(0)).unwrap_or_default(),
        "calendarEventEvidence" => evidence(&a[0], text(1)).unwrap_or_default(),
        "calendarIntervalFromProofs" => prove(&a[0], &a[1]).unwrap_or_default(),
        "formatCalendarInterval" => json!(format_interval(&a[0])),
        "matchesCalendarAnswer" => json!(matches(text(0), &a[1])),
        _ => return None,
    })
}
fn ago(q: &str, at: i64, zone: &str, spans: &[Fragment]) -> Option<Vec<Value>> {
    let (unit, verb, object) = if let Some(c) =
        rx!(r"(?i)^how many (days|weeks|months) ago did I (\w+) (.+?)\??$").captures(q)
    {
        (c[1].to_lowercase(), c[2].to_lowercase(), c[3].to_owned())
    } else if let Some(c) = rx!(r"^我(参加|完成|提交|购买|参观)(.+?)是几天前[?？]?$").captures(q)
    {
        ("天".into(), c[1].to_owned(), c[2].to_owned())
    } else {
        return None;
    };
    let past = match verb.as_str() {
        "buy" => "bought".to_owned(),
        "go" => "went".into(),
        "eat" => "ate".into(),
        "submit" => "submitted".into(),
        "run" => "ran".into(),
        "write" => "wrote".into(),
        "give" => "gave".into(),
        "see" => "saw".into(),
        "take" => "took".into(),
        _ if unit == "天" => verb.clone(),
        _ if verb.ends_with('e') => format!("{verb}d"),
        _ => format!("{verb}ed"),
    };
    let action = format!("{past} {object}");
    let goal = format!("i {}", action.to_lowercase());
    let mut p = slot(q, vec![]);
    p["detail"] = json!("event-age");
    p["eventAge"] = json!({"days":null,"unit":unit});
    let Some(base) = calendar::civil(at, zone) else {
        return Some(vec![p]);
    };
    let mut valid = BTreeMap::new();
    let mut bound = None;
    for f in spans {
        if s(f.v, "timeZone") != zone || uncertain(f.text()) {
            continue;
        }
        let lower = f.text().to_lowercase();
        let t = lower.as_str();
        let mut hit = f.hit();
        let return_from = format!("i got back from {}", object.to_lowercase());
        if past == "attended" && t.starts_with(&return_from) {
            if !t.contains(" that ran ") {
                bound = Some(hit);
                continue;
            }
        } else if let Some(rel) = t.find(&format!("today when we {}", action.to_lowercase())) {
            let end = rel + "today when we ".len() + action.len();
            if f.text().get(rel..end).is_none() {
                continue;
            }
            hit = source::hit(f.v, f.start + rel, f.start + end)
        } else if unit == "天" {
            if !t.starts_with('我') || !t.contains(&format!("{past}了{object}")) {
                continue;
            }
        } else if t.starts_with(&format!("i just {} ", action.to_lowercase()))
            || t.starts_with(&goal)
        {
            let end = if t.starts_with("i just ") {
                goal.len() + 5
            } else {
                goal.len()
            };
            let Some(tail) = t.get(end..) else { continue };
            if let Some(rel) = rx!(r"^\s+(?:today|yesterday)\b").find(tail) {
                if f.text().get(..end + rel.end()).is_none() {
                    continue;
                }
                if !tail[rel.end()..]
                    .trim_matches(['.', '!', ' ', '。'])
                    .is_empty()
                {
                    hit = source::hit(f.v, f.start, f.start + end + rel.end());
                }
            } else if !rx!(r"^(?:\s+(?:on |\w+ (?:weeks?|days?|months?) ago)|[.,]|$)")
                .is_match(tail)
            {
                continue;
            }
        } else {
            continue;
        }
        let Some(day) = date(t, f.v) else { continue };
        if day <= base {
            valid.insert(day, hit);
        }
    }
    if valid.len() == 1 {
        let (day, hit) = valid.pop_first().unwrap();
        let n = (base - day).num_days();
        let months =
            ((base.year() - day.year()) * 12 + base.month() as i32 - day.month() as i32) as u32;
        let exact = day.checked_add_months(Months::new(months)) == Some(base);
        if unit == "months" && !exact {
            return Some(vec![p]);
        }
        let note = match unit.as_str() {
            "weeks" => format!("{action} {} ago ({})", amount(n, "day"), weeks(n)),
            "months" => format!("{action} {} ago", amount(months.into(), "month")),
            "天" => format!("{past}{object}，{n} 天前"),
            _ => format!("{action} {} ago", amount(n, "day")),
        };
        p = slot(q, vec![hit]);
        p["eventAge"] = json!({"days":n,"unit":unit,"action":verb,"date":day.to_string(),"months":exact.then_some(months)});
        p["evidenceNote"] = json!(format!("{note} ({day})\n"));
    } else if valid.is_empty()
        && let Some(hit) = bound
    {
        p = slot(q, vec![hit]);
        p["eventAge"] = json!({"days":null,"boundedByReturn":true});
        p["evidenceNote"] = json!(format!(
            "returning from {object}; attendance date is unknown\n"
        ))
    }
    p["detail"] = json!("event-age");
    Some(vec![p])
}
pub(super) fn resolve(q: &str, at: i64, zone: &str, spans: &[Fragment]) -> Option<Vec<Value>> {
    if let Some(result) = documents::visits(q, spans) {
        return Some(result);
    }
    if let Some(result) = documents::before(q, spans).or_else(|| documents::delivery(q, spans)) {
        return Some(result);
    }
    if let Some(result) = anchored::resolve(q, zone, spans) {
        return Some(result);
    }
    if let Some(result) = order::resolve(q, spans) {
        return Some(result);
    }
    if let Some(result) = ago(q, at, zone, spans) {
        return Some(result);
    }
    let plan = plan(q)?;
    let mut pairs = vec![];
    let mut groups = vec![];
    for event in plan["events"].as_array()? {
        let mut proofs = BTreeMap::new();
        for f in spans {
            if let Some(day) = event_date(f.text(), event.as_str()?, f.v) {
                proofs.entry(serial(day)).or_insert_with(|| f.hit());
            }
        }
        groups.push(proofs.keys().map(|d| json!({"day":d})).collect::<Vec<_>>());
        pairs.push(slot(event.as_str()?, proofs.into_values().collect()));
    }
    let value = prove(&plan, &json!(groups));
    let complete = groups.iter().all(|group| !group.is_empty());
    for p in &mut pairs {
        p["calendar"] = json!(value);
        p["detail"] = json!("calendar-interval");
        if !complete {
            p["injected"] = json!([]);
            p["found"] = json!(0)
        }
    }
    if let Some(v) = value {
        pairs[0]["evidenceNote"] = json!(format_interval(&v))
    }
    Some(pairs)
}

//! Civil dates use the source's clock when resolving observations, and the
//! client's clock for the question. Do not infer an event from a file mtime.
use super::*;
use chrono::{Datelike, Days, Months, NaiveDate as Day};
use std::collections::BTreeMap;
mod events;
pub fn delivered_count(count: &Value, n: usize) -> usize {
    match count["weights"].as_array() {
        Some(weights) => weights
            .iter()
            .take(n)
            .map(|w| w.as_u64().unwrap_or(0) as usize)
            .sum(),
        None => n,
    }
}
pub(super) fn civil(at: i64, zone: &str) -> Option<Day> {
    let tz = jiff::tz::TimeZone::get(zone).ok()?;
    let date = jiff::Timestamp::from_millisecond(at)
        .ok()?
        .to_zoned(tz)
        .date();
    Day::from_ymd_opt(date.year() as i32, date.month() as u32, date.day() as u32)
}
pub(super) fn source_day(v: &Value) -> Option<Day> {
    civil(
        v["eventTime"].as_i64().or(v["at"].as_i64())?,
        s(v, "timeZone"),
    )
}
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
struct Window(Day, Day);
impl Window {
    // 2.x uses civil days since 1970 and an exclusive upper bound.
    fn bounds(self) -> Value {
        json!({"from":self.0.to_epoch_days(),"to":self.1.to_epoch_days()+1})
    }
    fn day(day: Day) -> Self {
        Self(day, day)
    }
    fn contains(&self, other: Window) -> bool {
        self.0 <= other.0 && other.1 <= self.1
    }
}
use std::str::FromStr;
fn month() -> &'static Regex {
    rx!(
        r"(?i)\b(January|February|March|April|May|June|July|August|September|October|November|December)(?:\s+(\d{1,2})(?:st|nd|rd|th)?\b)?(?:,?\s+(\d{4})\b)?"
    )
}
fn month_window(t: &str, base: Day) -> Option<Window> {
    let m = month().captures(t)?;
    let month = chrono::Month::from_str(&m[1]).ok()?.number_from_month();
    let year = m
        .get(3)
        .and_then(|v| v.as_str().parse().ok())
        .unwrap_or(base.year() - i32::from(month > base.month()));
    if let Some(day) = m.get(2) {
        return Some(Window::day(Day::from_ymd_opt(
            year,
            month,
            day.as_str().parse().ok()?,
        )?));
    }
    let start = Day::from_ymd_opt(year, month, 1)?;
    Some(Window(
        start,
        start.checked_add_months(Months::new(1))?.pred_opt()?,
    ))
}
fn weekends(t: &str) -> Option<u64> {
    if t.contains("last weekend") || t.contains("上周末") && !t.contains("上上周末") {
        Some(1)
    } else if t.contains("two weekends ago") || t.contains("上上周末") {
        Some(2)
    } else {
        None
    }
}
fn weekend(q: &str, today: Day, spans: &[Fragment]) -> Option<Vec<Value>> {
    let prompt = q.to_lowercase();
    let n = weekends(&prompt)?;
    let period = window(q, today)?;
    let (topic, action) = if let Some(c) =
        rx!(r"^(?:which|what) (.+?) did i (?:finally )?(\w+) (?:last weekend|two weekends ago)")
            .captures(&prompt)
    {
        let verb = match &c[2] {
            "beat" => "beat".to_owned(),
            "win" => "won".to_owned(),
            v => format!("{}ed", v.trim_end_matches('e')),
        };
        (
            c[1].to_owned(),
            Regex::new(&format!(
                r"(?i)^I (?:finally |just )?{} (?:the |my )?(.+? {})\b",
                regex::escape(&verb),
                regex::escape(&c[1])
            ))
            .ok()?,
        )
    } else {
        let c = rx!(r"^我上上?周末(.+?)了(?:什么|哪个|哪款)(.+?)[?？]?$").captures(q)?;
        (
            c[2].to_owned(),
            Regex::new(&format!(
                r"^我上上?周末{}了(.+?{})",
                regex::escape(&c[1]),
                regex::escape(&c[2])
            ))
            .ok()?,
        )
    };
    let mut hits = vec![];
    let mut names = vec![];
    for f in spans {
        let t = f.text();
        let Some(c) = action.captures(t) else {
            continue;
        };
        if unsure(t) || rx!(r"(?i)\b(?:but|she|he|they|never)\b|但是|不过").is_match(t) {
            continue;
        }
        if let Some(day) = source_day(f.v)
            && let Some(w) = window(t, day)
            && period.contains(w)
            && w.1 <= day
        {
            names.push(c[1].to_lowercase());
            hits.push(f.hit())
        }
    }
    let mut p = slot(q, hits);
    p["eventWindow"] = json!({"bounds":period.bounds(),"referenceDay":today.to_epoch_days()});
    p["weekend"] = json!({"offset":n,"start":period.0.to_string(),"end":period.1.to_string(),"names":names,"topic":topic});
    p["evidenceNote"] = json!(format!(
        "Use the dated evidence for the period in the question.\nDate-resolved statement during {} through {} · ",
        period.0, period.1
    ));
    p["briefNote"] = json!(format!("{}–{} · ", period.0, period.1));
    Some(vec![p])
}
pub(super) fn weekend_answer(c: &Value, answer: &str) -> bool {
    let a = answer.to_lowercase();
    if unsure(&a)
        || !c["names"].as_array().is_some_and(|names| {
            !names.is_empty() && names.iter().all(|n| a.contains(n.as_str().unwrap_or("")))
        })
    {
        return false;
    }
    if let Some(n) = weekends(&a)
        && c["offset"] != n
    {
        return false;
    }
    let Ok(start) = s(c, "start").parse::<Day>() else {
        return false;
    };
    let Ok(end) = s(c, "end").parse::<Day>() else {
        return false;
    };
    if month().is_match(&a) {
        let short = format!("{} {}–{}", start.format("%B"), start.day(), end.day()).to_lowercase();
        return a.ends_with(&format!("{short}, {}.", start.year()))
            || a.ends_with(&format!("{short}."))
            || a.ends_with(&format!("{short}, {}", start.year()))
            || a.ends_with(&short);
    }
    for m in rx!(r"\d{4}-\d\d-\d\d").find_iter(&a) {
        if m.as_str() != s(c, "start") && m.as_str() != s(c, "end") {
            return false;
        }
    }
    true
}
pub(super) fn count_agrees(c: &Value, answer: &str) -> bool {
    let t = answer.to_lowercase();
    if c["complete"] != true || unsure(&t) {
        return false;
    }
    if rx!(r"\b(?:past|last) [0-9]+ days").is_match(&t) && c["topic"] == "dinner parties" {
        return false;
    }
    if let Ok(start) = s(c, "start").parse::<Day>() {
        if month().is_match(&t) && (!t.contains(s(c, "month")) || s(c, "month").is_empty()) {
            return false;
        }
        if t.contains("this year") && c["yearToDate"] != true {
            return false;
        }
        if rx!(r"\b(?:past|last) [0-9]+ days").is_match(&t) {
            return false;
        }
        for m in rx!(r"\b\d{4}\b").find_iter(&t) {
            if m.as_str() != start.year().to_string() {
                return false;
            }
        }
    }
    let t = rx!(r"\b\d{4}\b").replace_all(&t, "");
    let mut values = number::lexer()
        .find_iter(&t)
        .filter_map(|m| number::parse(m.as_str()))
        .peekable();
    let topic = s(c, "topic").split_whitespace().last().unwrap_or("");
    values.peek().is_some()
        && values.all(|n| Some(n) == c["confirmed"].as_f64())
        && (t.contains(topic)
            || c["topic"] == "births" && t.contains("babies")
            || number::parse(t.trim().trim_end_matches('.')).is_some())
}
fn window(text: &str, base: Day) -> Option<Window> {
    let t = text.to_lowercase();
    if rx!(r"\b(?:before|after|by|around|about|maybe)\s+(?:last|yesterday|today)|之前|以前|大约")
        .is_match(&t)
    {
        return None;
    }
    if let Some(c) = rx!(r"(\d{4})[-年](\d{1,2})[-月](\d{1,2})日?").captures(&t) {
        return Day::from_ymd_opt(c[1].parse().ok()?, c[2].parse().ok()?, c[3].parse().ok()?)
            .map(Window::day);
    }
    if let Some(n) = weekends(&t) {
        let sun = base.checked_sub_days(Days::new(
            base.weekday().num_days_from_monday() as u64 + 1 + 7 * (n - 1),
        ))?;
        return Some(Window(sun.pred_opt()?, sun));
    }
    if t.contains("this year") || t.contains("今年") {
        return Some(Window(base.with_ordinal(1)?, base));
    }
    if let Some(w) = month_window(&t, base) {
        return Some(w);
    }
    if let Some(c) = rx!(r"\bpast (\d+) days\b").captures(&t) {
        return Some(Window(
            base.checked_sub_days(Days::new(c[1].parse().ok()?))?,
            base,
        ));
    }
    if t.contains("last month") || t.contains("上个月") || t.contains("上月") {
        let next = base.with_day(1)?;
        return Some(Window(
            next.checked_sub_months(Months::new(1))?,
            next.pred_opt()?,
        ));
    }
    if t.contains("past month") || t.contains("过去一个月") || t.contains("最近一个月") {
        return Some(Window(base.checked_sub_months(Months::new(1))?, base));
    }
    if t.contains("this month") || t.contains("本月") || t.contains("这个月") {
        return Some(Window(base.with_day(1)?, base));
    }
    if t.contains("yesterday") || t.contains("昨天") {
        return Some(Window::day(base.pred_opt()?));
    }
    if rx!(r"\b(?:today|this morning|this afternoon|tonight)\b|今天|今日|今早").is_match(&t) {
        return Some(Window::day(base));
    }
    if let Some(c) = rx!(r"\b(a|one|two|three|four|\d+) (days?|weeks?) ago\b").captures(&t) {
        let n = match &c[1] {
            "a" | "one" => 1,
            "two" => 2,
            "three" => 3,
            "four" => 4,
            x => x.parse::<u64>().ok()?,
        };
        let delta = n.checked_mul(if c[2].starts_with("week") { 7 } else { 1 })?;
        return Some(Window::day(base.checked_sub_days(Days::new(delta))?));
    }
    None
}
fn personal_event(q: &str, today: Day, spans: &[Fragment]) -> Option<Vec<Value>> {
    let period = window(q, today)?;
    let mut hits = vec![];
    let prompt = q.to_lowercase();
    if let Some(c) =
        rx!(r"^(?:which|what) (.+?) did i ([a-z]+) (?:last |a |one |two |yesterday|today)")
            .captures(&prompt)
    {
        let verb = c[2].trim_end_matches('e');
        let action = Regex::new(&format!(
            r"(?i)^i (?:recently |just )?{}ed\b",
            regex::escape(verb)
        ))
        .ok()?;
        for frame in spans {
            let t = frame.text().split([',', ';']).next()?.trim();
            if !action.is_match(t) || unsure(t) || !t.to_lowercase().contains(&c[1]) {
                continue;
            }
            if let Some(day) = source_day(frame.v)
                && window(t, day).is_some_and(|w| period.contains(w) && w.0 <= day)
            {
                hits.push(frame.hit())
            }
        }
    } else if let Some(c) = rx!(r"^我(?:上个月|上月|昨天|今天)(.+?)了什么(.+?)[？?]?$").captures(q)
    {
        for frame in spans {
            let t = frame.text();
            if t.starts_with('我')
                && t.contains(&c[1])
                && t.contains(&c[2])
                && !unsure(t)
                && let Some(day) = source_day(frame.v)
                && window(t, day).is_some_and(|w| period.contains(w) && w.0 <= day)
            {
                hits.push(frame.hit())
            }
        }
    } else {
        return None;
    }
    Some(vec![slot(q, hits)])
}
fn attendance(q: &str, today: Day, spans: &[Fragment]) -> Option<Vec<Value>> {
    let period = window(q, today)?;
    let english =
        rx!(r"(?i)^how many (.+?) (?:have i attended|did i attend) (?:in |during )?").captures(q);
    let medical=rx!(r"(?i)^how many (?:doctor(?:’s|'s)?|medical) appointments (?:have I had|did I go to|did I attend)").is_match(q);
    let (topic, zh) = if medical {
        ("appointment".to_owned(), false)
    } else if let Some(c) = english {
        (c[1].trim_end_matches('s').to_lowercase(), false)
    } else {
        let c = rx!(r"我参加了几次(.+?)[？?]?$").captures(q)?;
        (c[1].to_owned(), true)
    };
    let mut events = BTreeMap::new();
    let mut ambiguous = false;
    let mut seen = std::collections::HashSet::new();
    for span in spans {
        let v = span.v;
        let t = span.text().to_lowercase();
        if medical {
            if !rx!(r"^(?:by the way, )?i (?:finally |recently )?(?:went to see my |had (?:an? |my )(?:follow-up )?appointment with )").is_match(&t)
               || rx!(r"\b(?:cancell?ed|rescheduled|postponed|skipped|missed|would|hypothetical)\b").is_match(&t){continue}
            let Some(day) =
                source_day(v).and_then(|d| window(&t, d).filter(|w| w.0 == w.1 && w.0 <= d))
            else {
                ambiguous = true;
                continue;
            };
            if !period.contains(day) {
                continue;
            }
            let doctor = rx!(r"\bdr\.?\s+[\p{L}'-]+")
                .find(&t)
                .map_or("", |m| m.as_str());
            if doctor.is_empty() {
                ambiguous = true;
                continue;
            }
            events.insert((day.0, doctor.to_owned()), (0i64, Some(*span)));
            continue;
        }
        let Some(start) = t.find(&topic) else {
            continue;
        };
        let prefix = &t[..start];
        let negated = rx!(r"(?:i (?:did not|didn't|didn’t) attend|我没有参加)").is_match(prefix);
        let owner=rx!(r"^(?:actually, )?i (?:attended|joined|took part in|(?:did not|didn't|didn’t) attend) (?:the )?|^我(?:昨天|今天|于[0-9-]+)?(?:参加了|没有参加)").find(prefix);
        if owner.is_none() || (!negated && (unsure(&t) || prefix.contains(" no "))) {
            continue;
        }
        let Some(base) = source_day(v) else {
            ambiguous = true;
            continue;
        };
        let Some(time) = window(&t, base) else {
            ambiguous = true;
            continue;
        };
        if time.0 != time.1 || !period.contains(time) || time.0 > base {
            continue;
        }
        let id = rx!(r"#[a-z]+[-0-9][0-9a-z-]*").find(&t).map(|m| m.as_str());
        let label = owner.map(|m| prefix[m.end()..].trim()).unwrap_or("");
        if id.is_none() && (label.is_empty() || matches!(label, "another" | "a" | "some")) {
            ambiguous = true;
            continue;
        }
        let key = (time.0, id.unwrap_or(label).to_owned());
        let update = v["eventTime"]
            .as_i64()
            .or(v["at"].as_i64())
            .unwrap_or_default();
        let item = events.entry(key).or_insert((0i64, None));
        if update > item.0 || update == item.0 && negated {
            *item = (update, (!negated).then_some(*span))
        }
    }
    let mut dates = vec![];
    let mut hits = vec![];
    for ((date, _), (_, value)) in events {
        if let Some(frame) = value {
            let h = frame.hit();
            if !seen.insert(h["id"].to_string()) {
                ambiguous = true;
                continue;
            }
            dates.push(date.to_string());
            hits.push(h);
        }
    }
    let count = hits.len();
    let mut p = slot(q, hits);
    p["detail"] = json!("event-count");
    p["eventCount"] = json!({"topic":topic,"complete":!ambiguous&&count>0,"confirmed":count,"dates":dates,"zh":zh,"start":period.0.to_string(),"yearToDate":q.contains("this year")||q.contains("今年"),"month":month().captures(q).map(|c|c[1].to_lowercase())});
    p["eventCount"]["range"] = Window(period.0, period.1.min(today)).bounds();
    Some(vec![p])
}
pub(super) fn resolve(q: &str, at: i64, zone: &str, spans: &[Fragment]) -> Option<Vec<Value>> {
    let count = rx!(
        r"(?i)^how many .+ (?:have i attended|did i attend|did i go to|have i had)|我参加了几次"
    )
    .is_match(q);
    if !count && !q.starts_with("How many babies") && !q.starts_with("How many children") && weekends(&q.to_lowercase()).is_none() && !rx!(r"(?i)\b(?:last month|past month|this month|ago|yesterday|today)\b|上个月|上月|本月|昨天|今天|过去一个月").is_match(q){return None}
    let Some(today) = civil(at, zone) else {
        if count {
            return Some(vec![
                json!({"detail":"event-count","query":q,"injected":[],"found":0,"eventCount":{"complete":false,"confirmed":0,"dates":[]}}),
            ]);
        }
        return Some(vec![slot(q, vec![])]);
    };
    let mut parts = events::births(q, today, spans)
        .or_else(|| events::dinners(q, today, spans))
        .or_else(|| weekend(q, today, spans))
        .or_else(|| attendance(q, today, spans))
        .or_else(|| personal_event(q, today, spans))?;
    for p in &mut parts {
        if p["eventCount"]["range"].is_object() {
            p["eventCount"]["range"]["zone"] = json!(zone);
            p["eventCount"]["clock"] = json!({"timeZone":zone,"eventTime":at})
        }
    }
    Some(parts)
}
pub fn format_count(slot: &Value, n: usize) -> String {
    let c = &slot["eventCount"];
    let n = delivered_count(c, n);
    let exact = c["complete"] == true && c["confirmed"] == n;
    if c["topic"] == "births" {
        return if exact {
            format!("{n} recorded births\n")
        } else {
            format!("at least {n} recorded births, separate identity or date unconfirmed\n")
        };
    }
    if c["topic"] == "appointment" || c["topic"] == "dinner parties" {
        let unit = if c["topic"] == "appointment" {
            "appointments"
        } else {
            "dinner parties"
        };
        return format!(
            "{}{n} recorded {unit}\n",
            if exact { "" } else { "at least " }
        );
    }
    if c["zh"] == true {
        if exact {
            format!("已核实参加 {n} 次\n")
        } else {
            format!("至少有 {n} 次记录，总数未知\n")
        }
    } else if exact {
        format!("{n} recorded attendance{}\n", if n == 1 { "" } else { "s" })
    } else {
        format!("at least {n} recorded attendance(s), total is unknown\n")
    }
}
#[cfg(test)]
mod chronology_checks;
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn boundaries() {
        for year in 1998..2050 {
            for m in 1..=12 {
                let day = Day::from_ymd_opt(year, m, 1).unwrap();
                let prev = window("上个月", day).unwrap();
                assert_eq!(prev.0.day(), 1);
                assert_eq!(prev.1.succ_opt(), Some(day));
                assert!(!prev.contains(Window::day(day)));
            }
        }
    }
    #[test]
    fn source_and_request_can_be_different_civil_days() {
        let at = chrono::DateTime::parse_from_rfc3339("2026-11-22T23:30:00Z")
            .unwrap()
            .timestamp_millis();
        assert_eq!(
            civil(at, "UTC").unwrap().succ_opt(),
            civil(at, "Pacific/Kiritimati")
        );
        assert!(civil(at, "unknown/nonzone").is_none())
    }
}

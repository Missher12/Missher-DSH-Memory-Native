//! Bind an event to a dated document in the authorized project. Partial
//! dates must have a unique reading after applying event order.
use super::*;
fn year(row: &Value) -> Option<i32> {
    calendar::source_day(row)
        .or_else(|| calendar::civil(row["eventTime"].as_i64().or(row["at"].as_i64())?, "UTC"))
        .map(|x| x.year())
}
fn short(raw: &str, row: &Value) -> Vec<Day> {
    let Some(y) = year(row) else { return vec![] };
    let Some((a, b)) = raw.split_once('/') else {
        return vec![];
    };
    let (Ok(a), Ok(b)) = (a.parse::<u32>(), b.parse::<u32>()) else {
        return vec![];
    };
    let mut result = [(a, b), (b, a)]
        .into_iter()
        .filter_map(|(m, d)| Day::from_ymd_opt(y, m, d))
        .collect::<Vec<_>>();
    result.dedup();
    result
}
fn named(t: &str, y: Option<i32>) -> Option<Day> {
    if let Some(c)=rx!(r"(?i)^(January|February|March|April|May|June|July|August|September|October|November|December) (\d{1,2})(?:th|st|nd|rd)?(?:, (\d{4}))?\b").captures(t){
    let y=c.get(3).and_then(|m|m.as_str().parse().ok()).or(y)?;
    return Day::parse_from_str(&format!("{} {} {y}",&c[1],&c[2]),"%B %e %Y").ok()
 }
    let c = rx!(r"^(?:(\d{4})年)?(\d{1,2})月(\d{1,2})日").captures(t)?;
    Day::from_ymd_opt(
        c.get(1).and_then(|m| m.as_str().parse().ok()).or(y)?,
        c[2].parse().ok()?,
        c[3].parse().ok()?,
    )
}
fn on(t: &str, row: &Value) -> Option<Day> {
    let t = t.trim_end_matches(['.', '。', '!']);
    if t.eq_ignore_ascii_case("today") || t.eq_ignore_ascii_case("yesterday") {
        return date(t, row);
    }
    let t = t.trim_start_matches("on ");
    if t.contains('/') {
        let days = short(t, row);
        return (days.len() == 1).then(|| days[0]);
    }
    named(t, year(row)).or_else(|| date_literal(t))
}
pub(super) fn delivery(q: &str, spans: &[Fragment]) -> Option<Vec<Value>> {
    let q0 = q.trim().trim_end_matches(['?', '？']);
    let (name, ordered, zh, week, book) = if let Some(c) =
        rx!(r"(?i)^how many days did it take for my (.+?) to arrive after i (ordered|bought) it$")
            .captures(q0)
    {
        (
            c[1].to_owned(),
            c[2].eq_ignore_ascii_case("ordered"),
            false,
            false,
            false,
        )
    } else if let Some(c) = rx!(
        r"(?i)^how many weeks passed between the day i bought my (.+?) and the day i received it$"
    )
    .captures(q0)
    {
        (c[1].to_owned(), false, false, true, false)
    } else if let Some(c) =
        rx!(r"(?i)^how many days did it take me to finish ([“'‘\x22].+)$").captures(q0)
    {
        (c[1].to_owned(), false, false, false, true)
    } else if let Some(c) = rx!(r"^我买了(.+?)后[，,]等了几天才收到$").captures(q0) {
        (c[1].to_owned(), false, true, false, false)
    } else {
        return None;
    };
    let n = regex::escape(&name);
    let en=Regex::new(&format!(r"(?i)^(?:i (?:also |just )?(ordered|bought|received) (?:(?:a|an|the|my) )?(?:new )?{n}(?: online| again)?|(?:my |the ){n} (arrived)) ((?:on )?[^,]+)")).ok()?;
    let chinese = Regex::new(&format!(
        r"^我在((?:\d{{4}}年)?\d{{1,2}}月\d{{1,2}}日)(买了|收到了){n}[。！]?$"
    ))
    .ok()?;
    let title = Regex::new(&format!(
        r"(?i)^i (?:just )?(started|finished)(?: reading)? (?:a [\w ]+?, )?{n},? (.+)$"
    ))
    .ok()?;
    let mut events: [BTreeMap<(Day, String), Value>; 2] = Default::default();
    let empty = || {
        let mut v = slot(q, vec![]);
        v["atomicRelation"] = json!(true);
        v["detail"] = json!("calendar-interval");
        Some(vec![v])
    };
    for (i, f) in spans.iter().enumerate() {
        let t = f.text();
        let lower = t.to_lowercase();
        let name_l = name.to_lowercase();
        if lower.contains(&name_l)
            && rx!(r"(?i)\bi (?:cancelled|canceled|returned)\b|取消了").is_match(t)
        {
            return empty();
        }
        let clause = t.split_once(", ").map_or(t, |(s, _)| s);
        if uncertain(&rx!(r"(?i)\bmay (\d{1,2})(?:st|nd|rd|th)?\b").replace_all(clause, "month $1"))
        {
            continue;
        }
        let reference = rx!(r"(?i)order #([\w-]+)")
            .captures(t)
            .map(|c| c[1].to_lowercase())
            .unwrap_or_default();
        let mut start = f.start;
        let mut end = f.end;
        let (index, d) = if zh {
            let Some(c) = chinese.captures(t) else {
                continue;
            };
            (usize::from(&c[2] == "收到了"), on(&c[1], f.v))
        } else if book {
            let Some(c) = title.captures(t) else { continue };
            (
                usize::from(c[1].eq_ignore_ascii_case("finished")),
                on(&c[2], f.v),
            )
        } else if let Some(c) = en.captures(t) {
            let verb = c.get(1).map_or("arrived", |m| m.as_str());
            if matches!(verb, "ordered" | "bought") && (verb == "ordered") != ordered {
                continue;
            }
            end = f.start + c.get(3)?.end();
            (
                usize::from(matches!(verb, "received" | "arrived")),
                on(&c[3], f.v),
            )
        } else if i > 0
            && spans[i - 1].v["id"] == f.v["id"]
            && lower.starts_with("it arrived on ")
            && spans[i - 1].text().to_lowercase().contains(&name_l)
        {
            let prev = spans[i - 1];
            if unsure(prev.text()) || !prev.text().to_lowercase().starts_with("i ") {
                continue;
            }
            start = prev.start;
            (1, on(&t["it arrived ".len()..], f.v))
        } else if !ordered
            && lower.starts_with("i bought it on ")
            && i >= 2
            && spans[i - 2].v["id"] == f.v["id"]
            && spans[i - 1]
                .text()
                .to_lowercase()
                .starts_with("i've been using it ")
        {
            let desc = spans[i - 2].text().to_lowercase();
            let Some((purpose, object)) = name_l.rsplit_once(' ') else {
                continue;
            };
            if !desc.starts_with(&format!("my {object} "))
                || !desc.contains(&format!("for my {purpose}"))
            {
                continue;
            }
            start = spans[i - 2].start;
            (0, on(&t["i bought it ".len()..], f.v))
        } else {
            continue;
        };
        if let Some(day) = d {
            events[index].insert((day, reference), source::hit(f.v, start, end));
        }
    }
    if events.iter().any(|v| v.len() != 1) {
        return empty();
    }
    let ((from, order), left) = events[0].pop_first()?;
    let ((to, receipt), right) = events[1].pop_first()?;
    if to < from || order != receipt {
        return empty();
    }
    let d = (to - from).num_days();
    let mut p = slot(q, vec![left, right]);
    p["detail"] = json!("calendar-interval");
    p["calendar"] = json!({"days":d,"dates":[from.to_string(),to.to_string()],"delivery":true});
    let label = if zh {
        format!("{d} 天")
    } else if week {
        format!("{} = {}", amount(d, "day"), weeks(d))
    } else {
        amount(d, "day")
    };
    p["evidenceNote"] = json!(format!(
        "[Verified date interval] {to} − {from} = {label}\n"
    ));
    Some(vec![p])
}
pub(in crate::history) fn agrees(t: &str, v: &Value) -> bool {
    let Some(first) = v["dates"][0].as_str().and_then(date_literal) else {
        return false;
    };
    let Some(last) = v["dates"][1].as_str().and_then(date_literal) else {
        return false;
    };
    if first == last
        && t.trim_end_matches('.')
            .eq_ignore_ascii_case("it arrived the same day")
    {
        return true;
    }
    let mut dates = vec![];
    for (i, _) in t.char_indices() {
        if t[..i]
            .chars()
            .next_back()
            .is_some_and(|c| c.is_ascii_alphanumeric())
        {
            continue;
        }
        if let Some(d) = named(&t[i..], Some(first.year())) {
            dates.push(d)
        }
    }
    if !dates.is_empty() && dates != [first, last] {
        return false;
    }
    // Date ranges can follow a stated duration. Only the duration belongs
    // in the numeric comparison, while dates must agree in their own order.
    let scrubbed = rx!(r"(?:\d{4}年)?\d{1,2}月\d{1,2}日").replace_all(t, "");
    let stated = scrubbed
        .split_once(" passed between ")
        .map_or(scrubbed.as_ref(), |(x, _)| x);
    let mut numeric = vec![];
    for m in rx!(r"\b(\d{1,2})/(\d{1,2})\b").captures_iter(t) {
        let Ok(month) = m[1].parse::<u32>() else {
            return false;
        };
        let Ok(day) = m[2].parse::<u32>() else {
            return false;
        };
        numeric.push((month, day))
    }
    if !numeric.is_empty() && numeric != [(first.month(), first.day()), (last.month(), last.day())]
    {
        return false;
    }
    if let Some((left, right)) = stated.split_once(" or ") {
        return matches(left, v) && matches(right, v);
    }
    matches(stated, v)
}

pub(super) fn visits(q: &str, spans: &[Fragment]) -> Option<Vec<Value>> {
    let q = q.trim_end_matches(['?', '？']);
    let (left,right,visit)=if let Some(c)=rx!(r"(?i)^how many days (?:had )?passed between my visit to (?:the )?(.+?)(?: \([A-Za-z.]+\))? and the (.+)$").captures(q){
        (c[1].to_owned(),c[2].to_owned(),true)
    }else if let Some(c)=rx!(r#"(?i)^how many days (?:had )?passed between the ['"“](.+?)['"”] event and the ['"“](.+?)['"”] event$"#).captures(q){
        (c[1].to_owned(),c[2].to_owned(),false)
    }else{return None};
    let title = |name: &str| {
        Regex::new(&format!(r#"(?i)^(?:by the way, |i [^!?;]+?, which is why )?i (?:recently |just )?(?:attended|did|volunteered at|joined|completed) the ["'“]?{}["'”]?(?: (?:\d+k (?:walk|run)|event|walk|run))? (today|yesterday|on .+)[.!]?$"#,regex::escape(name))).ok()
    };
    let events = [title(&left)?, title(&right)?];
    let completed = Regex::new(&format!(
        r"(?i)^(?:I visited|My visit to) (?:the )?{} (?:happened )?(on .+|today|yesterday)[.!]?$",
        regex::escape(&left)
    ))
    .ok()?;
    let returned=Regex::new(&format!(r"(?i)^I (?:just )?(?:got back|returned) from (?:a (?:guided )?tour (?:at|of) )?(?:the )?{}(?: focused on |[.,!]|$)",regex::escape(&left))).ok()?;
    let mut sides: [BTreeMap<(Day, String), Value>; 2] = Default::default();
    let mut bounds = BTreeMap::new();
    for f in spans {
        let text = f.text();
        if unsure(text) {
            continue;
        }
        let Some(base) = calendar::source_day(f.v) else {
            continue;
        };
        let zone = s(f.v, "timeZone").to_owned();
        if visit && returned.is_match(text) {
            bounds.insert((base, zone), f.hit());
            continue;
        }
        for (idx, re) in events.iter().enumerate() {
            let pat = if visit && idx == 0 { &completed } else { re };
            if let Some(m) = pat.captures(text)
                && let Some(day) = on(&m[1], f.v)
                && day <= base
            {
                sides[idx].insert((day, zone.clone()), f.hit());
            }
        }
    }
    let bound = sides[0].is_empty() && bounds.len() == 1;
    if bound {
        sides[0] = bounds
    }
    let mut slots = vec![];
    let mut groups = vec![];
    let mut zones = vec![];
    for (idx, map) in sides.into_iter().enumerate() {
        let mut p = slot([&left, &right][idx], vec![]);
        if map.len() == 1 {
            let ((day, zone), h) = map.into_iter().next()?;
            p = slot([&left, &right][idx], vec![h]);
            if idx != 0 || !bound {
                p["calendarDate"] = json!(day.to_string());
                p["evidenceNote"] = json!(format!("{day} · "));
            }
            groups.push(vec![json!({"day":serial(day)})]);
            zones.push(zone);
        } else {
            groups.push(vec![])
        }
        p["eventEndpoint"] = json!(true);
        slots.push(p)
    }
    if zones.len() == 2 && zones[0] != zones[1] {
        groups[0].clear()
    }
    let mut slots = pair(slots, groups, bound);
    if bound && let Some(days) = slots[0]["calendar"]["days"].as_i64() {
        for p in &mut slots {
            p["calendar"]["lowerBound"] = json!(true)
        }
        slots[0]["evidenceNote"] = json!(format!(
            "The visit was on or before {}, at least {days} days passed, the exact number is unknown. Keep the phrase 'at least'.\n",
            slots[0]["calendar"]["dates"][0].as_str().unwrap_or("")
        ))
    }
    Some(slots)
}
pub(in crate::history) fn endpoint_agrees(p: &Value, answer: &str) -> bool {
    let interval = &p["calendar"];
    let a = answer.to_lowercase();
    if interval.is_null() {
        let Some(date) = p["calendarDate"].as_str() else {
            return false;
        };
        let dates = date_pattern().find_iter(answer).collect::<Vec<_>>();
        return !unsure(&a)
            && a.contains(&s(p, "query").to_lowercase())
            && dates.len() == 1
            && date_literal(dates[0].as_str()).is_some_and(|d| d.to_string() == date)
            && !rx!(r"\b(?:days?|weeks?|months?|apart)\b").is_match(&a);
    }
    if interval["lowerBound"] != true {
        return matches(answer, interval);
    }
    if unsure(&a) || rx!(r"\b(?:exactly|may|might|perhaps|probably|apart|between)\b").is_match(&a) {
        return false;
    }
    let mut claim = false;
    for n in number::lexer().find_iter(&a) {
        if rx!(r"^\s+days?\b").is_match(&a[n.end()..]) {
            if !a[..n.start()].ends_with("at least ")
                || number::parse(n.as_str()) != interval["days"].as_f64()
            {
                return false;
            }
            claim = true
        }
    }
    for d in date_pattern().find_iter(answer) {
        let Some(day) = date_literal(d.as_str()) else {
            return false;
        };
        let prior = answer[..d.start()]
            .rsplit('.')
            .next()
            .unwrap_or("")
            .to_lowercase();
        let i = if prior.contains("on or before") {
            0
        } else if rx!(r"later|exhibit|second").is_match(&prior) {
            1
        } else {
            return false;
        };
        if interval["dates"][i] != day.to_string() {
            return false;
        }
    }
    claim
}
fn pair(mut slots: Vec<Value>, groups: Vec<Vec<Value>>, ordered: bool) -> Vec<Value> {
    let plan =
        json!({"events":[slots[0]["query"],slots[1]["query"]],"ordered":ordered,"unit":"days"});
    let value = prove(&plan, &json!(groups));
    for s in &mut slots {
        s["detail"] = json!("calendar-interval");
        s["calendar"] = json!(value)
    }
    if let Some(v) = value {
        slots[0]["evidenceNote"] = json!(format_interval(&v))
    }
    slots
}
fn prior(a: &Value, b: &Value) -> bool {
    if a["sessionId"] != b["sessionId"] || s(a, "sessionId").is_empty() {
        return false;
    }
    for k in ["eventSeq", "eventTime"] {
        if let (Some(x), Some(y)) = (a[k].as_i64(), b[k].as_i64()) {
            return x < y;
        }
    }
    false
}
pub(in crate::history) fn personal(q: &str, rows: &[Value]) -> Option<Vec<Value>> {
    let m=rx!(r"(?i)^how many days did it take to finish (.+?) after starting to work with ([\pL.' -]+)\??$").captures(q)?;
    let (task, partner) = (&m[1], &m[2]);
    let close = Regex::new(&format!(
        r"(?i)^i finished {} on (\d{{1,2}}/\d{{1,2}})\.?$",
        regex::escape(task)
    ))
    .ok()?;
    let anchor = Regex::new(&format!(
        r"(?i)^i (?:am|have been) working with (?:an? [\w ]+, )?{}(?:,? (?:on|for) |[.!]|$)",
        regex::escape(partner)
    ))
    .ok()?;
    let start = rx!(r"(?i)^i started working with (?:her|him|them) on (\d{1,2}/\d{1,2})\.?$");
    let mut left = vec![];
    let mut right = vec![];
    let mut groups = vec![vec![], vec![]];
    for row in rows {
        let t = s(row, "text");
        let (n, raw) = if let Some(c) = close.captures(t) {
            (1, c[1].to_owned())
        } else if let Some(c) = start.captures(t) {
            let Some(person) = rows.iter().find(|v| {
                prior(v, row)
                    && anchor.is_match(s(v, "text"))
                    && !rows.iter().any(|mid| prior(v, mid) && prior(mid, row))
            }) else {
                continue;
            };
            left.push(source::hit(person, 0, s(person, "text").len()));
            (0, c[1].to_owned())
        } else {
            continue;
        };
        let dates = short(&raw, row).into_iter().map(serial).collect::<Vec<_>>();
        groups[n].push(json!({"days":dates}));
        if n == 0 {
            left.push(source::hit(row, 0, t.len()))
        } else {
            right.push(source::hit(row, 0, t.len()))
        }
    }
    Some(pair(
        vec![
            slot(&format!("started working with {partner}"), left),
            slot(&format!("finished {task}"), right),
        ],
        groups,
        true,
    ))
}
pub(in crate::history) fn chinese(
    db: &Connection,
    key: &str,
    q: &str,
    at: i64,
    spans: &[Fragment],
) -> Result<Option<Vec<Value>>> {
    let q = q.trim_end_matches(['?', '？']);
    let (names, years) = if let Some(c) =
        rx!(r"^从(\d{4})年的(.+?)到(\d{4})年的(.+?)[，,]中间隔了几天$").captures(q)
    {
        (
            [c[2].to_owned(), c[4].to_owned()],
            [c[1].to_owned(), c[3].to_owned()],
        )
    } else if let Some(c) = rx!(r"^([\p{Han}]{2,20})和([\p{Han}]{2,20})相隔几天$").captures(q)
    {
        ([c[1].to_owned(), c[2].to_owned()], Default::default())
    } else {
        return Ok(None);
    };
    let mut slots = vec![];
    let mut groups = vec![];
    for (name, year) in names.iter().zip(years) {
        let mut selected = BTreeMap::new();
        let absolute = Regex::new(&format!(
            "^{}(?:在|于)([0-9]{{4}}年[0-9]{{1,2}}月[0-9]{{1,2}}日)(?:举行|完成|开始|结束)",
            regex::escape(name)
        ))?;
        let resolve = |t: &str, clock: Option<&Value>| -> Option<Day> {
            if uncertain(t) {
                return None;
            }
            let day = if let Some(m) = absolute.captures(t) {
                named(&m[1], None)?
            } else {
                let f = clock?;
                if !t
                    .trim_end_matches('。')
                    .ends_with(&format!("我完成了{name}"))
                {
                    return None;
                }
                date(t, f)?
            };
            (year.is_empty() || day.year().to_string() == year).then_some(day)
        };
        for f in spans {
            if let Some(day) = resolve(f.text(), Some(f.v)) {
                selected.entry(day).or_insert_with(|| f.hit());
            }
        }
        for row in binding::live(db, key, name, at)? {
            for t in s(&row, "content").split('。') {
                if let Some(day) = resolve(t, None) {
                    selected
                        .entry(day)
                        .or_insert_with(|| binding::record_hit(&row));
                }
            }
        }
        groups.push(selected.keys().map(|d| json!({"day":serial(*d)})).collect());
        slots.push(slot(name, selected.into_values().collect()));
    }
    Ok(Some(pair(slots, groups, false)))
}

// A named anchor without a year uses the source clock only for completed
// events. Don't attribute a future anchor to something already done.
pub(super) fn anchor_date(raw: &str, clock: &Value) -> Option<Day> {
    let value = raw.trim().trim_end_matches('.');
    let day = if let Some(c) = rx!(r"(?i)^black friday(?:,? (\d{4}))?$").captures(value) {
        let year = c
            .get(1)
            .and_then(|m| m.as_str().parse().ok())
            .or_else(|| year(clock))?;
        let start = Day::from_ymd_opt(year, 11, 1)?;
        let days = (10 - start.weekday().num_days_from_monday()) % 7;
        start.checked_add_days(Days::new(u64::from(days) + 22))?
    } else {
        named(value, year(clock)).or_else(|| date_literal(value))?
    };
    if calendar::source_day(clock).is_some_and(|s| day > s) {
        return None;
    }
    Some(day)
}
fn offset(raw: &str, clock: &Value) -> Option<Day> {
    let c = rx!(
        r"(?i)^(?:(?:at|in) (?:the |a )?[\pL ]+? )?(a|\w+) (weeks?|days?) (before|after) (.+)$"
    )
    .captures(raw)?;
    let n = if &c[1] == "a" {
        1.
    } else {
        number::parse(&c[1])?
    };
    if n.fract() != 0. || n > 1_000_000. {
        return None;
    }
    let count = Days::new((n as u64) * if c[2].starts_with('w') { 7 } else { 1 });
    let base = anchor_date(&c[4], clock)?;
    if &c[3] == "before" {
        base.checked_sub_days(count)
    } else {
        base.checked_add_days(count)
    }
}
pub(super) fn before(q: &str, spans: &[Fragment]) -> Option<Vec<Value>> {
    let q = q.trim().trim_end_matches(['?', '？']);
    let c = rx!(r"(?i)^how many days before (.+?) did i attend (?:the )?(.+)$").captures(q)?;
    let left = c[2].replace(['\'', '"', '“', '”'], "");
    let purchase = rx!(r"(?i)^i bought (?:my |the |a )?(.+)$").captures(&c[1]);
    let right = purchase
        .as_ref()
        .map(|m| m[1].to_owned())
        .unwrap_or_else(|| {
            c[1].trim_start_matches("the ")
                .trim_end_matches(" I was preparing for")
                .to_owned()
        });
    let visit = Regex::new(&format!(
        r"(?i)^(?:by the way, )?i attended (?:the |a )?(?:annual )?{} (.+)$",
        regex::escape(&left)
    ))
    .ok()?;
    let finish = if purchase.is_some() {
        Regex::new(&format!(r"(?i)^i (?:bought (?:the |a |my )?{}|got (?:my |the )?{} at a (?:discounted )?price of [\d$.,]+ from a shop) on (.+)$",regex::escape(&right),regex::escape(&right))).ok()?
    } else {
        Regex::new(&format!(r"(?i)^(?:the )?{}(?: i (?:have been|was) preparing for)? (?:is scheduled for|took place on|was on) (.+)$",regex::escape(&right))).ok()?
    };
    let mut sides: [BTreeMap<Day, Value>; 2] = Default::default();
    for f in spans {
        let t = f.text().split_once(", and ").map_or(f.text(), |(a, _)| a);
        if uncertain(t) {
            continue;
        }
        let (n, d) = if let Some(m) = visit.captures(t) {
            let when = &m[1];
            let day = if let Some(raw) = when.strip_prefix("on ") {
                anchor_date(raw, f.v)
            } else {
                offset(when, f.v)
            };
            (0, day)
        } else if let Some(m) = finish.captures(t) {
            (
                1,
                if purchase.is_some() {
                    anchor_date(&m[1], f.v)
                } else {
                    on(&m[1], f.v)
                },
            )
        } else {
            continue;
        };
        if let Some(day) = d {
            sides[n].insert(day, source::hit(f.v, f.start, f.start + t.len()));
        }
    }
    let mut groups = vec![];
    let mut slots = vec![];
    for (title, side) in [&left, &right].into_iter().zip(sides) {
        groups.push(side.keys().map(|d| json!({"day":serial(*d)})).collect());
        slots.push(slot(title, side.into_values().collect()));
    }
    let mut slots = pair(slots, groups, true);
    if purchase.is_some()
        && let Some(days) = slots[0]["calendar"]["days"].as_i64()
    {
        let note = format!(
            "{}The {left} was {} before the purchase of the {right}.\n",
            s(&slots[0], "evidenceNote"),
            amount(days, "day")
        );
        slots[0]["evidenceNote"] = json!(note.replace('<', "‹").replace('>', "›"))
    }
    Some(slots)
}

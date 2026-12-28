//! Count people separately from documents and keep both sources for a
//! renamed event. Date ranges must be fully contained, including both ends.
use super::*;
fn outcome(
    q: &str,
    topic: &str,
    period: Window,
    items: Vec<(String, Value, u64)>,
    ambiguous: bool,
) -> Vec<Value> {
    let dates: Vec<_> = items.iter().map(|x| &x.0).collect();
    let weights: Vec<_> = items.iter().map(|x| x.2).collect();
    let total = weights.iter().sum::<u64>();
    let mut p = slot(q, items.iter().map(|x| x.1.clone()).collect());
    p["detail"] = json!("event-count");
    p["eventCount"] = json!({"range":period.bounds(),"dates":dates,"weights":weights,"topic":topic,"complete":!ambiguous&&total>0,"confirmed":total});
    vec![p]
}
pub(super) fn births(q: &str, today: Day, spans: &[Fragment]) -> Option<Vec<Value>> {
    let prompt = q.to_lowercase();
    let c=rx!(r"^how many (?:babies|children) were born to my (?:friends and family|family and friends) in the (?:past|last) (\w+) months").captures(&prompt)?;
    let first = today.checked_sub_months(Months::new(number::parse(&c[1])? as u32))?;
    let period = Window(first, today);
    let mut seen = BTreeMap::new();
    let mut ambiguous = false;
    for f in spans {
        let t = f.text();
        if unsure(t) {
            continue;
        }
        let (parent,names,tail)=if let Some(c)=rx!(r"(?i)^(?:my|our) ((?:friends?|cousin|aunt|uncle|sister|brother|niece|nephew)(?: [\p{L} -]+?)?) (?:just )?(?:welcomed|had) (?:a|their(?: first)?) baby(?:,? (?:a )?(?:boy|girl))? named ([\p{L}-]+),? ((?:on|in) .+)$").captures(t){
            (c[1].to_lowercase(),vec![c[2].to_lowercase()],c[3].to_owned())
        }else if let Some(c)=rx!(r"(?i)\bmy (friend|cousin|aunt|uncle|sister|brother)(?:'|’)s twins, ([\p{L}-]+) and ([\p{L}-]+), who were born ((?:on|in) .+)$").captures(t){
            (c[1].to_lowercase(),vec![c[2].to_lowercase(),c[3].to_lowercase()],c[4].to_owned())
        }else{continue};
        let Some(base) = source_day(f.v) else {
            continue;
        };
        let Some(w) = window(tail.split(", and").next()?, base) else {
            ambiguous = true;
            continue;
        };
        if w.0 > base {
            continue;
        }
        seen.entry((parent, names))
            .or_insert_with(BTreeMap::new)
            .insert((w.0, w.1), f.hit());
    }
    let mut items = vec![];
    for ((_, names), mut evidence) in seen {
        if evidence.len() != 1 {
            ambiguous = true;
            continue;
        }
        let ((left, right), h) = evidence.pop_first()?;
        if !period.contains(Window(left, right)) {
            continue;
        }
        let when = if left == right {
            left.to_string()
        } else {
            left.format("%Y-%m").to_string()
        };
        items.push((when, h, names.len() as u64));
    }
    Some(outcome(q, "births", period, items, ambiguous))
}
fn party_time(t: &str, base: Day) -> Option<(String, Window)> {
    let period =
        rx!(r"(?i)\b(yesterday|today|(?:\w+) weeks? ago|last week|on \w+ \d+(?:, \d{4})?)\b")
            .find(t)?
            .as_str();
    let time = if period == "last week" {
        let sun =
            base.checked_sub_days(Days::new(base.weekday().num_days_from_monday() as u64 + 1))?;
        Window(sun.checked_sub_days(Days::new(6))?, sun)
    } else {
        window(period, base)?
    };
    Some((period.to_owned(), time))
}
pub(super) fn dinners(q: &str, today: Day, spans: &[Fragment]) -> Option<Vec<Value>> {
    if !rx!(r"(?i)\bhow many dinner parties (?:have i attended|did i (?:attend|go to))\b")
        .is_match(q)
    {
        return None;
    }
    let period = window(q, today)?;
    let mut events = BTreeMap::new();
    let mut ambiguous = false;
    for f in spans {
        let text = f.text();
        if !rx!(r"(?i)\bdinner parties\b").is_match(text) || unsure(text) {
            continue;
        }
        let places: Vec<_> = rx!(r"(?i)\bat ([\p{L}-]+['’]s place)\b")
            .captures_iter(text)
            .collect();
        for (idx, c) in places.iter().enumerate() {
            let venue = c[1].to_lowercase();
            let tail = &text[c.get(1)?.end()
                ..places
                    .get(idx + 1)
                    .map_or(text.len(), |m| m.get(0).unwrap().start())];
            let mut dates = BTreeMap::new();
            if let Some((label, w)) = source_day(f.v).and_then(|d| party_time(tail, d)) {
                dates.insert((w.0, w.1), (label, f.hit()));
            } else if let Some(theme) = rx!(r"(?i)\b(?:a|the|an) ([\p{L} -]+?)(?: and |[.!]|$)")
                .captures(tail)
                .map(|x| x[1].to_lowercase())
            {
                for other in spans {
                    if f.v["sessionId"] != other.v["sessionId"]
                        || f.v["id"] == other.v["id"]
                        || unsure(other.text())
                    {
                        continue;
                    }
                    let t = other.text().to_lowercase();
                    if !t.contains(&theme)
                        || !t.contains(&venue)
                        || !rx!(r"^i (?:attended|joined)|\bwe had at\b").is_match(&t)
                    {
                        continue;
                    }
                    if let Some((label, w)) =
                        source_day(other.v).and_then(|d| party_time(other.text(), d))
                    {
                        let mut h = f.hit();
                        let second = other.hit();
                        h["sourceRefs"]
                            .as_array_mut()?
                            .push(second["sourceRefs"][0].clone());
                        h["corroboration"] = second;
                        dates.insert((w.0, w.1), (label, h));
                    }
                }
            }
            if dates.len() != 1 {
                ambiguous = true;
                continue;
            }
            let ((a, b), (label, hit)) = dates.pop_first()?;
            if a <= period.0 || !period.contains(Window(a, b)) {
                ambiguous |= b >= period.0;
                continue;
            }
            events.insert((venue, a, b), (label, hit, 1));
        }
    }
    Some(outcome(
        q,
        "dinner parties",
        period,
        events.into_values().collect(),
        ambiguous,
    ))
}

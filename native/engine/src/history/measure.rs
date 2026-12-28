//! A duration belongs to an actor, action, object and period. Compare ranges
//! in fixed units, keep months and years as civil units, preserve uncertainty.
use super::*;
fn period(t: &str) -> &'static str {
    if rx!(r"\b(?:(?:every|per|each|a) day|daily)\b|每天|每日").is_match(t) {
        "day"
    } else if rx!(r"\b(?:(?:every|per|each|a) week|weekly)\b|每周|每星期").is_match(t) {
        "week"
    } else if rx!(r"\b(?:(?:every|per|each|a) month|monthly)\b|每月").is_match(t) {
        "month"
    } else if rx!(r"(?:each|per|a) (?:lesson|session|visit)|每次").is_match(t) {
        "session"
    } else {
        ""
    }
}
fn direction(t: &str) -> &'static str {
    if rx!(r"(?:one|each) way|单程").is_match(t) {
        " each way"
    } else if rx!(r"round trip|来回|往返").is_match(t) {
        " round trip"
    } else {
        ""
    }
}
fn frequency(t: &str) -> Option<String> {
    let c = rx!(
        r"\b(?:(once|twice|\w+ times) (?:a|per|every) |every )(?:(\w+) )?(day|week|month|year)s?\b"
    )
    .captures(t)?;
    let n = match c.get(1).map(|v| v.as_str()) {
        None | Some("once") => 1.,
        Some("twice") => 2.,
        Some(x) => number::parse(x.trim_end_matches(" times"))?,
    };
    let d = number::parse(c.get(2).map_or("1", |m| m.as_str()))?;
    (n > 0. && d > 0.).then(|| format!("{n}/{d} {}", &c[3]))
}
fn durations(t: &str, fixed: bool) -> Vec<String> {
    let mut out = vec![];
    let mut last = None;
    for num in number::lexer().find_iter(t) {
        let Some(mut start) = number::parse(num.as_str()) else {
            continue;
        };
        let join = last.and_then(|(value, end)| {
            let middle: &str = &t[end..num.start()];
            ["-", "–", "to", "and", "到", "至"]
                .contains(&middle.trim())
                .then_some(value)
        });
        last = Some((start, num.end()));
        let Some(c)=rx!(r"^\s*(?:个)?(seconds?|minutes?|hours?|days?|weeks?|months?|years?)\b|^\s*个?(秒钟?|分钟|小时|天|星期|周|月|年)").captures(&t[num.end()..])else{continue};
        let unit = match c
            .get(1)
            .or_else(|| c.get(2))
            .unwrap()
            .as_str()
            .trim_end_matches('s')
        {
            "秒" | "秒钟" => "second",
            "分钟" => "minute",
            "小时" => "hour",
            "天" => "day",
            "星期" | "周" => "week",
            "月" => "month",
            "年" => "year",
            o => o,
        };
        let (scale, unit) = if fixed {
            match unit {
                "minute" => (60., "second"),
                "hour" => (3600., "second"),
                o => (1., o),
            }
        } else {
            (1., unit)
        };
        start *= scale;
        let direction = direction(t);
        if let Some(lo) = join {
            out.push(format!("{}–{start} {unit}{direction}", lo * scale));
        } else {
            out.push(format!("{start} {unit}{direction}"))
        }
        last = None;
    }
    out
}
pub(super) fn verified_values(text: &str) -> Option<Value> {
    if let Some(values) = race::verified(text) {
        return Some(values);
    }
    let low = text.to_lowercase();
    let values = durations(&low, false);
    if values.len() == 1 {
        Some(json!(values))
    } else {
        None
    }
}
struct Plan {
    kind: &'static str,
    subject: String,
    action: String,
    period: &'static str,
    direction: &'static str,
}
fn plan(text: &str) -> Option<Plan> {
    let mut p = Plan {
        kind: "",
        subject: String::new(),
        action: String::new(),
        period: "",
        direction: "",
    };
    let q = text.trim().trim_end_matches(['?', '？']).to_lowercase();
    if let Some(c)=rx!(r"^how often do i (see|visit|meet) (?:my [^,]+, )?((?:dr|mr|ms|mrs|prof)\. .+)$").captures(&q){
        p.kind="appointment";p.subject=c[2].to_owned();p.action=c[1].to_owned()
    }else if let Some(c)=rx!(r"^how long have i (?:been )?([a-z]+) (?:my |the )?(?:current )?(.+)$").captures(&q){
        p.kind="ongoing";p.action=c[1].to_owned();p.subject=c[2].to_owned()
    }else if let Some(c)=rx!(r"^我用(?:了)?\s*(.+?)\s*多久了?$").captures(&q){
        p.kind="ongoing";p.action="used".to_owned();p.subject=c[1].to_owned()
    }else if let Some(c)=rx!(r"^how (?:much time|long) do i (?:dedicate to|spend) (.+) (?:each|every|per) (?:day|week|month|session)$").captures(&q){
        p.kind="allocation";p.period=period(&q);p.subject=c[1].to_owned()
    }else if let Some(c)=rx!(r"^我每(?:天|日|周|月|次)(?:花多少时间)?(.+?)(?:多久)?$").captures(&q){
        p.kind="allocation";p.period=period(&q);p.subject=c[1].to_owned()
    }else if let Some(c)=rx!(r"^how (?:many (?:hours|minutes)|much time|long) have i (?:spent|logged|put in) (?:on )?(?:my |the )?(.+)$").captures(&q){
        p.kind="total";p.subject=c[1].trim_end_matches(" so far").to_owned()
    }else if let Some(c)=rx!(r"^how long was i in (.+?)(?: for)?$|^我在(.+?)(?:停留|待|住)了多久$").captures(&q){
        p.kind="stay";p.subject=c.get(1).or_else(||c.get(2))?.as_str().to_owned()
    }else if q.contains("commute")&&q.starts_with("how long is my")||q.contains("通勤")&&q.ends_with("多久"){
        p.kind="commute";p.direction=direction(&q);p.subject=if q.contains("通勤"){"通勤"}else{"commute"}.to_owned()
    }else if let Some(c)=rx!(r"^how long did it take (?:me )?to (\w+) (?:to )?(?:the )?(.+)$").captures(&q){
        p.kind="task";p.action=c[1].to_owned();p.subject=c[2].to_owned()
    }else if let Some(c)=rx!(r"^我(.{2})(.+)花了多久$").captures(&q){
        p.kind="task";p.action=c[1].to_owned();p.subject=c[2].to_owned()
    }else{return None}
    Some(p)
}
fn candidate<'a>(
    p: &Plan,
    f: Fragment<'a>,
    next: Option<&Fragment<'a>>,
) -> Option<(Value, String, String)> {
    let t = f.text();
    if unsure(t)
        || rx!(r#"(?i)\b(?:plan|hoping|intend|my (?:teacher|friend)|for example)\b|[“"]"#)
            .is_match(t)
    {
        return None;
    }
    let lowered = t.to_ascii_lowercase();
    let mut claim = lowered.trim_end_matches(['.', '。']);
    let subject = &p.subject;
    let mut date_note = String::new();
    let mut pair = None;
    match p.kind {
        "appointment" => {
            let start = claim.find(&format!("i {} {} ", p.action, subject))?;
            if start != 0 && !claim[..start].trim_end().ends_with(',') {
                return None;
            }
            claim = &claim[start..];
            frequency(claim)?;
        }
        "ongoing" => {
            let wanted = subject.rsplit(", ").next()?;
            let en =
                rx!(r"(?i)\bi(?:'ve|’ve| have) (?:been )?([a-z]+) (.+?) for (.+)").captures(claim);
            if let Some(c) = en {
                if c[1] != p.action
                    || c[2]
                        .split(", ")
                        .all(|x| x.trim_start_matches("the ").trim_start_matches("my ") != wanted)
                {
                    return None;
                }
                claim = c.get(0)?.as_str();
                if let Some(day) = calendar::source_day(f.v)
                    && let Some(tail) = claim.split_once(" for ")
                {
                    let mut name = subject.replace(',', "");
                    if let Some(pos) = t.to_lowercase().find(wanted)
                        && let Some(literal) = t.get(pos..pos + wanted.len())
                    {
                        name = name.replace(wanted, literal);
                    }
                    let value = tail.1.trim_end_matches(" now");
                    date_note = format!("Recorded duration for {name} was {value} on {day}\n");
                }
            } else if !claim.starts_with(&format!("我已经用{wanted}")) {
                return None;
            }
        }
        "allocation" => {
            if p.period.is_empty() || period(claim) != p.period || !claim.contains(subject) {
                return None;
            }
            if !rx!(
                r"(?i)^(?:by the way, )?i(?:'ve been| have been| spend| dedicate| practice)|^我每"
            )
            .is_match(claim)
            {
                return None;
            }
            claim = claim.split(", and ").next()?;
            date_note = if claim.starts_with('我') {
                "保留按天、周或月的口径和「约」等限定。\n"
            } else {
                "Keep the period and qualifiers such as about.\n"
            }
            .into();
        }
        "total" => {
            if !period(claim).is_empty()
                || rx!(r"\b(?:today|yesterday|excluding|except|last|this|per|each|before|after)\b")
                    .is_match(claim)
                || !rx!(
                    r"(?:^|, | - )(?:and )?i(?:'ve|’ve| have) (?:already )?(?:spent|logged|put in) "
                )
                .is_match(claim)
                || !claim.contains(&format!("on my {subject}"))
                    && !claim.contains(&format!("on an {subject}"))
            {
                return None;
            }
            if claim.contains(" and my ") || claim.contains(" instead ") || claim.contains(" or ") {
                return None;
            }
        }
        "stay" => {
            if claim.starts_with(&format!("i stayed in {subject} for "))
                || ["我在", "去年我在"].iter().any(|a| {
                    ["住了", "待了", "停留了"]
                        .iter()
                        .any(|b| claim.starts_with(&format!("{a}{subject}{b}")))
                })
            {
            } else if claim.contains(&format!("i was in {subject} ")) && !claim.contains(" and ") {
                let next = next.filter(|n| {
                    n.v["id"] == f.v["id"]
                        && n.text().starts_with("I spent ")
                        && n.text().contains("around the country")
                        && !unsure(n.text())
                })?;
                pair = Some(Fragment { end: next.end, ..f })
            } else {
                return None;
            }
        }
        "commute" => {
            if !claim.contains(subject)
                || !(claim.contains("my daily commute") || claim.starts_with('我'))
            {
                return None;
            }
            claim = claim.split(['，', ';']).find(|piece| {
                !direction(piece).is_empty()
                    && (p.direction.is_empty() || direction(piece) == p.direction)
            })?
        }
        "task" => {
            if claim.starts_with("it took me ") {
                claim = claim.split(", but ").next()?;
            }
            let verb = p.action.trim_end_matches('e');
            if !(claim.contains(&format!("i just {verb}ed the {subject}"))
                || claim.contains(&format!("i {verb}ed the {subject}")))
                || !claim.contains("it took me")
            {
                if !(claim.starts_with("it took me ")
                    && claim.contains(&format!("to {} ", p.action))
                    && claim.ends_with(&format!("the {subject}"))
                    || claim.starts_with("我花了")
                        && claim.ends_with(&format!("{}好{subject}", p.action)))
                {
                    return None;
                }
            }
            if claim.contains(" before ") || claim.contains(" after ") {
                return None;
            }
        }
        _ => return None,
    }
    let start = f.start + lowered.find(claim)?;
    let selected = pair.unwrap_or(Fragment {
        v: f.v,
        start,
        end: start + claim.len(),
    });
    let mut h = selected.hit();
    let quoted = selected.text().to_lowercase();
    let normalized = if p.kind == "appointment" {
        frequency(&quoted)?
    } else {
        let fact = if let Some((_, part)) = quoted.split_once(". i spent ") {
            part
        } else {
            &quoted
        };
        let ds = durations(fact, true);
        if ds.len() != 1 {
            return None;
        }
        if let Some(v) = verified_values(&quoted) {
            h["timeMeasureValues"] = v
        }
        ds[0].clone()
    };
    Some((h, normalized, date_note))
}
fn one(text: &str, spans: &[Fragment]) -> Option<Value> {
    let p = plan(text)?;
    let mut options = vec![];
    let mut recent = i64::MIN;
    for (i, f) in spans.iter().enumerate() {
        let stamp = f.v["eventTime"]
            .as_i64()
            .or(f.v["at"].as_i64())
            .unwrap_or_default();
        if p.kind != "stay" && stamp < recent {
            continue;
        }
        if let Some(info) = candidate(&p, *f, spans.get(i + 1)) {
            if p.kind != "stay" && stamp > recent {
                options.clear();
                recent = stamp
            }
            if !options
                .iter()
                .any(|(_, value, _): &(Value, String, String)| *value == info.1)
            {
                options.push(info)
            }
        }
    }
    let conflict = options.len() > 1;
    let (value, note) = options
        .first()
        .map(|x| (x.1.clone(), x.2.clone()))
        .unwrap_or_default();
    let hits = options
        .into_iter()
        .map(|(mut h, _, _)| {
            if conflict {
                h["timeMeasureDisputed"] = json!(true)
            }
            h
        })
        .collect();
    let mut out = slot(text, hits);
    out["detail"] = json!(if p.kind == "appointment" {
        "frequency"
    } else {
        "duration"
    });
    if p.kind == "commute" {
        out["timeMeasureDirection"] = json!(true)
    }
    out["timeMeasureSubject"] = json!(p.subject);
    out["timeMeasure"] = json!({"kind":p.kind,"value":value,"period":p.period,"disputed":conflict});
    out["evidenceNote"] = json!(if conflict {
        "The recorded duration is disputed.\n".to_owned()
    } else {
        note
    });
    Some(out)
}
pub(super) fn resolve(q: &str, spans: &[Fragment]) -> Option<Vec<Value>> {
    let mut parts = vec![];
    for part in q
        .split_inclusive(['?', '？'])
        .map(str::trim)
        .filter(|x| !x.is_empty())
    {
        parts.push(one(part, spans)?)
    }
    (!parts.is_empty()).then_some(parts)
}
pub(super) fn grade(p: &Value, answer: &str) -> Value {
    let m = &p["timeMeasure"];
    let subject = s(p, "timeMeasureSubject");
    let mut excerpt = None;
    let reject = json!({"answerCoverage":"unverified","answerExcerpt":null});
    if m["disputed"] == true
        || m["value"] == ""
        || rx!(r"(?i)no information|unknown|无法核实|不清楚").is_match(answer)
    {
        return reject;
    }
    let approx = rx!(r"(?i)\b(?:around|about|roughly|approximately)\b|大约|约")
        .is_match(s(&p["injected"][0], "selectedQuote"));
    let relevant = answer
        .split_inclusive(['。', '.', '，'])
        .filter(|v| v.contains(subject))
        .count()
        > 0;
    for sentence in answer.split_inclusive(['。', '.', '，']) {
        let t = sentence.to_lowercase();
        if relevant && !t.contains(subject) && !subject.is_ascii() {
            continue;
        }
        let values = if m["kind"] == "appointment" {
            frequency(&t).into_iter().collect::<Vec<_>>()
        } else {
            durations(&t, true)
        };
        if values.is_empty() {
            continue;
        }
        if unsure(&t)
            || values.iter().any(|v| m["value"] != *v)
            || approx && rx!(r"exactly|准确|正好").is_match(&t)
            || m["kind"] == "allocation" && period(&t) != s(m, "period")
            || m["kind"] == "total"
                && (!period(&t).is_empty()
                    || t.contains("today")
                    || t.contains(" on your ") && !t.contains(subject))
        {
            return reject;
        }
        excerpt = Some(sentence.trim().chars().take(240).collect::<String>())
    }
    if excerpt.is_none() {
        reject
    } else {
        json!({"answerCoverage":"covered","answerExcerpt":excerpt})
    }
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn bounds_and_units() {
        for n in 1..100 {
            let a = durations(&format!("{n}–{} hours", n + 1), true);
            assert_eq!(
                a,
                durations(&format!("{} to {} minutes", n * 60, n * 60 + 60), true)
            );
            assert_ne!(a, durations(&format!("{n} hours"), true));
        }
        assert_eq!(
            durations("往返一个半小时", true),
            durations("来回90分钟", true)
        );
    }
}

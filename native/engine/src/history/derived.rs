//! Derived values require every operand. Reject same-time disagreement,
//! unrelated units, gaps in attendance and borrowed ages.
use super::*;
fn clean(t: &str) -> String {
    t.trim()
        .trim_start_matches("记住：")
        .trim_end_matches(['.', '?', '？', '。'])
        .trim()
        .replace('’', "'")
        .to_lowercase()
}
fn title(t: &str) -> &str {
    t.trim_matches(['\'', '"', '《', '》'])
        .trim_start_matches("the ")
        .trim_matches(['\'', '"', '《', '》'])
}
fn amount(t: &str) -> Option<u32> {
    let n = number::parse(t.trim())?;
    (n >= 0. && n.fract() == 0. && n <= u32::MAX as f64).then_some(n as u32)
}
fn ordinal(t: &str) -> Option<u32> {
    if let Some(m) = rx!(r"^(\d+)(?:th|st|nd|rd)$").captures(t) {
        return amount(&m[1]);
    }
    let t = t.replace('-', " ");
    let (base, word) = t.rsplit_once(' ').unwrap_or(("", &t));
    let n = match word {
        "first" => 1,
        "second" => 2,
        "third" => 3,
        "fourth" => 4,
        "fifth" => 5,
        "sixth" => 6,
        "seventh" => 7,
        "eighth" => 8,
        "ninth" => 9,
        "tenth" => 10,
        "twelfth" => 12,
        "twentieth" => 20,
        "thirtieth" => 30,
        "fortieth" => 40,
        "fiftieth" => 50,
        "sixtieth" => 60,
        "seventieth" => 70,
        "eightieth" => 80,
        "ninetieth" => 90,
        _ => amount(word.strip_suffix("th")?)?,
    };
    if base.is_empty() {
        return Some(n);
    }
    let b = amount(base)?;
    (b >= 20 && b % 10 == 0 && n < 10).then_some(b + n)
}
fn stamp(f: &Fragment) -> i64 {
    f.v["eventTime"]
        .as_i64()
        .or(f.v["at"].as_i64())
        .unwrap_or(0)
}
#[derive(Default)]
struct Evidence {
    at: Option<i64>,
    values: std::collections::BTreeMap<u32, Value>,
}
impl Evidence {
    fn add(&mut self, n: Option<u32>, f: &Fragment) {
        let Some(n) = n else { return };
        let at = stamp(f);
        if self.at.is_some_and(|a| a > at) {
            return;
        }
        if self.at != Some(at) {
            self.at = Some(at);
            self.values.clear()
        }
        self.values.entry(n).or_insert_with(|| f.hit());
    }
    fn one(&self) -> Option<(u32, Value)> {
        let (&n, row) = self.values.first_key_value()?;
        (self.values.len() == 1).then(|| (n, row.clone()))
    }
}
fn empty(q: &str, action: &str, object: &str) -> Value {
    let mut p = slot(q, vec![]);
    p["declaredCount"] = json!({"action":action,"scope":object,"value":null,"derived":true});
    p["atomicEvidence"] = json!(true);
    p
}
fn found(mut p: Value, n: u32, hits: Vec<Value>, note: String) -> Value {
    p["declaredCount"]["value"] = json!(n.to_string());
    p["found"] = json!(hits.len());
    p["injected"] = json!(hits);
    if !note.is_empty() {
        p["evidenceNote"] = json!(format!("{note}\n"))
    }
    p
}
fn pages(q: &str, book: &str, spans: &[Fragment]) -> Value {
    let book = title(book);
    let p = empty(q, "remaining-pages", book);
    let (mut direct, mut total, mut pos) = (
        Evidence::default(),
        Evidence::default(),
        Evidence::default(),
    );
    for f in spans {
        let t = clean(f.text());
        if unsure(&t) {
            continue;
        }
        if let Some(c) =
            rx!(r"^i (?:still )?have ([\w -]+) pages (?:left|remaining) to read (?:in|of) (.+)$")
                .captures(&t)
            && title(&c[2]) == book
        {
            direct.add(amount(&c[1]), f)
        } else if let Some(c) =
            rx!(r"^《(.+?)》(?:还剩|剩余|还有)(.+?)页(?:没读|未读|需要阅读)$").captures(&t)
            && &c[1] == book
        {
            direct.add(amount(&c[2]), f)
        } else if let Some(c) = rx!(r"^(.+?) has (\d+) pages$").captures(&t)
            && title(&c[1]) == book
        {
            total.add(amount(&c[2]), f)
        } else if let Some(c) =
            rx!(r"^i (?:am|was) (?:currently )?on page (\d+) (?:of|in) (.+)$").captures(&t)
            && title(&c[2]) == book
        {
            pos.add(amount(&c[1]), f)
        }
    }
    if direct.at >= pos.at {
        if let Some((n, h)) = direct.one() {
            return found(p, n, vec![h], String::new());
        }
        return p;
    }
    if let (Some((a, h)), Some((b, k))) = (total.one(), pos.one())
        && let Some(n) = a.checked_sub(b)
    {
        return found(
            p,
            n,
            vec![h, k],
            format!("- [Verified remaining pages] {a} − {b} = {n}"),
        );
    }
    p
}
fn age(q: &str, event: &str, spans: &[Fragment]) -> Value {
    let p = empty(q, "age", event);
    let mut ages = Evidence::default();
    let alternative = event
        .split_once(" gave me ")
        .map(|(giver, item)| format!("{item} {giver} gave me"));
    for f in spans {
        let t = clean(f.text());
        if unsure(&t) {
            continue;
        }
        for head in [Some(event), alternative.as_deref()].into_iter().flatten() {
            let Some(tail) = t.strip_prefix(head) else {
                continue;
            };
            if let Some(c) = rx!(r"^ (?:on|at) my ([a-z\d -]+?) birthday(?: |$)").captures(tail) {
                ages.add(ordinal(&c[1]), f)
            }
            if let Some(c) = rx!(r"^ when i (?:was|turned) ([\w-]+)(?: years old)?$").captures(tail)
            {
                ages.add(amount(&c[1]), f)
            }
        }
    }
    if let Some((n, h)) = ages.one() {
        return found(
            p,
            n,
            vec![h],
            format!("- Verified age at the event: {n} years old."),
        );
    }
    p
}
#[derive(Clone)]
struct Study {
    start: u32,
    end: u32,
    place: String,
    graduated: bool,
    hit: Value,
}
fn education(q: &str, from: &str, degree: &str, spans: &[Fragment]) -> Value {
    let mut p = empty(q, "education", degree);
    p["declaredCount"]["from"] = json!(from);
    let mut total = Evidence::default();
    let mut course = vec![];
    for f in spans {
        let t = clean(f.text());
        if unsure(&t) {
            continue;
        }
        if let Some(c)=rx!(r"^i spent (?:a total of )?([\w -]+) years in (?:formal )?education from (.+?) to the completion of my (.+?) degree$").captures(&t)&&&c[2]==from&&&c[3]==degree{total.add(amount(&c[1]),f)}
        if let Some(c)=rx!(r"^i attended (.+? (?:college|high school|secondary school|university)) from (\d{4}) to (\d{4})$").captures(&t)
 &&let (Some(start),Some(end))=(amount(&c[2]),amount(&c[3]))&&start<end{
 course.push(Study{start,end,place:c[1].into(),graduated:false,hit:f.hit()});
 }
        if let Some(c)=rx!(r"^i graduated with (?:an? )?(.+?) degree from (.+?) in (\d{4}), which took me ([\w -]+) years to complete$").captures(&t)
 && &c[1]==degree&&let (Some(end),Some(duration))=(amount(&c[3]),amount(&c[4]))&&duration>0&&duration<end{
 course.push(Study{start:end-duration,end,place:c[2].into(),graduated:true,hit:f.hit()});
 }
    }
    if let Some((n, h)) = total.one() {
        return found(p, n, vec![h], String::new());
    }
    if total.at.is_some() {
        return p;
    }
    course.sort_by_key(|s| s.start);
    course.dedup_by(|a, b| {
        (a.start, a.end, &a.place, a.graduated) == (b.start, b.end, &b.place, b.graduated)
    });
    let starts: Vec<_> = course.iter().filter(|v| v.place.ends_with(from)).collect();
    let ends: Vec<_> = course.iter().filter(|v| v.graduated).collect();
    let ([start], [end]) = (starts.as_slice(), ends.as_slice()) else {
        return p;
    };
    if start.end > end.start {
        return p;
    }
    let (a, b) = (start.start, end.end);
    course.retain(|v| v.end > a && v.start < b);
    let hits: Vec<_> = course.iter().map(|s| s.hit.clone()).collect();
    if course.windows(2).any(|w| w[0].end != w[1].start) {
        p["hits"] = json!(hits);
        p["found"] = json!(hits.len());
        p["unresolvedCount"] = json!("education");
        return p;
    }
    let durations: Vec<_> = course
        .iter()
        .map(|c| (c.end - c.start).to_string())
        .collect();
    let n = course.last().unwrap().end - course[0].start;
    p["declaredCount"]["periods"] = json!(
        course
            .iter()
            .map(|v| json!({"start":v.start,"end":v.end,"place":v.place,"degree":v.graduated}))
            .collect::<Vec<_>>()
    );
    found(
        p,
        n,
        hits,
        format!(
            "- Verified years of education: {} = {n}",
            durations.join(" + ")
        ),
    )
}
pub(super) fn resolve(q: &str, spans: &[Fragment]) -> Option<Value> {
    let t = clean(q);
    if let Some(c) =
        rx!(r"^how many pages do i have (?:left|remaining) to read (?:in|of) (.+)$").captures(&t)
    {
        return Some(pages(q, &c[1], spans));
    }
    if let Some(c) = rx!(r"^《(.+?)》(?:还剩|还有|剩余)(?:多少|几)页(?:没读|未读)$").captures(&t)
    {
        return Some(pages(q, &c[1], spans));
    }
    if let Some(event) = t.strip_prefix("how old was i when ") {
        return Some(age(q, event, spans));
    }
    if t.starts_with("how old will ") {
        return Some(empty(q, "age", ""));
    }
    let c=rx!(r"^how many years in total did i spend in formal education from (.+?) to the completion of my (.+?) degree$").captures(&t)?;
    Some(education(q, &c[1], &c[2], spans))
}

pub(crate) fn agrees(p: &Value, raw: &str) -> bool {
    let t = clean(raw);
    let Some(n) = amount(s(p, "value")) else {
        return false;
    };
    if unsure(&t) {
        return false;
    }
    let scope = s(p, "scope");
    match s(p, "action") {
        "remaining-pages" => {
            if rx!(r"已经读|读了|摘要|已读|summariz|translate|already read").is_match(&t) {
                return false;
            }
            for c in rx!(r"(?:《([^》]+)》|在([a-z][a-z0-9 \-]+)中|(?:read |remaining |left )(?:of|in) (.+)$)").captures_iter(&t){
 if !c.iter().skip(1).flatten().all(|m|title(m.as_str())==scope){return false}
 }
            let mut found = false;
            for m in number::lexer().find_iter(&t) {
                if !rx!(r"^\s*(?:pages?|页)").is_match(&t[m.end()..]) {
                    continue;
                }
                if amount(m.as_str()) != Some(n) {
                    return false;
                }
                found = true;
            }
            found && rx!(r"(?:pages? (?:remain|left)|还剩|还有|剩余|未读|没读)").is_match(&t)
        }
        "age" => {
            let Some(c) =
                rx!(r"^(?:you were |i was )?([\w-]+) years old(?: when (.+))?$").captures(&t)
            else {
                return false;
            };
            amount(&c[1]) == Some(n)
                && c.get(2).is_none_or(|m| {
                    m.as_str()
                        .replace("your ", "my ")
                        .replace("gave you", "gave me")
                        == scope
                })
        }
        "education" => {
            let stage = p["periods"].as_array();
            if let Some(c) =
                rx!(r"from (.+?) to the completion of (?:my|your) (.+?) degree").captures(&t)
                && (!c[1].ends_with(s(p, "from")) || &c[2] != scope)
            {
                return false;
            }
            for c in rx!(r"([\w'-]+) degree").captures_iter(&t) {
                if !scope.ends_with(&c[1]) {
                    return false;
                }
            }
            if let Some(steps) = stage {
                let mut covered = false;
                for sent in t
                    .split(['.', ';', '\n'])
                    .map(str::trim)
                    .filter(|x| !x.is_empty())
                {
                    if let Some(c) = rx!(r"attended (.+?) from (\d{4}) to (\d{4})").captures(sent) {
                        if !steps.iter().any(|step| {
                            step["place"] == c[1]
                                && step["start"] == amount(&c[2]).unwrap_or(0)
                                && step["end"] == amount(&c[3]).unwrap_or(0)
                                && rx!(r"(\d+) years").captures(sent).is_none_or(|m| {
                                    amount(&m[1])
                                        == Some(
                                            amount(&c[3])
                                                .unwrap()
                                                .saturating_sub(amount(&c[2]).unwrap()),
                                        )
                                })
                        }) {
                            return false;
                        }
                        continue;
                    }
                    if sent.contains("completed")
                        && sent.contains("degree")
                        && sent.contains("took")
                    {
                        let Some(deg) = steps.last() else {
                            return false;
                        };
                        if !sent.contains(s(deg, "place"))
                            || !sent.contains(&deg["end"].to_string())
                            || !sent.contains(&format!(
                                "{} years",
                                deg["end"]
                                    .as_u64()
                                    .unwrap_or(0)
                                    .saturating_sub(deg["start"].as_u64().unwrap_or(0))
                            ))
                        {
                            return false;
                        }
                        continue;
                    }
                    let value = if let Some((lhs, rhs)) = sent.split_once('=') {
                        let values = rx!(r"\b\d+\b")
                            .find_iter(lhs)
                            .map(|m| amount(m.as_str()).unwrap_or(0) as u64)
                            .collect::<Vec<_>>();
                        if values.len() != steps.len()
                            || !lhs.contains('+')
                            || values.iter().zip(steps).any(|(n, s)| {
                                *n != s["end"]
                                    .as_u64()
                                    .unwrap_or(0)
                                    .saturating_sub(s["start"].as_u64().unwrap_or(0))
                            })
                        {
                            return false;
                        }
                        rhs
                    } else {
                        sent
                    };
                    for c in rx!(r"(\d+) years").captures_iter(value) {
                        if amount(&c[1]) != Some(n) {
                            return false;
                        }
                        covered = true
                    }
                }
                covered
            } else {
                let values = rx!(r"(\d+) years").captures_iter(&t).collect::<Vec<_>>();
                !values.is_empty() && values.iter().all(|c| amount(&c[1]) == Some(n))
            }
        }
        _ => false,
    }
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn cannot_splice_titles_positions_or_different_dates() {
        for title in ["orchard", "west lake", "delta atlas"] {
            for last in [19, 48, 99, 100, 101] {
                let rows = [
                    json!({"text":format!("The {title} has 100 pages."),"at":1}),
                    json!({"text":format!("I am on page {last} of the {title}."),"at":5}),
                    json!({"text":format!("I was on page 11 of the {title}."),"at":4}),
                    json!({"text":format!("The {title} supplement has 150 pages."),"at":8}),
                ];
                let p = pages("question", title, &fragments(&rows));
                if last > 100 {
                    assert!(p["declaredCount"]["value"].is_null())
                } else {
                    assert_eq!(p["declaredCount"]["value"], (100 - last).to_string())
                }
                assert!(
                    pages("question", title, &fragments(&rows[1..]))["declaredCount"]["value"]
                        .is_null()
                );
            }
        }
    }
}

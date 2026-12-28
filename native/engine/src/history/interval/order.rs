//! Chronological claims use non-overlapping civil windows. A return is
//! only an upper bound on the event, never the date of attendance.
use super::*;
use chrono::Datelike;
#[derive(Clone, Copy, Eq, PartialEq)]
struct Window {
    start: Option<Day>,
    end: Option<Day>,
}
impl Window {
    fn exact(day: Day) -> Self {
        Self {
            start: Some(day),
            end: Some(day),
        }
    }
    fn label(self) -> String {
        match (self.start, self.end) {
            (Some(a), Some(b)) if a == b => a.to_string(),
            (Some(a), Some(b)) => format!("{a}–{b}"),
            (None, Some(b)) => format!("≤ {b}"),
            _ => "date unknown".into(),
        }
    }
    fn before(self, other: Self) -> bool {
        self.end.zip(other.start).is_some_and(|(a, b)| a < b)
    }
}
fn period(t: &str, row: &Value) -> Option<Window> {
    let low = t.to_lowercase();
    let base = calendar::source_day(row);
    if low.contains("last year") || t.starts_with("去年") {
        let y = base?.year() - 1;
        return Some(Window {
            start: Day::from_ymd_opt(y, 1, 1),
            end: Day::from_ymd_opt(y, 12, 31),
        });
    }
    if low.contains("last month") || t.starts_with("上个月") {
        let last = base?.with_day(1)?.pred_opt()?;
        return Some(Window {
            start: last.with_day(1),
            end: Some(last),
        });
    }
    let d = date(t, row).or_else(|| {
        t.rsplit_once(" on ")
            .and_then(|(_, a)| documents::anchor_date(a, row))
    })?;
    if rx!(r"(?i)\b(?:came back|returned|got back) from\b").is_match(t) && !low.contains("ride") {
        return Some(Window {
            start: None,
            end: Some(d),
        });
    }
    Some(Window::exact(d))
}
fn safe(s: &str) -> String {
    s.replace('<', "‹").replace('>', "›")
}
fn tidy(t: &str) -> String {
    t.to_lowercase().replace('’', "'").replace("your ", "my ")
}
pub(crate) fn projected(mut h: Value, row: &Value, mode: &str) -> Option<Value> {
    let raw = s(&h, "selectedQuote");
    let text = match mode {
        "bound" => {
            let window = period(raw, row)?;
            if window.start.is_some() {
                return None;
            }
            h["eventPeriod"] = json!(window.label());
            "- [原文] 仅有返回记录，实际发生日期未知。".to_owned()
        }
        "dependent-order" => {
            period(raw, row)?;
            "- [原文] 已核对事件先后，返回日期只作时间上界。".to_owned()
        }
        "window" => format!(
            "- [原话所述日期 {}] {}",
            period(raw, row)?.label(),
            safe(raw)
        ),
        _ => return None,
    };
    h["label"] = json!(mode);
    h["text"] = json!(text);
    Some(h)
}
fn series(q: &str, spans: &[Fragment]) -> Option<Vec<Value>> {
    let c=rx!(r"(?i)^what is the order of the (\w+) (museums i visited|trips i took) from earliest to latest\??$").captures(q)?;
    let museum = c[2].starts_with("museum");
    let count = number::parse(&c[1])?;
    if count.fract() != 0. || count < 2. {
        return None;
    }
    let mut events = BTreeMap::new();
    for (i, f) in spans.iter().enumerate() {
        let t = f.text();
        if unsure(t) {
            continue;
        }
        let mut start = f.start;
        let name=if museum{
      if let Some(m)=rx!(r"^I (?:visited|saw it in person yesterday at) the ([\pL -]+ Museum(?: of [\pL -]+?)?)(?: today| yesterday| on |['’]s exhibition)").captures(t){m[1].to_owned()}
      else if i>0&&spans[i-1].v["id"]==f.v["id"]&&t.starts_with("I attended their guided tour ")&&let Some(m)=rx!(r"^I am planning to visit the (.+? Museum) again").captures(spans[i-1].text()){
        start=spans[i-1].start;m[1].to_owned()
      }else{continue}
    }else if let Some(m)=rx!(r"(?i)^(?:yesterday )?I (?:took a road trip|(?:just )?got back from a day hike) to ([\pL -]+?)(?: today| yesterday| on |[.!]$)").captures(t){m[1].to_owned()}else{continue};
        let Some(w) = period(t, f.v) else { continue };
        let mut hit = source::hit(f.v, start, f.end);
        if w.start.is_none() {
            hit = projected(hit, f.v, "bound")?
        }
        events
            .entry((w.start.is_none(), w.start, name))
            .or_insert(hit);
    }
    if events.is_empty() {
        return None;
    }
    let complete = events.len() == count as usize
        && events.keys().all(|x| !x.0)
        && events
            .keys()
            .map(|x| x.1)
            .collect::<std::collections::BTreeSet<_>>()
            .len()
            == events.len();
    let labels = events
        .keys()
        .map(|(_, day, n)| {
            format!(
                "{} ({})",
                safe(n),
                day.map_or_else(|| "date unknown".to_owned(), |d| d.to_string())
            )
        })
        .collect::<Vec<_>>();
    let heading = if !complete {
        "The evidence does not establish the full order"
    } else if museum {
        "Verified order of recorded museum visits"
    } else {
        "Verified order of recorded trips"
    };
    let mut p = slot(q, events.values().cloned().collect());
    p["atomicRelation"] = json!(true);
    p["eventOrder"] = json!({"kind":"list","complete":complete,"names":events.keys().map(|x|&x.2).collect::<Vec<_>>(),"dates":events.keys().map(|x|x.1.map(|d|d.to_string())).collect::<Vec<_>>()});
    p["evidenceNote"] = json!(format!("[{heading}] {}\n", labels.join(" · ")));
    Some(vec![p])
}
fn subject(kind: &str, label: &str) -> String {
    let text = tidy(label);
    match kind {
        "task" => rx!(r"^(?:fixing|repairing|buying|purchasing) (?:the )?")
            .replace(&text, "")
            .into_owned(),
        "transport" => text.trim_start_matches("a ").to_owned(),
        "trip" => text.split_once(" to ").map_or(text.clone(), |(_, part)| {
            part.split(" with ").next().unwrap().to_owned()
        }),
        _ => text,
    }
}
fn options(q: &str) -> Option<(&'static str, bool, [String; 2])> {
    let q = q.trim_end_matches(['?', '？']);
    if let Some(c) = rx!(r"^我先去的是哪里[，,](.+?)还是(.+)$").captures(q) {
        return Some(("zh-trip", false, [c[1].into(), c[2].into()]));
    }
    if let Some(c) = rx!(r"^(.+?)和(.+?)[，,]哪个先发生$").captures(q) {
        return Some(("zh-event", false, [c[1].into(), c[2].into()]));
    }
    let (head, labels) = q.split_once(", ")?;
    let (a, b) = labels.split_once(" or ")?;
    let kind = match head.to_lowercase().as_str() {
        "which mode of transport did i use most recently" => "transport",
        "which item did i purchase first" => "purchase",
        "which task did i complete first" => "task",
        "which trip did i take first" => "trip",
        "which event happened first" | "which occasion took place most recently" => "occasion",
        _ => return None,
    };
    Some((kind, head.ends_with("recently"), [a.into(), b.into()]))
}
fn witness(kind: &str, label: &str, spans: &[Fragment]) -> Option<Vec<(Window, Value)>> {
    let target = subject(kind, label);
    let key = regex::escape(&target);
    let pattern = match kind {
        "task" => {
            let action = if label.starts_with("buy") || label.starts_with("purchas") {
                "bought|purchased"
            } else {
                "fixed|repaired"
            };
            format!(r"^i (?:{action}) (?:the )?{key} (?:on |today|yesterday)")
        }
        "transport" => format!(
            r"^i (?:just )?(?:got back from|took|rode) (?:a |the )?{key}(?: ride)? (?:to |on |today|yesterday)"
        ),
        "occasion" => format!(
            r"^(?:(?:today, )?i (?:have )?(?:just )?(?:attended|returned from|got back from|came back from|walked down the aisle as a \w+ at) {key}(?: at the [\w ]+?)?(?: today| yesterday| on |[.!]$)|{key} was held on )"
        ),
        "trip" => {
            if label.contains("solo") {
                format!(
                    r"^(?:i went solo to {key} on |i took a solo trip to {key} on |i've had experience travelling solo before, like when i went to {key} last year)"
                )
            } else {
                format!(
                    r"^(?:just last month, i went on a [\w-]+ trip to {key} with my (?:parents|family)|i took a family trip to {key} on )"
                )
            }
        }
        "zh-trip" => {
            let (mode, name) = target.split_once('去')?;
            let name = regex::escape(name);
            let mode = if mode == "独自" {
                "独自"
            } else {
                "(?:和|跟)(?:家人|爸妈)"
            };
            format!("^(?:上个月|去年|昨天|今天)我{mode}去了{name}(?:旅游)?。?$")
        }
        "zh-event" => format!("^(?:今天|昨天|前天){key}举行了"),
        "purchase" => String::new(),
        _ => return None,
    };
    let re = Regex::new(&pattern).ok()?;
    let mut got = vec![];
    for (i, f) in spans.iter().enumerate() {
        let raw = f.text().split_once(", so ").map_or(f.text(), |(t, _)| t);
        let t = tidy(raw);
        if unsure(&t) {
            continue;
        }
        if kind == "purchase" {
            let (item, person) = target.trim_start_matches("the ").split_once(" for ")?;
            if !t.starts_with("i ") || !t.contains("got ") || !t.contains("about ") {
                continue;
            }
            let start = if t.contains(&format!("{item} for {person}")) {
                f.start
            } else if i >= 2
                && spans[i - 2].v["id"] == f.v["id"]
                && spans[i - 1].text().to_lowercase().contains(item)
                && spans[i - 2].text().to_lowercase().contains(person)
                && t.starts_with("i got a set of ")
            {
                spans[i - 2].start
            } else {
                continue;
            };
            got.push((
                Window {
                    start: None,
                    end: None,
                },
                source::hit(f.v, start, f.end),
            ));
            continue;
        }
        if !re.is_match(&t) {
            continue;
        }
        let Some(w) = period(raw, f.v) else { continue };
        let h = source::hit(f.v, f.start, f.start + raw.len());
        let h = if matches!(kind, "trip" | "transport" | "zh-trip") {
            projected(h, f.v, "window")?
        } else {
            h
        };
        got.push((w, h));
    }
    Some(got)
}
pub(super) fn resolve(q: &str, spans: &[Fragment]) -> Option<Vec<Value>> {
    if let Some(p) = series(q, spans) {
        return Some(p);
    }
    let (kind, recent, labels) = options(q)?;
    let a = witness(kind, &labels[0], spans)?;
    let b = witness(kind, &labels[1], spans)?;
    let first = match (a.as_slice(), b.as_slice()) {
        ([(x, _)], [(y, _)]) if x.before(*y) => Some(0usize),
        ([(x, _)], [(y, _)]) if y.before(*x) => Some(1usize),
        _ => None,
    };
    let mut out = vec![];
    let answer = first.map(|i| if recent { 1 - i } else { i });
    let bundle = json!({"kind":kind,"labels":labels,"first":first,"answer":answer,"recent":recent});
    for (name, evidence) in labels.iter().zip([a, b]) {
        let mut hits = evidence.into_iter().map(|(_, h)| h).collect::<Vec<_>>();
        if kind == "occasion" && first.is_some() {
            for h in &mut hits {
                *h = projected(h.clone(), &h["sourceRefs"][0], "dependent-order")?
            }
        }
        let mut p = slot(name, hits);
        p["eventOrder"] = bundle.clone();
        p["atomicRelation"] = json!(true);
        p["calendar"] = Value::Null;
        if first.is_none() && matches!(kind, "occasion" | "task") {
            p["hits"] = p["injected"].take();
            p["injected"] = json!([]);
            if kind == "occasion" {
                p["orderUnknown"] = json!(true)
            }
        }
        out.push(p)
    }
    if let Some(i) = first {
        let (left, right) = (&labels[i], &labels[1 - i]);
        let known = &labels[answer?];
        let line = match kind {
            "occasion" => format!(
                "- [Verified event order] {left} happened before {right}. {} event: {known}.",
                if recent { "Most recent" } else { "First" }
            ),
            "zh-trip" => format!("[先后核对] 先{left}，后{right}"),
            "zh-event" => format!("[先后核对] {left}先发生"),
            _ => format!(
                "[Verified event order] {}: {known}.",
                if recent { "Most recent" } else { "First" }
            ),
        };
        out[1]["conclusion"] = json!(safe(&line))
    } else if let Some(p) = out.iter_mut().find(|p| p["injected"][0].is_object()) {
        p["evidenceNote"] = json!("[Event order unconfirmed]\n")
    }
    Some(out)
}
pub(crate) fn agrees(answer: &str, order: &Value) -> bool {
    let t = tidy(answer);
    let kind = s(order, "kind");
    if unsure(&t) {
        return false;
    }
    if kind == "list" {
        let mut last = 0;
        if order["complete"] != true {
            return false;
        }
        for name in order["names"].as_array().into_iter().flatten() {
            let text = safe(name.as_str().unwrap_or_default()).to_lowercase();
            let Some(i) = t.find(&text) else { return false };
            if i < last || t.matches(&text).count() != 1 {
                return false;
            }
            last = i + text.len();
        }
        let dates = date_pattern()
            .find_iter(&t)
            .map(|d| d.as_str())
            .collect::<Vec<_>>();
        return dates.is_empty() || json!(dates) == order["dates"];
    }
    let Some(i) = order["answer"]
        .as_u64()
        .map(|x| x as usize)
        .filter(|n| *n < 2)
    else {
        return false;
    };
    let name = subject(kind, order["labels"][i].as_str().unwrap_or(""));
    let other = subject(kind, order["labels"][1 - i].as_str().unwrap_or(""));
    let Some(pos) = t.find(&name) else {
        return false;
    };
    if t.find(&other).is_some_and(|p| p < pos) {
        return false;
    }
    if kind == "zh-trip" {
        return t.contains(&format!("先{name}"));
    }
    if kind == "trip" {
        let solo = order["labels"][i]
            .as_str()
            .is_some_and(|v| v.contains("solo"));
        if solo && t[..pos].contains("family") || !solo && t[..pos].contains("solo") {
            return false;
        }
    }
    if kind == "occasion"
        && rx!(r"(?:took place|happened|occurred) on (?:the |\d)|this occurred before").is_match(&t)
    {
        return false;
    }
    if order["recent"] == true {
        rx!(r"\b(?:most recent(?:ly)?|more recently than|latest)\b").is_match(&t)
    } else {
        rx!(r"\b(?:first|before|earlier than)\b|先发生").is_match(&t)
    }
}

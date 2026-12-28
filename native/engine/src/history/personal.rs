use super::*;
pub(super) fn canonical(t: &str) -> String {
    let text = t.to_lowercase().replace('’', "'");
    let text = rx!(r"\b(dad|daddy|papa)\b").replace_all(&text, "father");
    let text = rx!(r"\b(mom|mum|mommy)\b").replace_all(&text, "mother");
    let text = rx!(r"\b(?:bachelor(?:'s)?(?: degree)?|undergraduate(?: degree)?|undergrad)\b")
        .replace_all(&text, "undergrad");
    let text =
        rx!(r"\b(?:master(?:'s)?(?: degree)?|graduate degree)\b").replace_all(&text, "master");
    let text = rx!(r"\bcs\b").replace_all(&text, "computer science");
    norm(&text)
}
fn unique(q: &str, spans: &[Fragment], key: impl Fn(&str) -> Option<String>) -> Vec<Value> {
    let mut values = HashMap::new();
    for span in spans {
        let t = canonical(span.text());
        if unsure(&t)
            || rx!(r"\b(?:novel|fiction|planning|wish|considering|going to|would like)\b")
                .is_match(&t)
        {
            continue;
        }
        if let Some(value) = key(&t) {
            values.entry(value).or_insert_with(|| span.hit());
        }
    }
    if values.len() != 1 {
        return vec![slot(q, vec![])];
    }
    let (value, hit) = values.into_iter().next().unwrap();
    let mut p = slot(q, vec![hit]);
    p["proofValue"] = json!(value);
    vec![p]
}
fn gift(q: &str, question: &str, spans: &[Fragment]) -> Option<Vec<Value>> {
    let received=rx!(r"^what did my (.+?) (?:give|gave|buy|get) (?:to )?me (?:as a |for my )?(\w+) (?:gift|present)").captures(question);
    let inverse = rx!(r"^what (\w+) (?:gift|present) did i (?:get|receive) from my (.+?)$")
        .captures(question);
    let given = rx!(r"^what did i (?:buy|get|give) for my (.+?)'s (\w+)(?: gift| present)?$")
        .captures(question);
    let (person, occasion, to_me) = if let Some(c) = received {
        (c[1].to_owned(), c[2].to_owned(), true)
    } else if let Some(c) = inverse {
        (c[2].to_owned(), c[1].to_owned(), true)
    } else if let Some(c) = given {
        (c[1].to_owned(), c[2].to_owned(), false)
    } else {
        return None;
    };
    let p = regex::escape(&person);
    let o = regex::escape(&occasion);
    let patterns = if to_me {
        vec![
            format!(
                r"^my {p} (?:gave|bought|got|sent) me (.+?) (?:for my {o}|as a {o} (?:gift|present))\b"
            ),
            format!(
                r"^i (?:actually )?(?:received|got) (.+?) as a {o} (?:gift|present) from my {p}\b"
            ),
            format!(r"^i (?:received|got) (.+?) from my {p} for my {o}\b"),
        ]
    } else {
        vec![
            format!(r"^for my {p}'s {o},? i (?:got|bought|gave) (?:him|her|them) (.+?)[.!]?$"),
            format!(r"^i (?:bought|got|gave) (.+?) for my {p}'s {o}\b"),
            format!(r"^i (?:bought|got|gave) my {p} (.+?) for (?:his|her|their) {o}\b"),
        ]
    };
    let patterns = patterns
        .into_iter()
        .map(|r| Regex::new(&r).ok())
        .collect::<Option<Vec<_>>>()?;
    Some(unique(q, spans, |t| {
        let item = patterns
            .iter()
            .find_map(|re| re.captures(t).map(|c| c[1].to_string()))?;
        if rx!(r"\b(?:gifts?|presents?|something|things?|stuff)\b").is_match(&item) {
            None
        } else {
            Some(item)
        }
    }))
}
pub(super) fn lookup(q: &str, spans: &[Fragment]) -> Option<Vec<Value>> {
    let norm = canonical(q);
    let question = norm.trim_end_matches(['?', '？', '.']);
    if let Some(c) = rx!(
        r"^where did i (?:complete|finish|earn|get) my (undergrad|master|phd|doctorate) in (.+)$"
    )
    .captures(question)
    {
        let re=Regex::new(&format!(r"^i (?:completed|finished|earned|got) my {} in {} (?:at|from) ([a-z][a-z .'-]+?)(?:[.!]|$)",regex::escape(&c[1]),regex::escape(&c[2]))).ok()?;
        return Some(unique(q, spans, |t| {
            re.captures(t).map(|c| c[1].to_owned())
        }));
    }
    if let Some(c)=rx!(r"^what (?:health issue|condition|illness|disease) did i (?:initially |originally )?think was (?:just )?(.+)$").captures(question){
        let re=Regex::new(&format!(r"^i (?:recently )?(?:had|developed|caught) ([^,]+), which i (?:initially |originally )?thought was (?:just )?{}[.!]?$",regex::escape(&c[1]))).ok()?;
        return Some(unique(q,spans,|t|re.captures(t).map(|c|c[1].to_owned())))
    }
    gift(q, question, spans)
}
// Resolve a pronoun only across consecutive, unambiguous statements of one
// source. A filtered intervening sentence breaks the link, even in one turn.
pub(super) fn adjacent(q: &str, spans: &[Fragment]) -> Option<Vec<Value>> {
    let device =
        rx!(r"(?i)^what size is my (?:new )?(.+? (?:TV|monitor|display|screen|laptop))\s*[?？]?$")
            .captures(q);
    let snapshot = rx!(r"^([\p{Han}a-zA-Z0-9_-]+?(?:快照|备份|归档|任务))").captures(q);
    let subject = &device.as_ref().or(snapshot.as_ref())?[1];
    let base = subject.to_lowercase();
    let mut matches = Vec::new();
    for pair in spans.windows(2) {
        let (left, right) = (pair[0], pair[1]);
        if !std::ptr::eq(left.v, right.v)
            || !s(left.v, "text")[left.end..right.start].trim().is_empty()
        {
            continue;
        }
        let first = left.text().to_lowercase();
        let second = right.text();
        if !first.contains(&base)
            || unsure(&first)
            || unsure(second)
            || rx!(r"(?i)(?:\band\b|\bor\b|和|以及|、|还有|与|同时|另外|讨论过)").is_match(&first)
            || rx!(r"(?i)\bused to\b|以前|过去|试算").is_match(second)
        {
            continue;
        }
        if device.is_some() {
            if !rx!(r"(?i)^its? .*\b\d+(?:\.\d+)?[ -]?(?:inch(?:es)?|cm)\b").is_match(second) {
                continue;
            }
        } else if !rx!(r"^(?:它|该快照|该备份|这个快照|该任务)").is_match(second) {
            continue;
        }
        let mut h = source::hit(left.v, left.start, right.end);
        if device.is_some() {
            h["verified"] = json!(false)
        }
        matches.push(h)
    }
    if matches.is_empty() {
        return None;
    }
    let mut result = vec![];
    for part in q
        .split(['，', '？', '、', '；', '?'])
        .map(str::trim)
        .filter(|p| !p.is_empty())
    {
        let predicate = if part.contains("几点") {
            rx!(r"\d{1,2}(?:点|时|[:：]\d\d)")
        } else if part.contains("保留") {
            rx!(r"保留\s*\d+\s*(?:天|日|周|月|年)")
        } else if part.contains("为什么") {
            rx!(r"(?:因为|由于|原因是).+")
        } else if device.is_some() {
            rx!(r"(?i)\d.+(?:inch|cm)")
        } else {
            return None;
        };
        if !part.contains(subject) && rx!(r"(?:快照|备份|归档|任务)").is_match(part) {
            return None;
        }
        let found: Vec<_> = matches
            .iter()
            .filter(|h| predicate.is_match(s(h, "selectedQuote")))
            .cloned()
            .collect();
        result.push(slot(part, if found.len() == 1 { found } else { vec![] }));
    }
    Some(result)
}

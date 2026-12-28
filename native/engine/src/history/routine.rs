//! Distinguish changes in a routine from future plans, other participants,
//! venues mentioned in passing and similarly named activities.
use super::*;
fn cycle(t: &str) -> Option<&'static str> {
    if rx!(r"(?i)\b(?:every other week|every two weeks|fortnightly)\b|隔周|两周一次").is_match(t)
    {
        Some("fortnightly")
    } else if rx!(r"(?i)\b(?:twice a week|two times a week)\b|每周两次").is_match(t) {
        Some("twice-weekly")
    } else if rx!(r"(?i)\b(?:weekly|every week|once a week)\b|每周|一周一次").is_match(t) {
        Some("weekly")
    } else if rx!(r"(?i)\b(?:daily|every day|once a day)\b|每天").is_match(t) {
        Some("daily")
    } else {
        None
    }
}
pub(super) fn resolve(q: &str, spans: &[Fragment]) -> Option<Vec<Value>> {
    let en=rx!(r"(?i)^how often do i play (.+?) with my friends at (.+?) previously\?\s*how often do i play now\??$").captures(q);
    let (activity, where_, zh) = if let Some(m) = en {
        (m[1].to_lowercase(), m[2].to_lowercase(), false)
    } else if let Some(m) = rx!(r"^我以前和朋友在(.+?)多久打一次(.+?)？现在呢[？?]?$").captures(q)
    {
        (m[2].to_owned(), m[1].to_owned(), true)
    } else {
        return None;
    };
    let mut past = None;
    let mut current = None;
    let mut unconfirmed = None;
    let phrase = format!("play {activity} with my friends at {where_}");
    let zh_phrase = format!("和朋友在{where_}打一次{activity}");
    for f in spans {
        let raw = f.text();
        let t = raw.to_lowercase();
        if zh {
            if let Some((left, right)) = raw.split_once('，')
                && left.starts_with("我以前")
                && left.ends_with(&zh_phrase)
                && right.starts_with("现在")
                && !unsure(raw)
            {
                let n = f.start + left.len();
                past = Some((source::hit(f.v, f.start, n), cycle(left)?));
                current = Some((source::hit(f.v, n + '，'.len_utf8(), f.end), cycle(right)?));
            }
        } else if let Some((left, right)) = t.split_once(", but now ")
            && left.starts_with(&format!("i used to {phrase} "))
            && right.starts_with(&format!("i {phrase} "))
            && !unsure(&t)
        {
            let split = raw.find(", but ")?;
            past = Some((source::hit(f.v, f.start, f.start + split), cycle(left)?));
            current = Some((source::hit(f.v, f.start + split + 6, f.end), cycle(right)?))
        } else if t.contains(&format!("my own weekly {activity} sessions with friends"))
            && !unsure(&t)
        {
            let mut h = f.hit();
            h["verified"] = json!(false);
            unconfirmed = Some((h, "weekly"))
        } else if t.contains(&phrase)
            && let Some((_, claim)) = t.split_once("like we do ")
            && !unsure(claim)
        {
            current = Some((f.hit(), cycle(claim)?))
        }
    }
    let items = [past.or(unconfirmed), current];
    let mut out = vec![];
    for (i, item) in items.into_iter().enumerate() {
        let period = if i == 0 { "earlier" } else { "current" };
        let label = if zh {
            if i == 0 { "以前" } else { "现在" }
        } else if i == 0 {
            "Earlier frequency"
        } else {
            "Current frequency"
        };
        let mut p = slot(label, vec![]);
        p["detail"] = json!("frequency");
        p["atomicRelation"] = json!(true);
        if let Some((h, frequency)) = item {
            let comment = if h["verified"] == true {
                format!("{label} · ")
            } else {
                "Earlier venue is unconfirmed. Earlier frequency at the requested venue is unknown.\n".into()
            };
            p["evidenceNote"] = json!(comment);
            p["found"] = json!(1);
            p["timeMeasure"] = json!({"kind":"routine","period":period,"value":frequency,"scope":{"activity":activity,"venue":where_}});
            p["injected"] = json!([h]);
        }
        out.push(p)
    }
    Some(out)
}
pub(super) fn agrees(m: &Value, answer: &str) -> bool {
    let mut found = false;
    for t in answer.to_lowercase().split(['.', '。', '，', ';', '；']) {
        let current = rx!(r"\b(?:now|current|currently)\b|现在|目前").is_match(t);
        let previous = rx!(r"\b(?:previously|earlier|before|used to)\b|原来|以前|过去").is_match(t);
        if current == previous || current != (m["period"] == "current") {
            continue;
        }
        if unsure(t) || cycle(t) != m["value"].as_str() {
            return false;
        }
        found = true
    }
    found
}

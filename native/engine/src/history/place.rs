//! An action and a venue may be in different conversations. Join on a
//! complete asserted event, never on shared words or a prefix of its name.
use super::*;
pub(super) fn resolve(
    db: &Connection,
    key: &str,
    q: &str,
    at: i64,
    spans: &[Fragment],
) -> Result<Option<Vec<Value>>> {
    let (kind,object,action,zh)=if let Some(c)=rx!(r"(?i)^at which (university|campus|school|college|venue) did I (display|present|show|test|demonstrate|exhibit) (.+?)\??$").captures(q) {
        let action=match c[2].to_ascii_lowercase().as_str(){"test"=>"tested","demonstrate"=>"demonstrated",_=>"(?:displayed|presented|showed|exhibited)"};
        (c[1].to_lowercase(),c[3].to_string(),action,false)
    } else if let Some(c)=rx!(r"^我在哪(?:所|个)(大学|学校|校区|会场)(展示|测试|演示)了(.+?)[?？]?$").captures(q) {
        (c[1].to_owned(),c[3].to_owned(),c.get(2).unwrap().as_str(),true)
    } else {return Ok(None)};
    let object_re = regex::escape(&object);
    let act = Regex::new(&if zh {
        format!(r"^我在(.+?)上{action}了{object_re}。?$")
    } else {
        format!(r"(?i)^I {action} {object_re} at (.+?)[.!]?$")
    })?;
    let place = Regex::new(&if zh {
        format!(r"^(.+?)在([\p{{Han}}]+{kind})(?:举行|举办)了?。?$")
    } else {
        format!(
            r"(?i)^(?:I attended (.+?) at|(.+?) (?:took place|was held) at) ([\p{{L}}' .-]+ {kind})[.!]?$"
        )
    })?;
    let direct = Regex::new(&if zh {
        format!(r"^我在[\p{{Han}}]+{kind}{action}了{object_re}。?$")
    } else {
        format!(
            r"(?i)^(?:{object_re} was {action}|I {action} {object_re}) (?:at|inside|on|in) [\p{{L}}' .-]+ {kind}[.!]?$"
        )
    })?;
    let mut records = vec![];
    let mut live = vec![];
    for v in binding::live(
        db,
        key,
        object.split_once(' ').map_or(object.as_str(), |x| x.1),
        at,
    )? {
        let t = s(&v, "content").trim();
        if unsure(t) {
            continue;
        }
        if direct.is_match(t) {
            live.push(binding::record_hit(&v))
        } else if act.is_match(t) {
            let mut h = binding::record_hit(&v);
            h["verified"] = json!(false);
            records.push(h)
        }
    }
    if !live.is_empty() {
        for h in &mut live {
            h["verified"] = json!(false)
        }
        return Ok(Some(vec![slot(q, live)]));
    }
    let mut first_hand = vec![];
    let mut events = HashMap::new();
    let mut locations = vec![];
    for f in spans {
        let text = f.text();
        if unsure(text)
            || rx!(r"(?i)\b(?:supposed|apparently|heard|claimed|rumoured|may have)\b|听说|原定")
                .is_match(text)
        {
            continue;
        }
        if direct.is_match(text) {
            first_hand.push(f.hit());
            continue;
        }
        if let Some(c) = act.captures(text) {
            events.entry(c[1].to_lowercase()).or_insert_with(|| f.hit());
        }
        if let Some(c) = place.captures(text) {
            let n = c.len() - 1;
            let event = c
                .get(1)
                .or_else(|| c.get(2))
                .unwrap()
                .as_str()
                .to_lowercase();
            locations.push((event, c[n].to_owned(), f.hit()))
        }
    }
    if first_hand.len() == 1 && events.is_empty() {
        return Ok(Some(vec![slot(q, first_hand)]));
    }
    let fallback = Some(vec![slot(q, records)]);
    if events.len() != 1 {
        return Ok(fallback);
    }
    let (event, first) = events.into_iter().next().unwrap();
    let mut found = HashMap::new();
    for (_, name, h) in locations.into_iter().filter(|(e, ..)| *e == event) {
        if rx!(r"(?i)\b(?:and|or|at)\b|和|以及|或").is_match(&name) {
            return Ok(fallback);
        }
        found.entry(name).or_insert(h);
    }
    if found.len() != 1 {
        return Ok(fallback);
    }
    let (name, last) = found.into_iter().next().unwrap();
    let mut p = slot(q, vec![first, last]);
    p["eventLocation"] = json!({"name":name,"kind":kind});
    p["atomicRelation"] = json!(true);
    Ok(Some(vec![p]))
}
pub(super) fn agrees(v: &Value, answer: &str) -> bool {
    let name = s(v, "name").to_lowercase();
    let answer = answer.to_lowercase();
    let kind = s(v, "kind");
    !name.is_empty()
        && !unsure(&answer)
        && answer.contains(&name)
        && !rx!(r"(?i)\b(?:perhaps|actually|possibly|or)\b|也许|或者|不确定").is_match(&answer)
        && !answer.replace(&name, "").contains(kind)
}

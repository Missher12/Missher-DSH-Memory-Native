use super::*;
fn plan(q: &str) -> Option<(String, String, bool, bool)> {
    let q = q.trim().trim_end_matches(['?', '？', '。']);
    for (re, zh, pair) in [
        (
            rx!(r"(?i)^what (?:were|are) (my|our) (?:previous and current|old and new) (.+)$"),
            false,
            true,
        ),
        (
            rx!(r"^(我(?:们)?)的(.+?)(?:原来和现在|之前和现在)分别是(?:什么|多少|哪个)$"),
            true,
            true,
        ),
        (
            rx!(
                r"(?i)^what (?:was|were) (my|our) (?:(?:previous|old|former) (.+)|(.+?) before (?:i|we) (?:changed|updated|renamed|replaced) (?:it|them))$"
            ),
            false,
            false,
        ),
        (
            rx!(
                r"^(我(?:们)?)的?(?:(?:原来|之前|以前)的(.+?)|(.+?)(?:原来|之前|以前))是(?:什么|多少|哪个)$"
            ),
            true,
            false,
        ),
    ] {
        if let Some(c) = re.captures(q) {
            let mut f = c.get(2).or(c.get(3))?.as_str().trim().to_owned();
            if !zh
                && pair
                && rx!(r"(?i)\b(versions|labels|channels|names|settings|modes|goals)$").is_match(&f)
            {
                f.pop();
            }
            if !(2..=85).contains(&f.chars().count())
                || rx!(
                    r"(?i)[<>{}:：;；!?？.。/，,与或]|\b(?:before|after|and|or|then|when|as of)\b"
                )
                .is_match(&f)
            {
                return None;
            }
            return Some((f, c[1].to_lowercase(), zh, pair));
        }
    }
    None
}
pub(super) fn previous(q: &str, spans: &[Fragment]) -> Option<Vec<Value>> {
    let (field, owner, zh, pair) = plan(q)?;
    let f = regex::escape(&field);
    let work = !zh && rx!(r"(?i)^(?:occupation|job|work role)$").is_match(&field);
    let actor = if owner == "my" { "I" } else { "we" };
    let patterns = if zh {
        vec![
            format!(
                r"{owner}(?:已|已经)?(?:把|将){f}从([^，,；;。]+?)(?:改成|更新为|换成|改为|切换到|变成)([^，,；;。]+)"
            ),
            format!(
                r"{owner}的{f}(?:原来|之前|以前)是([^，,；;。]+)(?:[，,](?:现在|如今)是([^，,；;。]+))?"
            ),
            format!(r"{owner}(?:原来|之前|以前)的{f}是([^，,；;。]+)"),
        ]
    } else if work {
        vec![
            format!(
                r"(?i)\b{owner} (?:previous|former|old) (?:occupation|job|work role|role) (?:was|as) (?:an? )?([^,.;]+)"
            ),
            format!(r"(?i)\b{actor} used to work as (?:an? )?([^,.;]+)"),
        ]
    } else {
        vec![
            format!(
                r"(?i)\b{actor} (?:just )?(?:changed|updated|renamed|replaced) {owner} {f} from (.+?) to ([^,.;]+)"
            ),
            format!(
                r"(?i)\b{owner} (?:previous|former|old) {f}(?: was| were| is| -|:)\s+([^,.;]+)"
            ),
            format!(
                r"(?i)\b{actor} (?:just )?(?:changed|updated|renamed|replaced) {owner} {f}\b.*?\b{owner} (?:old|previous) (?:{}|{f}) was ([^,.;]+), (?:but )?now (?:it['’]s|it is) ([^,.;]+)",
                regex::escape(field.split_whitespace().last()?)
            ),
        ]
    };
    let patterns: Vec<Regex> = patterns
        .iter()
        .map(|p| Regex::new(p).ok())
        .collect::<Option<_>>()?;
    let mut groups: [HashMap<String, Value>; 2] = Default::default();
    for span in spans {
        let t = span.text();
        if unsure(t) {
            continue;
        }
        for re in &patterns {
            for caps in re.captures_iter(t) {
                for (n, group) in groups.iter_mut().enumerate() {
                    if let Some(v) = caps.get(n + 1) {
                        let value = rx!(r"(?i)\s+and (?:I|we)\b")
                            .split(v.as_str())
                            .next()?
                            .trim()
                            .to_lowercase();
                        if !value.is_empty() {
                            group.entry(value).or_insert_with(|| span.hit());
                        }
                    }
                }
            }
        }
    }
    let mut slots = vec![];
    for (idx, group) in groups
        .into_iter()
        .take(if pair { 2 } else { 1 })
        .enumerate()
    {
        let phase = if idx == 0 { "previous" } else { "current" };
        let sub = if !pair {
            q.to_owned()
        } else if zh {
            format!(
                "{owner}的{field}{}是什么",
                if idx == 0 { "原来" } else { "现在" }
            )
        } else {
            format!(
                "What {} {owner} {phase} {field}",
                if idx == 0 { "was" } else { "is" }
            )
        };
        let expected = group.keys().next().cloned();
        let mut item = slot(
            &sub,
            if group.len() == 1 {
                group.into_values().collect()
            } else {
                vec![]
            },
        );
        if item["found"] == 1 {
            item["proofValue"] = json!(expected)
        }
        item["stateField"] = json!({"field":field,"owner":owner,"language":if zh{"zh"}else{"en"},"phase":phase,"kind":if work{"work"}else{"field"}});
        slots.push(item);
    }
    Some(slots)
}

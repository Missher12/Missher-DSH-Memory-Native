//! A total can change without restating the list's full name. Resolve
//! that abbreviation only against an earlier, unambiguous authorized list.
use super::*;

fn place(t: &str) -> String {
    norm(t)
        .to_lowercase()
        .trim_start_matches("in ")
        .trim_start_matches("at ")
        .trim_start_matches("my ")
        .trim_start_matches("our ")
        .trim_start_matches("the ")
        .trim_start_matches("your ")
        .to_owned()
}
fn quantity(text: &str) -> Option<(String, &str)> {
    let m = number::lexer().find(text)?;
    if m.start() != 0 {
        return None;
    }
    let n = number::parse(m.as_str())?;
    if n.fract() != 0. || n < 0. || n > 9_007_199_254_740_991. {
        return None;
    }
    let suffix = text[m.end()..].strip_prefix(' ')?;
    let suffix = rx!(r"^(?:different|distinct|total) ").replace(suffix, "");
    let group = match suffix.as_ref() {
        "species" => "",
        "bird species" | "species of birds" | "species of bird" => "birds",
        other if other.starts_with("species of ") || other.ends_with(" species") => "other",
        _ => return None,
    };
    Some((n.to_string(), group))
}

fn observed(t: &str, who: &str) -> Option<(String, String)> {
    let c=rx!(r"^(i|we|you)(?:'ve| have)? (?:already )?(?:seen|saw|spotted|observed|recorded|managed to spot) (.+?)(?: so far)?$").captures(t)?;
    if &c[1] != who {
        return None;
    }
    let (n, group) = quantity(&c[2])?;
    Some((n, group.to_string()))
}
pub(super) fn lookup(q: &str, spans: &[Fragment]) -> Option<Vec<Value>> {
    let question = norm(q).to_lowercase();
    let plan=rx!(r"^how many (?:(?:different|distinct) )?species of birds have (i|we) (?:seen|spotted|observed) ((?:in|at) [^,;!?]{2,80}?)(?: so far)?[?.]?$").captures(&question)?;
    let who = &plan[1];
    let owner = if who == "i" { "my" } else { "our" };
    let where_ = place(&plan[2]);
    if where_.is_empty() {
        return None;
    }
    let mut anchors = vec![];
    let mut competition = None;
    let mut updates = vec![];
    for &f in spans {
        let Some(time) = f.v["eventTime"].as_i64().or(f.v["at"].as_i64()) else {
            continue;
        };
        let orig = f.text().trim_end_matches(['.', '!']);
        if unsure(orig)
            || rx!(
                r"(?i)(?:example|excerpt|sample|quote|transcript|fiction|illustration)\s*[:：]\s*$"
            )
            .is_match(&s(f.v, "text")[..f.start])
        {
            continue;
        }
        let heading =
            rx!(r"(?i)^(?:by the way,\s*)?speaking of ([^,;!?]{2,60}),\s*").captures(orig);
        let topic = heading
            .as_ref()
            .map(|c| c[1].to_ascii_lowercase())
            .unwrap_or_default();
        let bird =
            rx!(r"^(?:birds?|bird identification|birding|bird[- ]?watching)$").is_match(&topic);
        let subgroup =
            rx!(r"^(?:woodpeckers?|waterbirds?|shorebirds?|warblers?|sparrows?|nuthatches?)$")
                .is_match(&topic);
        let offset = heading
            .as_ref()
            .map(|c| c.get(0).unwrap().end())
            .unwrap_or(0);
        let body = &orig[offset..];
        // Capture boundaries on the original UTF-8 string, before case
        // folding or apostrophe normalization. The prefix is cited verbatim.
        if let Some(c)=rx!(r"(?i)^(i|we)(?:['’]ve| have) been (?:tracking|recording|keeping track of) (all )?(?:the )?species(?: of ([\pL -]{2,35}?))? (i|we)(?:['’]ve| have)? (?:seen|spotted|observed) ((?:in|at) [^,;!?]+)(?:,\s*(?:and )?(.+))?$").captures(body) {
            if !c[1].eq_ignore_ascii_case(who)||!c[4].eq_ignore_ascii_case(who)||place(&c[5])!=where_{continue}
            let specific=c.get(2).is_none() && c.get(3).map_or(bird,|topic|rx!(r"(?i)^birds?$").is_match(topic.as_str()));
            if !specific {competition=Some(competition.map_or(time,|t:i64|t.min(time)));continue}
            let scope=Fragment{end:f.start+offset+c.get(5)?.end(),..f};
            anchors.push((time,scope));
            if let Some((n,group))=c.get(6).and_then(|m|observed(&m.as_str().to_lowercase().replace('’',"'"),who)){
                if group=="other"{competition=Some(competition.map_or(time,|t|t.min(time)))}else{updates.push((time,n,false,f))}
            }
            continue
        }
        let b = norm(body).to_lowercase().replace('’', "'");
        if let Some(c)=rx!(r"^(i|we) (?:just |recently )?(?:saw|spotted|observed) [^,;!?]{2,75}? ((?:in|at) (?:my|our|the) [^,;!?]{2,72}?)(?: last weekend| last week| yesterday| earlier today)?, (?:which |and that )?brings (my|our) total (bird )?species count to (.+)$").captures(&b){
            let implicit=c.get(4).is_none();
            if &c[1]!=who || &c[3]!=owner || place(&c[2])!=where_ || implicit&&!bird&&!subgroup{continue}
            if let Some(n)=number::parse(&c[5]).filter(|n| *n>=0. && n.fract()==0.){updates.push((time,n.to_string(),implicit,f))}
            continue
        }
        let Some(c) = rx!(r"^(.+?) ((?:in|at) [^,;!?]+?)(?: so far)?$").captures(&b) else {
            continue;
        };
        if place(&c[2]) != where_ {
            continue;
        }
        if let Some((n, g)) = observed(&c[1], who) {
            if g == "birds" || g.is_empty() && bird {
                updates.push((time, n, false, f))
            } else if g == "other" || heading.is_some() {
                competition = Some(competition.map_or(time, |t| t.min(time)))
            }
        }
    }
    let mut count =
        json!({"role":"observed-species","language":"en","actor":who,"place":where_,"value":null});
    let mut hits = vec![];
    // Prefer explicit assertions to identical, abbreviated ties.
    if let Some(&(time, ref n, implicit, latest)) =
        updates.iter().max_by_key(|(t, _, i, _)| (*t, !*i))
    {
        let prior = anchors
            .iter()
            .filter(|(t, _)| *t < time)
            .max_by_key(|(t, _)| *t);
        let disputed = updates.iter().any(|(t, v, _, _)| *t == time && v != n);
        if !disputed && (!implicit || prior.is_some() && competition.is_none_or(|t| t > time)) {
            if let (true, Some((_, earlier))) = (implicit, prior) {
                hits.push(earlier.hit())
            }
            hits.push(latest.hit());
            count["value"] = json!(n);
        }
    }
    let mut p = slot(q, hits);
    p["atomicEvidence"] = json!(true);
    p["declaredCount"] = count;
    Some(vec![p])
}

pub(super) fn agrees(count: &Value, answer: &str) -> bool {
    let text = norm(answer)
        .to_lowercase()
        .replace('’', "'")
        .replace('*', "");
    let text =
        rx!(r"^(?:according to the original quote provided|based on the recorded information),\s*")
            .replace(text.trim_end_matches(['.', '!']), "");
    let text = rx!(r"^(?:you|i|we)(?:'ve| have)? (?:seen|saw|spotted|observed|recorded) ")
        .replace(&text, "");
    let Some(c) = rx!(r"^(.+?)(?: ((?:in|at) .+?))?(?: so far)?$").captures(&text) else {
        return false;
    };
    if c.get(2)
        .is_some_and(|m| place(m.as_str()) != s(count, "place"))
    {
        return false;
    }
    quantity(&c[1]).is_some_and(|(v, g)| g == "birds" && count["value"] == v)
}
#[cfg(test)]
mod regression {
    use super::*;
    #[test]
    fn an_unqualified_update_requires_a_unique_list_in_the_same_place() {
        for name in ["local", "riverside", "botanical", "south"] {
            let q = format!("How many species of birds have I seen in my {name} park?");
            let a = json!({"at":1,"text":format!("I've been tracking the species of birds I've seen in my {name} park.")});
            let b = json!({"at":3,"text":format!("Speaking of sparrows, I just saw a sparrow in my {name} park, which brings my total species count to 17.")});
            for other in ["local", "riverside", "botanical", "south"] {
                let c = json!({"at":2,"text":format!("I've recorded 21 total species of wildlife in my {other} park.")});
                for rows in [[&a, &b, &c], [&c, &a, &b], [&b, &c, &a]] {
                    let entries = rows.map(Clone::clone);
                    let v = lookup(&q, &fragments(&entries)).unwrap();
                    assert_eq!(v[0]["declaredCount"]["value"].is_null(), name == other);
                    assert_eq!(
                        v[0]["injected"].as_array().unwrap().len(),
                        if name == other { 0 } else { 2 }
                    );
                }
            }
        }
    }
}

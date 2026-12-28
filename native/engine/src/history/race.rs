//! Race records require a distance and a runner, with separate proofs
//! for each year. A target time isn't evidence of a result.
use super::*;
use chrono::Datelike;
use std::collections::BTreeMap;

fn clock(text: &str) -> Option<i64> {
    let c = rx!(r"^(?:(\d{1,2}):)?(\d{1,3}):([0-5]\d)$").captures(text)?;
    let min = c[2].parse::<i64>().ok()?;
    if c.get(1).is_some() && min >= 60 {
        return None;
    }
    Some(
        c.get(1)
            .and_then(|m| m.as_str().parse::<i64>().ok())
            .unwrap_or_default()
            * 3600
            + 60 * min
            + c[3].parse::<i64>().ok()?,
    )
}
fn distance() -> &'static Regex {
    rx!(r"(?i)\b(?:\d+(?:\.\d+)?\s*k(?:m)?|(?:half |full )?marathon)\b")
}
// Verification re-derives the exact value from the original passage.
pub(super) fn verified(text: &str) -> Option<Value> {
    let mut clocks = rx!(r"\b(?:\d{1,2}:)?\d{1,3}:\d\d\b").find_iter(text);
    let m = clocks.next()?;
    if clocks.next().is_some()
        || distance().find_iter(text).count() != 1
        || !rx!(
            r"(?i)\bpersonal best(?: time)? (?:of|(?:in|at|for) [^.!?]+? (?:with a time of|of))\s*$"
        )
        .is_match(&text[..m.start()])
    {
        return None;
    }
    let seconds = clock(m.as_str())?;
    (seconds > 0).then(|| json!([format!("{seconds} second")]))
}
fn best(q: &str, label: &str, spans: &[Fragment]) -> Vec<Value> {
    let mut group = BTreeMap::new();
    let mut newest = None;
    for &f in spans {
        let Some(t) = f.v["eventTime"].as_i64().or(f.v["at"].as_i64()) else {
            continue;
        };
        if newest.is_some_and(|n| t < n) {
            continue;
        }
        let text = f.text().to_lowercase().replace('’', "'");
        let text = text.trim_end_matches(['.', '!']);
        let before = &s(f.v, "text")[..f.start];
        if rx!(r"(?i)\b(?:excerpt|transcript|example|sample|says|reads|fiction|quote)\s*[:：]\s*$")
            .is_match(before)
        {
            continue;
        }
        let direct = rx!(
            r"^(?:i'm happy to say that )?i (?:recently )?(?:set|recorded|achieved) (?:a|my) personal best(?: time)? (?:in|at|for) (?:a |the |my )?(.+?) (?:with a time of|of) ([\d:]+)$"
        );
        let context = rx!(
            r"^(?:by the way, )?i(?:'m| am) (?:hoping|trying|looking) to beat my personal best(?: time)? of ([\d:]+)(?: this time around)?$"
        );
        let (value, quote) = if let Some(c) = direct.captures(text) {
            if &c[1] != label {
                continue;
            }
            (clock(&c[2]), f)
        } else if let Some(c) = context.captures(text) {
            let prev = before.trim_end().trim_end_matches(['.', '!', '?']);
            let sentence = prev
                .rsplit(['.', '!', '?', '\n'])
                .next()
                .unwrap_or("")
                .trim_start();
            let name = sentence.to_lowercase().replace('’', "'");
            if !rx!(r"^i(?:'m| am) (?:training|preparing|getting ready) for ").is_match(&name)
                || !name.contains(&format!(" {label}"))
                || distance().find_iter(&name).count() != 1
            {
                continue;
            }
            (
                clock(&c[1]),
                Fragment {
                    start: prev.len() - sentence.len(),
                    ..f
                },
            )
        } else {
            continue;
        };
        let Some(n) = value.filter(|n| *n > 0) else {
            continue;
        };
        if newest != Some(t) {
            newest = Some(t);
            group.clear()
        }
        let Some(values) = verified(quote.text()) else {
            continue;
        };
        let mut hit = quote.hit();
        hit["timeMeasureValues"] = values;
        group.entry(n).or_insert(hit);
    }
    let disputed = group.len() > 1;
    let value = group.keys().next().copied().filter(|_| !disputed);
    let mut hits: Vec<_> = group.into_values().collect();
    if disputed {
        for h in &mut hits {
            h["timeMeasureDisputed"] = json!(true)
        }
    }
    let mut p = slot(q, hits);
    p["detail"] = json!("duration");
    p["personalBest"] = json!({"event":label,"seconds":value,"disputed":disputed});
    p["atomicRelation"] = json!(true);
    vec![p]
}
pub(super) fn best_agrees(m: &Value, a: &str) -> bool {
    let Some(n) = m["seconds"].as_i64() else {
        return false;
    };
    let answer = norm(a).to_lowercase().replace('’', "'").replace('*', "");
    let answer = answer.trim_end_matches(['!', '.']);
    let text = answer
        .strip_prefix("based on the recorded information, ")
        .unwrap_or(answer);
    let Some(c) = rx!(
        r"^(?:your personal best(?: time)?(?: (?:in|at|for) (?:the |a )?(.+?))? (?:was|is) )?(.+)$"
    )
    .captures(text) else {
        return false;
    };
    if c.get(1).is_some_and(|a| a.as_str() != s(m, "event")) {
        return false;
    }
    if let Some(value) = clock(&c[2]) {
        return value == n;
    }
    let Some(d) = rx!(r"^(\d{1,4}) minutes?(?: (?:and )?(\d{1,2}) seconds?)?(?: \(([\d:]+)\))?$")
        .captures(&c[2])
    else {
        return false;
    };
    let seconds = d
        .get(2)
        .map_or(0, |v| v.as_str().parse::<i64>().unwrap_or(60));
    seconds < 60
        && d[1]
            .parse::<i64>()
            .ok()
            .is_some_and(|v| 60 * v + seconds == n)
        && d.get(3).is_none_or(|a| clock(a.as_str()) == Some(n))
}
fn time(value: &str) -> Option<i64> {
    if let Some(n) = clock(value) {
        return Some(n);
    }
    let c = rx!(r"^(.+?) (minutes?|seconds?|hours?)$").captures(value)?;
    let n = number::parse(&c[1])?
        * match &c[2][..1] {
            "m" => 60.,
            "h" => 3600.,
            _ => 1.,
        };
    (n > 0. && n <= 86400. * 7. && n.fract() == 0.).then_some(n as i64)
}
fn display(t: i64) -> String {
    let (n, u) = if t % 60 == 0 {
        (t / 60, "minute")
    } else {
        (t, "second")
    };
    format!("{n} {u}{}", if n == 1 { "" } else { "s" })
}
pub(super) fn resolve(q: &str, at: i64, zone: &str, spans: &[Fragment]) -> Option<Vec<Value>> {
    let text = norm(q).to_lowercase().replace('’', "'");
    let text = text.trim_end_matches(['?', '.']);
    if let Some(c) =
        rx!(r"^what (?:was|is) my personal best(?: time)? (?:in|at|for) (?:the |a )?(.+)$")
            .captures(text)
        && distance().find_iter(&c[1]).count() == 1
    {
        return Some(best(q, &c[1], spans));
    }
    let c=rx!(r"^how much (?:faster|slower) did i (?:finish|run) (?:the |a )?(.+?)(?: run| race)? (?:compared to|than) (?:my )?(?:previous|last) year(?:'s time)?$").captures(text)?;
    let label = &c[1];
    if !distance().is_match(label) {
        return None;
    }
    let mut p = slot(q, vec![]);
    let Some(year) =
        calendar::civil(at, if zone.is_empty() { "UTC" } else { zone }).map(|d| d.year())
    else {
        return Some(vec![p]);
    };
    let mut dates = [BTreeMap::new(), BTreeMap::new()];
    for f in spans {
        let Some(day) = calendar::source_day(f.v) else {
            continue;
        };
        let t = norm(f.text()).to_lowercase().replace('’', "'");
        if unsure(&t) || distance().find_iter(&t).count() != 1 {
            continue;
        }
        let Some(c)=rx!(r"^(?:by the way, )?i(?:'ve| have)? (?:just got back into running and |(?:just )?started running and )?(?:just |recently )?(?:finished|ran|completed|done) (?:a |the )?(.+?)(?: run| race)?( last year| this year| in \d{4})?(?: in |,? but it took me )(.+?)(?: to complete)?[.!]?$").captures(&t)else{continue};
        if &c[1] != label {
            continue;
        }
        let yr = match c.get(2).map(|m| m.as_str()) {
            Some(" last year") => day.year() - 1,
            Some(v) if v.starts_with(" in ") => v[4..].parse().ok()?,
            _ => day.year(),
        };
        if !(year - 1..=year).contains(&yr) || yr > day.year() {
            continue;
        }
        if let Some(n) = time(&c[3]) {
            dates[(yr - year + 1) as usize].entry(n).or_insert(f);
        }
    }
    if dates.iter().any(|g| g.len() != 1) {
        return Some(vec![p]);
    }
    let (&old, a) = dates[0].first_key_value()?;
    let (&new, b) = dates[1].first_key_value()?;
    let d = old - new;
    p = slot(q, vec![a.hit(), b.hit()]);
    p["atomicRelation"] = json!(true);
    p["raceDifferenceSeconds"] = json!(d);
    p["race"] = json!({"label":label,"previous":{"year":year-1,"seconds":old},"recent":{"year":year,"seconds":new}});
    let direction = if d > 0 {
        "faster"
    } else if d < 0 {
        "slower"
    } else {
        "difference"
    };
    p["evidenceNote"] = json!(format!(
        "{} − {} = {} {direction}\n",
        display(old.max(new)),
        display(old.min(new)),
        display(d.abs())
    ));
    Some(vec![p])
}
pub(crate) fn compare(a: &str, m: &Value) -> bool {
    let race = &m["race"];
    let (Some(prev), Some(now), Some(delta)) = (
        race["previous"]["seconds"].as_i64(),
        race["recent"]["seconds"].as_i64(),
        m["raceDifferenceSeconds"].as_i64(),
    ) else {
        return false;
    };
    if !(0..=604800).contains(&prev) || !(0..=604800).contains(&now) || prev - now != delta {
        return false;
    }
    let answer = norm(a).to_lowercase().replace('’', "'").replace('*', "");
    let text = answer.trim_end_matches(['.', '!']);
    if unsure(text)
        || distance()
            .find_iter(text)
            .any(|v| v.as_str() != s(race, "label"))
    {
        return false;
    }
    let dir = if delta > 0 {
        "faster"
    } else if delta < 0 {
        "slower"
    } else {
        "difference"
    };
    if let Some(t) = time(text) {
        return t == delta.abs();
    }
    if !text.contains(dir)
        || rx!(r"\b(?:faster|slower)\b")
            .find_iter(text)
            .any(|v| v.as_str() != dir)
    {
        return false;
    }
    if let Some(c) = rx!(r"^(.+?) [−-] (.+?) = (.+?) (?:faster|slower|difference)$").captures(text)
    {
        return time(&c[1]) == Some(prev.max(now))
            && time(&c[2]) == Some(prev.min(now))
            && time(&c[3]) == Some(delta.abs());
    }
    let mut verified = false;
    let mut context = "";
    for clause in text
        .split(['.', ','])
        .flat_map(|v| v.split(" and "))
        .map(str::trim)
    {
        if clause.is_empty() {
            continue;
        }
        if matches!(clause, "this year" | "last year") {
            context = clause;
            continue;
        }
        let Some(t) = rx!(r"\b([a-z]+(?:-[a-z]+)?|\d+(?:\.\d+)?) (minutes?|hours?|seconds?)\b")
            .captures(clause)
        else {
            return false;
        };
        let Some(n) = time(t.get(0).unwrap().as_str()) else {
            return false;
        };
        let before = &clause[..t.get(0).unwrap().start()];
        let after = &clause[t.get(0).unwrap().end()..];
        if rx!(r"\b(?:around|almost|about|maybe|could|or|not|instead|minutes?|hours?|seconds?)\b")
            .is_match(before)
            || rx!(r"\b(?:minutes?|hours?|seconds?)\b").is_match(after)
        {
            return false;
        }
        if after.trim().starts_with(dir) {
            if n != delta.abs() || verified {
                return false;
            }
            verified = true;
        } else {
            let year = rx!(r"\b\d{4}\b")
                .find(clause)
                .and_then(|v| v.as_str().parse::<i64>().ok());
            let recent = clause.contains("this year")
                || context == "this year"
                || year.is_some() && race["recent"]["year"].as_i64() == year;
            let previous = clause.contains("last year")
                || context == "last year"
                || year.is_some() && race["previous"]["year"].as_i64() == year;
            if recent == previous {
                return false;
            }
            let entry = if recent { "recent" } else { "previous" };
            if race[entry]["year"].as_i64().is_none()
                || race[entry]["seconds"] != n
                || year.is_some() && race[entry]["year"].as_i64() != year
            {
                return false;
            }
        }
        context = "";
    }
    verified && context.is_empty()
}
#[cfg(test)]
mod regression {
    use super::*;
    #[test]
    fn an_exact_difference_does_not_excuse_wrong_operands() {
        for year in 1995..2035 {
            for original in [31, 45, 52, 75] {
                let current = original - 7;
                let proof = json!({"raceDifferenceSeconds":420,"race":{"label":"10k","previous":{"year":year,"seconds":original*60},"recent":{"year":year+1,"seconds":current*60}}});
                for offset in [-2, 0, 2] {
                    assert_eq!(
                        compare(
                            &format!(
                                "{} minutes − {} minutes = 7 minutes faster.",
                                original + offset,
                                current + offset
                            ),
                            &proof
                        ),
                        offset == 0
                    );
                }
                assert!(!compare("I ran the 5k 7 minutes faster.", &proof));
                assert!(!compare("I was not seven minutes faster.", &proof));
            }
        }
    }
}

//! Back-project a stated ongoing activity to a dated event. Each date
//! belongs to the message which supplies it, not to the current turn.
use super::*;
struct Question {
    activity: String,
    object: String,
    chinese: bool,
}
fn parse(q: &str) -> Option<Question> {
    let q = q.trim().trim_end_matches(['?', '？']);
    if let Some(c) =
        rx!(r"(?i)^how long had i been taking (.+?) when i bought (?:the |a |my )?(.+)$")
            .captures(q)
    {
        return Some(Question {
            activity: c[1].to_owned(),
            object: c[2].to_owned(),
            chinese: false,
        });
    }
    if let Some(c) =
        rx!(r"(?i)^when i bought (?:the |a |my )?(.+?), how long had i been taking (.+)$")
            .captures(q)
    {
        return Some(Question {
            activity: c[2].to_owned(),
            object: c[1].to_owned(),
            chinese: false,
        });
    }
    let c = rx!(r"^我完成(.+?)那天[，,]已经用(.+?)多久了$").captures(q)?;
    Some(Question {
        activity: c[2].to_owned(),
        object: c[1].to_owned(),
        chinese: true,
    })
}
fn span(n: &str, unit: &str) -> Option<u64> {
    let v = number::parse(n)?;
    if v.fract() != 0. || !(1.0..=1000000.).contains(&v) {
        return None;
    }
    Some(
        v as u64
            * if matches!(unit, "天" | "day" | "days") {
                1
            } else {
                7
            },
    )
}
pub(crate) fn projection(mut h: Value, source: &Value) -> Option<Value> {
    // Never present elapsed-at-report as elapsed-at-event. The inspector still
    // contains the authorized contiguous quote and its original UTF-16 range.
    let stamp = calendar::source_day(source)?;
    h["label"] = json!("observation-date");
    h["text"] = json!(format!("- [记录日期] {stamp}"));
    Some(h)
}
fn citation(f: &Fragment) -> Option<Value> {
    projection(f.hit(), f.v)
}
pub(super) fn resolve(q: &str, zone: &str, spans: &[Fragment]) -> Option<Vec<Value>> {
    let request = parse(q)?;
    let Question {
        activity,
        object,
        chinese,
    } = request;
    let a = regex::escape(&activity);
    let b = regex::escape(&object);
    let continuous=Regex::new(&if chinese{
     format!(r"^我已经用{a}([零〇一二两三四五六七八九十百千万0-9]+)个?(天|星期|周)了[。！]?$")
 }else{
     format!(r"(?i)^i(?:'ve|’ve| have) been taking (?:(?:weekly|daily|regular) )?{a}(?: with [^.!?;]+?)? for ([\w-]+) (days?|weeks?)(?: now)?[.!]?$")
 }).ok()?;
    let event=Regex::new(&if chinese{
      format!(r"^(?:昨天|今天|前天|[零〇一二两三四五六七八九十百千万0-9]+个?(?:天|星期|周)前)[，,]?我完成了?{b}[。！]?$")
 }else{
      format!(r"(?i)^i (?:just )?bought (?:a |the |my )?{b} (?:on |today|yesterday|[\w-]+ (?:weeks?|days?) ago)")
 }).ok()?;
    let mut starts = BTreeMap::new();
    let mut targets = BTreeMap::new();
    let short = object.split_whitespace().next_back()?;
    let maybe=(!chinese&&object!=short).then(||Regex::new(&format!(r"(?i)^i (?:just )?got (?:the |a |my )?{} (?:today|yesterday|[\w-]+ (?:weeks?|days?) ago)\b",regex::escape(short))).ok()).flatten();
    for (i, f) in spans.iter().enumerate() {
        if s(f.v, "timeZone") != zone || uncertain(f.text()) {
            continue;
        }
        let Some(end) = calendar::source_day(f.v) else {
            continue;
        };
        if let Some(c) = continuous.captures(f.text())
            && let Some(length) = span(&c[1], &c[2].to_lowercase())
            && let Some(begin) = end.checked_sub_days(Days::new(length))
        {
            starts.insert((begin, end), citation(f)?);
            continue;
        }
        if event.is_match(f.text())
            && let Some(day) = date(f.text(), f.v)
            && day <= end
        {
            targets.insert(day, (citation(f)?, false));
        } else if maybe.as_ref().is_some_and(|m| m.is_match(f.text())) && i > 0 {
            let earlier = &spans[i - 1];
            if earlier.v["id"] != f.v["id"]
                || !earlier
                    .text()
                    .to_lowercase()
                    .contains(&object[..object.len() - short.len()].to_lowercase())
                || unsure(earlier.text())
            {
                continue;
            }
            if let Some(day) = date(f.text(), f.v)
                && day <= end
            {
                let h = projection(source::hit(f.v, earlier.start, f.end), f.v)?;
                targets.entry(day).or_insert((h, true));
            }
        }
    }
    let mut p = slot(q, vec![]);
    p["atomicRelation"] = json!(true);
    p["durationAtEvent"] = json!({"days":null});
    p["evidenceNotice"] = json!(if chinese {
        "现有记录无法确定事件发生时已经用了多久。"
    } else {
        "Answer to the question: The available memories do not establish the duration at that event."
    });
    if starts.len() != 1 || targets.len() != 1 {
        return Some(vec![p]);
    }
    let ((start, until), left) = starts.pop_first()?;
    let (day, (right, conditional)) = targets.pop_first()?;
    if day < start || day > until {
        return Some(vec![p]);
    }
    let days = (day - start).num_days();
    let length = if days > 0 && days % 7 == 0 {
        amount(days / 7, "week")
    } else {
        amount(days, "day")
    };
    let conclusion = if chinese {
        let value = if days > 0 && days % 7 == 0 {
            format!("{} 周", days / 7)
        } else {
            format!("{days} 天")
        };
        format!("完成{object}时，已经用{activity} {value}。")
    } else if conditional {
        format!(
            "Answer to the question: If you mean when you got the {short}, you had been taking {activity} for {length} at that time."
        )
    } else {
        format!(
            "Answer to the question: You had been taking {activity} for {length} when you bought the {object}."
        )
    };
    p["found"] = json!(2);
    p["injected"] = json!([left, right]);
    p["durationAtEvent"] = json!({"days":days,"projected":true,"conditional":conditional,"short":short,"object":object});
    p["conclusion"] = json!(conclusion.replace('<', "‹").replace('>', "›"));
    Some(vec![p])
}
pub(crate) fn agrees(answer: &str, v: &Value) -> bool {
    let t = answer.to_lowercase();
    if rx!(r"cannot|can't|unknown|unclear|insufficient|无法|不确定|不知道").is_match(&t) {
        return false;
    }
    if v["conditional"] == true {
        let object = regex::escape(&s(v, "object").to_lowercase());
        let short = regex::escape(&s(v, "short").to_lowercase());
        return Regex::new(&format!(r"if (?:the {short} you got was the {object}|you mean when you got (?:the |a ){short})[, .]"))
        .is_ok_and(|r|r.is_match(&t)&&matches(&r.replace(&t,""),v));
    }
    matches(&t, v)
}

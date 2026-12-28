//! Typed answers must agree with the right object's clause. Unlabeled
//! durations are usable only in their expected, unambiguous position.
use super::*;
pub fn detail(q: &str) -> Option<&'static str> {
    if q.contains("为什么") || q.contains("原因") || q.contains("出于什么考虑") {
        Some("reason")
    } else if q.contains("保留") || q.contains("留存") {
        Some("retention")
    } else if q.contains("几点") || q.contains("何时执行") || q.contains("哪个时刻") {
        Some("clock")
    } else if q.contains("代号") || q.contains("校验码") {
        Some("identifier")
    } else {
        None
    }
}
pub(super) fn extract(kind: &str, t: &str) -> Vec<String> {
    let re = match kind {
        "clock" => rx!(r"(?i)([0-9]{1,2})\s*[:：]\s*([0-9]{2})(?:\s*([ap])\.?m\.?\b)?"),
        "retention" => rx!(
            r"(?i)([0-9]+)\s*(天|日|周|个月|年|小时|days?\b|hours?\b|weeks?\b|months?\b|years?\b)"
        ),
        "identifier" => rx!(r"(?-u:\b)[A-Z][A-Z0-9]+-[0-9A-Z]+(?-u:\b)"),
        _ => return vec![],
    };
    re.captures_iter(t)
        .filter_map(|c| match kind {
            "clock" => {
                let (hour, min) = (c[1].parse::<u32>().ok()?, c[2].parse::<u32>().ok()?);
                let hour = if let Some(m) = c.get(3) {
                    if !(1..=12).contains(&hour) {
                        return None;
                    }
                    hour % 12
                        + if m.as_str().eq_ignore_ascii_case("p") {
                            12
                        } else {
                            0
                        }
                } else {
                    hour
                };
                (hour < 24 && min < 60).then(|| format!("{hour}:{min}"))
            }
            "retention" => Some(format!(
                "{}{}",
                c[1].parse::<u64>().ok()?,
                match c[2].to_lowercase().trim_end_matches('s') {
                    "day" | "日" => "天",
                    "week" => "周",
                    "hour" => "小时",
                    "month" => "个月",
                    "year" => "年",
                    x => x,
                }
            )),
            _ => Some(c[0].to_owned()),
        })
        .collect()
}
// Require evidence for each requested field. A title on its own is
// insufficient, as is a value copied from a different job.
pub(super) fn codename(q: &str, spans: &[Fragment]) -> Option<Value> {
    let m =
        rx!(r"^([\p{Han}A-Za-z0-9._-]{2,48}(?:代号|校验码))是(?:什么|哪个)[？?]?$").captures(q)?;
    let prefix = m.get(1)?.as_str();
    let mut hits = vec![];
    for f in spans {
        let Some(answer) = f.text().strip_prefix(prefix) else {
            continue;
        };
        if !answer.starts_with(['是', '为']) || answer.chars().count() < 3 || unsure(answer) {
            continue;
        }
        let mut h = f.hit();
        if h["remembered"] != true {
            h["verified"] = json!(false)
        }
        hits.push(h)
    }
    if hits.is_empty() {
        return None;
    }
    let mut out = slot(q, hits);
    if out["injected"][0]["verified"] == false {
        out["evidenceNote"] = json!("用户原文（未提炼），可按用户所述引用。\n");
    }
    Some(out)
}
pub(super) fn originals(q: &str, spans: &[Fragment]) -> Option<Vec<Value>> {
    let mut object = None;
    let mut result = vec![];
    let mut any = false;
    let clean = planning::clean(q);
    for part in clean
        .split(['？', '?', '；', ';', '，', ',', '、'])
        .map(str::trim)
        .filter(|p| !p.is_empty())
    {
        if part.starts_with("请") || part.starts_with("不要") || part.starts_with("没有依据")
        {
            continue;
        }
        let kind = detail(part)?;
        if let Some(c) = rx!(r"^([\p{Han}A-Za-z0-9._-]+?(?:快照|备份|归档|清理任务|报表|定时任务))")
            .captures(part)
        {
            object = Some(c[1].to_owned());
        }
        let name = object.as_ref()?;
        let mut candidates = HashMap::new();
        for span in spans {
            let t = span.text();
            if unsure(t)
                || !t.contains(name)
                || rx!(r"以前|曾经|过去|原来|草案|取消|作废|下线|撤销|打算|计划改|不再").is_match(t)
            {
                continue;
            }
            let Some(local) = t.split(['；', ';']).find(|x| x.contains(name)) else {
                continue;
            };
            if rx!(r"(?:快照|备份|归档|清理任务|报表|定时任务)")
                .find_iter(local)
                .count()
                > 1
            {
                continue;
            }
            let values = match kind {
                "reason" => reason(local).into_iter().map(str::to_owned).collect(),
                "clock"
                    if !local.contains("每天")
                        && !local.contains("每日")
                        && !local.contains("执行")
                        && !local.contains("运行") =>
                {
                    continue;
                }
                "retention" if !local.contains("保留") && !local.contains("留存") => continue,
                _ => extract(kind, local),
            };
            for value in values {
                candidates.entry(value).or_insert_with(|| span.hit());
            }
        }
        let query = if part.contains(name) {
            part.to_owned()
        } else {
            format!("{name}{part}")
        };
        any |= !candidates.is_empty();
        result.push(slot(
            &query,
            if candidates.len() == 1 {
                candidates.into_values().collect()
            } else {
                vec![]
            },
        ));
    }
    any.then_some(result)
}
pub(super) fn reason(t: &str) -> Option<&str> {
    let cap=rx!(r"(?:原因(?:是|为|[:：])?|因为|由于|为了|目的是)\s*(?:是|因为|为了|要|是为了|是因为)*\s*([^，,；;。!！\n]+)").captures(t)?;
    Some(cap.get(1)?.as_str().trim_start_matches("要"))
}
fn parts(answer: &str) -> Vec<&str> {
    answer
        .split_inclusive(['。', '！', '!', '\n', '；', ';', '，', ','])
        .map(|s| s.trim().trim_end_matches(['，', ',', '；', ';']))
        .filter(|s| !s.is_empty())
        .collect()
}
fn field(p: &Value) -> &str {
    if p["answerType"] == "identifier" {
        "identifier"
    } else {
        s(p, "detail")
    }
}
pub fn descriptor(p: &Value) -> Value {
    json!({"detail":field(p),"identifier":if field(p)=="identifier"{extract("identifier",s(&p["injected"][0],"text"))}else{vec![]}})
}
fn dated_excerpt(p: &Value, answer: &str, kind: &str) -> Option<String> {
    let owner = s(p, "owner");
    let expected = s(p, "validityLabel");
    let want = extract(kind, s(&p["injected"][0], "fieldQuote"));
    if owner.is_empty() || want.len() != 1 {
        return None;
    }
    let mut subject = None;
    let mut found = None;
    for clause in answer.split_inclusive(['。', '！', '？', ';', '；', '\n']) {
        let text = clause.trim();
        let mut next = None;
        for m in rx!(r"[\p{Han}A-Za-z0-9_-]+?(?:快照|备份|归档)").find_iter(text) {
            if m.as_str().ends_with(owner) {
                next = Some(true)
            } else if !matches!(
                m.as_str(),
                "该快照" | "该备份" | "该归档" | "此快照" | "此备份" | "此归档"
            ) {
                next = Some(false)
            }
        }
        if next.is_some() {
            subject = next
        }
        if subject == Some(false) {
            continue;
        }
        let date = parameter::date(text);
        let current = rx!(r"现行|当前|现在|目前|如今").is_match(text);
        if date.is_some() == current
            || date
                .as_ref()
                .is_some_and(|d| format!("{} 时有效", d.1) != expected)
            || current && expected != "现行"
        {
            continue;
        }
        if rx!(r"之前|之后|早于|晚于|以前|以后|不确定|不清楚|不知道|不一定|可能|或许|无法|不是|并非|[?？]").is_match(text){return None}
        // Dates also contain a number followed by 日. Remove the date
        // before extracting days of retention.
        let values =
            rx!(r"\d{4}\s*[年/-]\s*\d{1,2}\s*[月/-]\s*\d{1,2}\s*日?").replace_all(text, "");
        let actual = extract(kind, &values);
        if actual.is_empty() {
            continue;
        }
        if actual != want {
            return None;
        }
        found = Some(text.to_owned());
    }
    found
}
fn grade(p: &Value, answer: &str, index: usize, questions: &[Value]) -> Option<String> {
    let kind = field(p);
    let q = s(p, "query");
    let subject = p["entityTerms"][0]
        .as_str()
        .map(str::to_owned)
        .unwrap_or_else(|| recall::subject(q));
    let hit = &p["injected"][0];
    if hit["verified"] != true {
        return None;
    }
    if p["validityLabel"].is_string() {
        return dated_excerpt(p, answer, kind);
    }
    let text = s(hit, "text")
        .split_once("] ")
        .map_or(s(hit, "text"), |x| x.1);
    let segment = if let Some(field) = hit["fieldQuote"].as_str() {
        field
    } else if subject.is_empty() {
        text
    } else {
        text.split(['；', ';', '\n']).find(|clause| {
            clause.contains(&subject)
                && if kind == "reason" {
                    reason(clause).is_some()
                } else {
                    !extract(kind, clause).is_empty()
                }
        })?
    };
    let mut phrases = parts(answer);
    if let Some(object) = rx!(r"(快照|备份|归档|网关|队列|数据库|服务)$").find(&subject)
    {
        let mut applies = true;
        phrases.retain(|v| {
            if v.contains(&subject) {
                applies = true
            } else if v.contains(object.as_str()) && !v.starts_with(object.as_str()) {
                applies = false
            }
            applies
        });
    }
    let uncertain = rx!(
        r"不是|并非|可能|不能确认|不能确定|无法|不清楚|不确定|不知道|没有依据|没记|未确认|不详|未说明|未详细说明|没提到|不一定|不对|有误|错误|未提及|没有提供"
    );
    if kind == "reason" {
        let target = hit["reasonPhrases"][0]
            .as_str()
            .filter(|t| segment.contains(t))
            .or_else(|| reason(segment))?;
        if target.chars().count() < 3
            || phrases
                .iter()
                .any(|x| uncertain.is_match(x) && (x.contains("原因") || x.contains("为什么")))
        {
            return None;
        }
        return phrases
            .iter()
            .find(|x| x.contains(target) && !uncertain.is_match(x))
            .map(|v| v.to_string());
    }
    let mut want = extract(kind, segment);
    want.sort();
    want.dedup();
    if want.len() != 1 {
        return None;
    }
    if kind == "retention"
        && !answer.contains("保留")
        && !answer.contains("留存")
        && questions.len() > 1
    {
        if phrases.len() != questions.len() {
            return None;
        }
        for (position, item) in questions.iter().enumerate() {
            let label = field(item);
            let part = phrases[position].trim_end_matches(['。', '.']);
            if label == "clock" && extract("clock", part).len() != 1 {
                return None;
            }
            if label == "identifier" && item["identifier"] != json!([part]) {
                return None;
            }
        }
    }
    let multiple = questions.iter().filter(|p| p["detail"] == kind).count() > 1;
    let past = rx!(r"以前|之前|过去|原来|此前|上一版|旧版");
    let current = rx!(r"现在|目前|当前|如今");
    let mut matched = None;
    for (n, phrase) in phrases.iter().enumerate() {
        if past.is_match(q) && current.is_match(phrase)
            || !past.is_match(q) && past.is_match(phrase)
            || kind == "clock" && rx!(r"^(因为|为了|由于)").is_match(phrase)
        {
            continue;
        }
        if multiple
            && !subject.is_empty()
            && !phrase.contains(&subject)
            && !(past.is_match(q) && past.is_match(phrase)
                || current.is_match(q) && current.is_match(phrase))
        {
            continue;
        }
        if (kind == "clock" && rx!(r"(?i)执行时间|时刻|时间|schedule").is_match(phrase)
            || kind == "retention" && rx!(r"(?i)保留|留存|retention").is_match(phrase))
            && (uncertain.is_match(phrase)
                || rx!(r"(?i)未明确|not (?:known|recorded|specified)").is_match(phrase))
        {
            return None;
        }
        let actual = extract(kind, phrase);
        if actual.is_empty() {
            continue;
        }
        if uncertain.is_match(phrase) || actual.iter().any(|x| x != &want[0]) {
            return None;
        }
        if kind == "retention"
            && !phrase.contains("保留")
            && !phrase.contains("留存")
            && (multiple || n != index)
        {
            return None;
        }
        matched = Some(phrase.to_string());
    }
    matched
}
pub fn assess(p: &Value, answer: &str, index: usize, questions: &[Value]) -> Option<Value> {
    if !matches!(field(p), "reason" | "clock" | "retention" | "identifier")
        || p["injected"][0].is_null()
    {
        return None;
    }
    let excerpt = grade(p, answer, index, questions);
    Some(
        json!({"answerCoverage":if excerpt.is_some(){"covered"}else{"unverified"},"answerExcerpt":excerpt.map(|v|v.chars().take(240).collect::<String>())}),
    )
}
pub fn finish(r: &mut Value, aborted: bool) {
    r["outcome"] = json!(if aborted { "aborted" } else { "completed" });
    for p in r["questions"].as_array_mut().into_iter().flatten() {
        if aborted || p["answerCoverage"] == "pending" {
            p["answerCoverage"] = json!(if p["injected"][0].is_null() {
                "no-evidence"
            } else {
                "unverified"
            });
            p["answerExcerpt"] = Value::Null
        }
    }
}

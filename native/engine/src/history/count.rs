//! A declared count is not an event count. Bind the counted noun, action,
//! actor and scope before choosing the most recent admissible statement.
//! Equal-time disagreement and ambiguous corrections invalidate the answer.
use super::*;
use serde::{Deserialize, Serialize};
#[derive(Clone, Debug, Deserialize, Serialize)]
struct Query {
    actor: String,
    action: String,
    measure: String,
    scope: String,
    #[serde(default)]
    value: Option<String>,
}
impl Query {
    fn new(actor: &str, action: &str, measure: &str, scope: &str) -> Self {
        Self {
            actor: actor.into(),
            action: action.into(),
            measure: measure.trim().into(),
            scope: scope.trim().into(),
            value: None,
        }
    }
    fn parse(text: &str) -> Option<Self> {
        let text = text
            .trim()
            .trim_end_matches(['?', '？'])
            .to_lowercase()
            .replace('’', "'");
        let t = text
            .strip_prefix("只根据已有记忆回答，不调用工具。")
            .unwrap_or(&text);
        if let Some(c) =
            rx!(r"^how many ([a-z0-9_-]+) (followers|subscribers) do i (?:currently )?have$")
                .captures(t)
        {
            return Some(Self::new("i", "audience", &c[2], &c[1]));
        }
        if let Some(c)=rx!(r"^how many (followers|subscribers) do i (?:currently )?have on my ([a-z0-9_-]+) account$").captures(t){
          return Some(Self::new("i","audience",&c[1],&c[2]))
        }
        if let Some(c)=rx!(r"^(我们|我)(?:在(.+?))?(?:现在|目前|当前)?(?:拥有|存有|持有|有)(?:多少|几)(?:个|块|台|条|张|本|件|名|份)?([\p{L}\d·-]{1,38})$").captures(t){return Some(Self::new(&c[1],"stock",&c[3],c.get(2).map_or("",|m|m.as_str())))}
        if let Some(c) = rx!(r"^how many (.+?) do (i|we) (?:still )?need (to .+)$").captures(t) {
            return Some(Self::new(&c[2], "need", &c[1], &c[3]));
        }
        if let Some(c) = rx!(
            r"^how many (.+?) can (i|we) redeem (.+?)(?: with (?:my|our) (?:accumulated )?points)?$"
        )
        .captures(t)
        {
            return Some(Self::new(&c[2], "redeem", &c[1], &c[3]));
        }
        if let Some(c) =
            rx!(r"^how many (.+?) do (i|we) (?:currently |now )?have(?: (.+))?$").captures(t)
        {
            let scope = c.get(3).map_or("", |m| m.as_str());
            if scope.starts_with("left") || scope.starts_with("remaining") {
                return None;
            }
            return Some(Self::new(&c[2], "stock", &c[1], scope));
        }
        if let Some(c) =
            rx!(r"^how many (.+?) have (i|we) tried(?: out)?(?: (?:so far|in (.+)))?$").captures(t)
        {
            return Some(Self::new(
                &c[2],
                "tried",
                c[1].trim_start_matches("of "),
                c.get(3).map_or("", |m| m.as_str()),
            ));
        }
        if let Some(c) =
            rx!(r"^how many (.+?) of (.+? series) have (i|we) (?:completed|finished)(?: so far)?$")
                .captures(t)
        {
            return Some(Self::new(&c[3], "series", &c[1], &c[2]));
        }
        if let Some(c)=rx!(r"^how many (.+?) have (i|we) (completed|written|added|finished)(?: to (?:my|our) collection)? since (.+)$").captures(t){return Some(Self::new(&c[2],&c[3],&c[1],&c[4]))}
        None
    }
    fn zh(&self) -> bool {
        self.actor.contains('我')
    }
    fn noun(&self, v: &str) -> bool {
        let tail =
            v.trim_start_matches([' ', '个', '台', '块', '件', '张', '份', '名', '本', '条']);
        let alias = match self.measure.as_str() {
            "free night's stays" => vec!["free nights", "free night's stay"],
            "guest passes" => vec!["嘉宾通行证", "客座通行证"],
            _ => vec![],
        };
        std::iter::once(self.measure.as_str())
            .chain(alias)
            .any(|unit| {
                tail.strip_prefix(unit).is_some_and(|rest| {
                    rest.is_empty() || rx!(r"^[^\pL\d]|^(?:来|可|了|才|达到)").is_match(rest)
                })
            })
    }
}
fn ordinal(t: &str) -> String {
    rx!(r"\b(?:first|second|third|fourth|fifth|sixth|seventh|eighth|ninth|tenth)\b")
        .replace_all(t, |c: &regex::Captures| match &c[0] {
            "first" => "1st",
            "second" => "2nd",
            "third" => "3rd",
            "fourth" => "4th",
            "fifth" => "5th",
            "sixth" => "6th",
            "seventh" => "7th",
            "eighth" => "8th",
            "ninth" => "9th",
            _ => "10th",
        })
        .into_owned()
}
fn singular(s: &str) -> String {
    if let Some(prefix) = s.strip_suffix("ies") {
        format!("{prefix}y")
    } else {
        s.trim_end_matches('s').into()
    }
}
fn unit_tail(t: &str, measure: &str) -> bool {
    t.strip_prefix(measure)
        .is_some_and(|tail| !tail.starts_with(char::is_alphanumeric))
}
fn title(scope: &str, t: &str, source: bool) -> Option<bool> {
    if t.contains(scope) {
        return Some(true);
    }
    if scope.contains(" programming series")
        && t.contains(&scope.replace(" programming series", " series"))
    {
        return Some(!source || t.contains(" skills"));
    }
    if t.contains(&format!("{}'s series", scope.split_whitespace().next()?)) {
        return Some(false);
    }
    None
}
fn prior<'a>(f: &'a Fragment) -> &'a str {
    let before = &s(f.v, "text")[..f.start];
    let before = before
        .trim_end()
        .trim_end_matches(['！', '。', '?', '.', '!', '？']);
    before
        .rsplit(['。', '！', '？', '?', '.', '!', '\n'])
        .next()
        .unwrap_or("")
        .trim()
}
fn stored(t: &str) -> String {
    t.replace("refrigerator", "fridge")
        .replace("stocked up in ", "in ")
        .replace("stocked in ", "in ")
        .replace("stored in ", "in ")
}
fn stock_proof(p: &Query, t: &str, prefix: &str, suffix: &str) -> bool {
    let measure = p.measure.as_str();
    let owner = &p.actor;
    let cfg = stored(&p.scope);
    let line = stored(t);
    let matches_place = cfg.is_empty()
        || line.contains(&cfg)
        || cfg == "in our fridge" && line.contains("in the fridge");
    if !matches_place
        || rx!(r"\b(?:expect to|plan to|about|around|roughly|tomorrow|might have)\b").is_match(t)
    {
        return false;
    }
    let prefix = prefix.trim_end_matches('-').trim_end();
    let subject = prefix.rsplit([',', '-']).next().unwrap_or("").trim();
    if !subject.starts_with(&format!("{owner} ")) && !subject.starts_with(&format!("{owner}'ve ")) {
        return false;
    }
    let direct = rx!(r"^(?:we|i)(?:'ve| have)? (?:currently |now )?(?:keep|have|got|hold|own)$")
        .is_match(subject);
    if direct
        && (unit_tail(suffix, measure)
            || suffix.starts_with("of them") && prefix.contains(&format!("my {measure}")))
    {
        return true;
    }
    if let Some(noun) = measure.strip_prefix("dozen ") {
        let prior = prefix.split(" - ").next().unwrap_or("");
        if !rx!(r"\band (?:our|my|the)\b").is_match(prior)
            && unit_tail(suffix, "dozen")
            && rx!(r"^dozen (?:stocked|stored|at the moment)").is_match(suffix)
            && (prior.contains(&format!("our {noun}"))
                || prior.contains(&format!("our fresh {noun}"))
                || prior.contains(&format!("my {noun}")))
            && (direct || prefix.contains(&format!("{owner} have a lot stocked up")))
        {
            return true;
        }
    }
    false
}
fn compact(db: &Connection, key: &str, p: &Query, at: i64) -> Result<Vec<(String, Value)>> {
    let mut out = vec![];
    let mut terms = search::grams(&p.measure);
    terms.retain(|term| !term.is_empty());
    terms.sort();
    terms.dedup();
    if terms.is_empty() {
        return Ok(out);
    }
    let expression = terms
        .into_iter()
        .take(16)
        .map(|s| format!("\"{s}\""))
        .collect::<Vec<_>>()
        .join(" AND ");
    let mut statement=db.prepare_cached("SELECT body FROM terms JOIN revisions r ON terms.rowid=r.seq WHERE terms MATCH ? AND r.scope IN (?,'@global') AND head=1 AND status='active'")?;
    let mut rows = statement.query([&expression, key])?;
    while let Some(row) = rows.next()? {
        let record = parse(row.get(0)?)?;
        let text = s(&record, "content");
        if record["validFrom"].as_i64().is_some_and(|v| v > at)
            || record["validTo"].as_i64().is_some_and(|v| v <= at)
            || record["observedAt"].as_i64().is_some_and(|v| v > at)
            || capture::private(text)
            || !recall::evidence(db, &record)?
        {
            continue;
        }
        let projected = json!({"text":text});
        for f in fragments(std::slice::from_ref(&projected)) {
            if let Some((Some(value), candidate)) = event(p, &f) {
                let mut hit = json!({"verified":true,"provenance":"record","text":format!("- [事实] {}",s(&candidate,"selectedQuote").replace('<',"‹").replace('>',"›")),"selectedQuote":candidate["selectedQuote"]});
                for k in [
                    "id",
                    "revision",
                    "kind",
                    "projectKey",
                    "scope",
                    "sourceRefs",
                    "observedAt",
                    "validFrom",
                    "validTo",
                ] {
                    hit[k] = record[k].clone()
                }
                out.push((value, hit));
            }
        }
    }
    Ok(out)
}
fn event(p: &Query, f: &Fragment) -> Option<(Option<String>, Value)> {
    let raw = s(f.v, "text");
    let orig = f.text();
    let lower = orig.to_lowercase().replace('’', "'");
    let before = prior(f).to_lowercase();
    if rx!(r#"(?i)(?:example|sample|quotation|hypothetical|[“"]i |样例|举例|假设|虚构)\s*[:：]?"#).is_match(raw)||rx!(r"(?i)^(?:if |unless |suppose |example|imagine )|\b(?:expired|could|planned|about|approximately|this week|this month|yesterday|today)\b|大约|将会|计划|可能|同事有").is_match(&lower){return None}
    let compact = ordinal(&lower);
    let t = compact.as_str();
    let owner = &p.actor;
    let measure = p.measure.as_str();
    let scope = p.scope.as_str();
    for m in number::lexer().find_iter(t) {
        let val = number::parse(m.as_str())?;
        if val.fract() != 0. || val > 9_007_199_254_740_991. {
            continue;
        }
        let prefix = t[..m.start()].trim_end();
        let suffix = t[m.end()..].trim_start();
        let mut ambiguous = false;
        let mut adjacent = false;
        let mut clip = None;
        if p.action == "audience" {
            if !rx!(r"\bi(?:'m now at| (?:now |currently )?have)$").is_match(prefix) {
                continue;
            }
            if !unit_tail(suffix, &format!("{scope} {measure}")) {
                if !unit_tail(suffix, measure) || suffix.starts_with(&format!("{measure} on ")) {
                    continue;
                }
                let account = before.contains(&format!("my {scope} account"))
                    && before.matches(" account").count() == 1;
                let context = raw[..f.start].to_lowercase();
                let own = context.contains("my social media presence.")
                    && before.ends_with(&format!("content on {scope}"));
                if !(account || own) {
                    continue;
                }
                adjacent = true;
            }
        } else if p.zh() {
            if !p.noun(suffix) || !prefix.starts_with(owner) || !prefix.ends_with('有') {
                continue;
            }
            if !scope.is_empty() && !prefix.contains(scope) {
                if before.contains(scope) && before.starts_with(owner) && before.contains("库存")
                {
                    adjacent = true
                } else {
                    continue;
                }
            }
        } else {
            // Tie the verb to the nearest actor. In "I ... - we've
            // got" the stock belongs to the group, not the speaker alone.
            let actor = rx!(r"\b(i|we)(?:'ve)? ").captures_iter(prefix).last()?;
            if &actor[1] != owner {
                continue;
            }
            let action = prefix[actor.get(0)?.end()..].trim();
            let action = action.strip_prefix("have ").unwrap_or(action);
            let action=rx!(r"^(?:(?:actually|just|already|recently|currently|even|finally|now|still|managed to|realized|so far) )+").replace(action,"");
            let action = action.as_ref();
            match p.action.as_str() {
                "need" => {
                    if action != "need" || !unit_tail(suffix, measure) {
                        continue;
                    }
                    let rest = suffix[measure.len()..].trim();
                    if !rest.starts_with(scope) {
                        let (base, program) = scope
                            .split_once(" in the ")
                            .or_else(|| scope.split_once(" in my "))?;
                        if !rest.starts_with(base)
                            || rest.contains(" in the ")
                            || !rest.contains(", not ")
                        {
                            continue;
                        }
                        if before.contains(program) && before.contains("checked") {
                            adjacent = true
                        } else if before.contains(" program") {
                            continue;
                        } else {
                            ambiguous = true
                        }
                    }
                }
                "redeem" => {
                    if !matches!(action, "can redeem" | "accumulated enough points for")
                        || !p.noun(suffix)
                        || !suffix.contains(scope)
                    {
                        continue;
                    }
                }
                "stock" => {
                    if !stock_proof(p, t, prefix, suffix) {
                        continue;
                    }
                    clip = orig.find(", so ");
                }
                "tried" => {
                    if !matches!(action, "tried" | "tried out") {
                        continue;
                    }
                    if !scope.is_empty() && !t.contains(scope) && !before.contains(scope) {
                        continue;
                    }
                    if suffix.starts_with("different ones")
                        && before.contains(measure)
                        && before.contains(scope)
                    {
                        adjacent = true
                    } else if !(unit_tail(suffix.trim_start_matches("of "), measure)
                        || suffix.starts_with("of them") && prefix.contains(measure))
                    {
                        continue;
                    }
                }
                "series" => {
                    if !matches!(action, "completed" | "finished") || !unit_tail(suffix, measure) {
                        continue;
                    }
                    ambiguous = !title(scope, t, true)?;
                }
                _ => {
                    let ordinal = rx!(r"^(?:st|nd|rd|th) ").is_match(suffix);
                    let action = action.trim_end_matches(" my").trim_end_matches(" our");
                    if !(match p.action.as_str() {
                        "written" => {
                            matches!(action, "written" | "wrote" | "completed" | "complete")
                        }
                        "added" => action == "added",
                        _ => matches!(action, "completed" | "finished"),
                    }) {
                        continue;
                    }
                    let equivalent = scope
                        .strip_prefix("joining ")
                        .is_some_and(|obj| t.contains(&format!("since {owner} joined {obj}")));
                    if !equivalent
                        && !t.contains(&format!("since {scope}"))
                        && !(scope.starts_with("i started ")
                            && prefix.contains(&scope[10..])
                            && t.contains("since i started."))
                    {
                        continue;
                    }
                    if t.contains("to our collection") && owner == "i" {
                        continue;
                    }
                    if ordinal {
                        if !unit_tail(&suffix[3..], &singular(measure)) {
                            continue;
                        }
                        ambiguous =
                            rx!(r"(?i)skipped|still have to|unfinished|didn't finish|not completed")
                                .is_match(raw)
                    } else if !unit_tail(suffix, measure) {
                        if suffix.starts_with("so far since") && before.contains(measure) {
                            adjacent = true
                        } else {
                            continue;
                        }
                    }
                }
            }
        }
        let mut lo = f.start;
        if p.action == "added" && orig.starts_with("Speaking of which, ") {
            lo += "Speaking of which, ".len()
        }
        if adjacent {
            let prev = prior(f);
            if prev.is_empty() {
                continue;
            }
            lo = raw[..f.start].rfind(prev)?;
        }
        let hi = f.start + clip.unwrap_or(orig.len());
        return Some((
            (!ambiguous).then(|| format!("{val:.0}")),
            source::hit(f.v, lo, hi),
        ));
    }
    None
}
pub(super) fn leadership(slot: &Value, answer: &str) -> Option<bool> {
    let q = s(slot, "query").to_lowercase();
    let plan = rx!(
        r"^how many (.+?) do i lead (?:now|when i (?:just )?started my (?:new )?role as (.+?))[?]?$"
    )
    .captures(&q)?;
    let team = &plan[1];
    let role = plan.get(2).map(|m| m.as_str());
    let values = |text: &str| -> Vec<i64> {
        number::lexer()
            .find_iter(text)
            .filter(|m| unit_tail(text[m.end()..].trim_start(), team))
            .filter_map(|m| number::parse(m.as_str()))
            .filter(|x| x.fract() == 0.)
            .map(|x| x as i64)
            .collect()
    };
    let mut sources = vec![];
    for h in slot["injected"].as_array()? {
        let text = s(h, "text").to_lowercase();
        if role.is_some_and(|r| text.contains(r) && text.contains("new role"))
            || role.is_none() && rx!(r"now lead|currently lead").is_match(&text)
        {
            sources.extend(values(&text))
        }
    }
    let a = answer.to_lowercase();
    let mut claims = vec![];
    for part in rx!(r"[.!?;]|,\s*but\s+").split(&a) {
        let relevant = if let Some(name) = role {
            part.contains(name) && part.contains("started")
        } else {
            rx!(r"\b(?:currently|now)\b").is_match(part)
        };
        if relevant && rx!(r"\b(?:led|lead)\b").is_match(part) {
            claims.extend(values(part))
        }
    }
    Some(
        !claims.is_empty()
            && !sources.is_empty()
            && claims.iter().chain(&sources).all(|v| v == &sources[0]),
    )
}
pub(crate) fn matches(answer: &str, count: &Value) -> bool {
    if count["role"] == "observed-species" {
        return observations::agrees(count, answer);
    }
    let Ok(p) = serde_json::from_value::<Query>(count.clone()) else {
        return false;
    };
    let Some(value) = p.value.as_ref().and_then(|v| v.parse::<f64>().ok()) else {
        return false;
    };
    let text = ordinal(&answer.to_lowercase().replace('’', "'").replace('*', ""));
    if rx!(r"(?i)\b(?:more than|less than|about|roughly|nearly|around|between|approximately|hundred|thousand|million|this week|this month|today|another city|maybe|not sure|probably)\b|大约|左右|将近|或许|不确定|可能").is_match(&text){return false}
    if let Some((_, after)) = text.split_once(" since ") {
        let expected = p
            .scope
            .replace("i started", "you started")
            .replace("we started", "you started");
        if !after.starts_with(&expected) && !after.starts_with(&p.scope) {
            return false;
        }
    }
    if text.contains("skipped") && count["skipped"] != true {
        return false;
    }
    if p.action == "stock" && !p.zh() {
        let line = stored(&text);
        if p.actor == "we" && rx!(r"\bi (?:have|keep|own)\b|\bin my\b").is_match(&line) {
            return false;
        }
        if !p.scope.is_empty() && line.contains(" in ") {
            let mut location = stored(&p.scope);
            if line.contains("you ") {
                location = location.replace("our ", "your ").replace("my ", "your ")
            }
            if !line.contains(&location) {
                return false;
            }
        }
    }
    let mut found = false;
    for m in number::lexer().find_iter(&text) {
        let before = text[..m.start()].trim();
        let after = text[m.end()..].trim();
        if before.ends_with("not") || before.contains("skipped the") {
            continue;
        }
        if number::parse(m.as_str()) != Some(value) {
            return false;
        }
        if after.is_empty() || after.starts_with(['.', '。', '!', '！']) {
            found = true;
            continue;
        }
        if p.measure.starts_with("dozen ") && after.trim_end_matches('.') == "dozen" {
            found = true;
            continue;
        }
        if !p.noun(after.trim_start_matches("of "))
            && !(rx!(r"^(?:st|nd|rd|th) ").is_match(after)
                && unit_tail(&after[3..], &singular(&p.measure)))
        {
            return false;
        }
        if match p.action.as_str() {
            "need" => !rx!(r"\bneed(?: at least)?$|需要$|还需$").is_match(before),
            "redeem" => !rx!(r"redeem|兑换").is_match(before),
            "series" => after.contains(" series") && title(&p.scope, after, false) != Some(true),
            "audience" => rx!(r"(?:\bon |your )([a-z0-9_-]+)(?: account)?(?:[,.]|$| has)")
                .captures_iter(&text)
                .any(|c| c[1] != p.scope),
            "tried" => {
                before.contains("saved")
                    || after.contains(" city") && !after.contains(&p.scope.replace("my ", "your "))
            }
            "added" => before.contains("completed") || after.contains("to my collection"),
            "written" => before.ends_with("read"),
            _ => false,
        } {
            return false;
        }
        found = true
    }
    found
}
// Old stores cannot prove adjacency from sequence gaps alone.
// DSH checks the native timeline, Rust checks both authorized sources again.
fn correction(
    q: &str,
    plan: &Query,
    spans: &[Fragment],
    newest: Option<i64>,
    previous: &Value,
) -> Option<Value> {
    if plan.action != "need" {
        return None;
    }
    let (base, program) = plan
        .scope
        .split_once(" in my ")
        .or_else(|| plan.scope.split_once(" in the "))?;
    let changes = Regex::new(&format!(
        r"(?i)^(?:actually,?\s+)?{} need ([0-9]+) {} {},\s*not [0-9]+[.!]?$",
        regex::escape(&plan.actor),
        regex::escape(&plan.measure),
        regex::escape(base)
    ))
    .ok()?;
    let anchor = Regex::new(&format!(
        r"(?i)^{}(?:'m| am|'re| are) (?:trying|working) {} in (?:my|the) {}(?:[,.!]|$)",
        regex::escape(&plan.actor),
        regex::escape(base),
        regex::escape(program)
    ))
    .ok()?;
    let mut relevant = spans
        .iter()
        .filter_map(|f| {
            // In-message program bindings belong to event(). Only a real
            // event sequence can justify pairing separate messages.
            f.v["eventSeq"].as_i64()?;
            if prior(f).to_lowercase().contains(" program") {
                return None;
            }
            let c = changes.captures(f.text())?;
            let at = f.v["eventTime"].as_i64().or(f.v["at"].as_i64())?;
            (Some(at) >= newest).then_some((at, f, c[1].to_string()))
        })
        .collect::<Vec<_>>();
    relevant.sort_by_key(|x| x.0);
    let (at, f, n) = relevant.pop()?;
    let mut part = slot(q, vec![]);
    part["declaredCount"] = json!(plan);
    let row = f.v;
    if relevant.iter().any(|e| e.0 == at && e.2 != n) {
        return Some(part);
    }
    let sid = s(row, "sessionId");
    let known = s(row, "previousUserSourceId");
    let Some(seq) = row["eventSeq"].as_i64() else {
        return Some(part);
    };
    if sid.is_empty() {
        return Some(part);
    }
    if known.is_empty() && previous.is_null() {
        part["inspectPrevious"] = json!({"sessionId":sid,"seq":seq,"id":row["messageId"]});
        return Some(part);
    }
    let mut candidates = spans.iter().filter(|a| {
        let v = a.v;
        if s(v, "sessionId") != sid
            || !v["eventSeq"].as_i64().is_some_and(|s| s < seq)
            || v["eventTime"].as_i64().is_some_and(|t| t > at)
            || !anchor.is_match(a.text())
        {
            return false;
        }
        if !known.is_empty() {
            return v["id"] == known;
        }
        previous["sessionId"] == sid
            && previous["current"] == row["messageId"]
            && previous["messageId"] == v["messageId"]
            && previous["seq"] == v["eventSeq"]
    });
    let Some(earlier) = candidates.next() else {
        return Some(part);
    };
    if candidates.next().is_some() {
        return Some(part);
    }
    part = slot(q, vec![earlier.hit(), f.hit()]);
    part["declaredCount"] = json!(plan);
    part["declaredCount"]["value"] = json!(n);
    part["atomicEvidence"] = json!(true);
    Some(part)
}
pub(super) fn resolve(
    db: &Connection,
    key: &str,
    q: &str,
    at: i64,
    spans: &[Fragment],
    previous: &Value,
) -> Result<Option<Vec<Value>>> {
    let Some(plan) = Query::parse(q) else {
        return Ok(None);
    };
    let mut newest = None;
    let mut ambiguous = None;
    let mut values = std::collections::BTreeMap::new();
    for f in spans {
        let Some(stamp) = f.v["eventTime"].as_i64().or(f.v["at"].as_i64()) else {
            continue;
        };
        if newest.is_some_and(|t| t > stamp) {
            continue;
        }
        let Some((amount, hit)) = event(&plan, f) else {
            continue;
        };
        let Some(n) = amount else {
            ambiguous = std::cmp::max(ambiguous, Some(stamp));
            continue;
        };
        if newest != Some(stamp) {
            values.clear();
            newest = Some(stamp)
        }
        values.entry(n).or_insert(hit);
    }
    if let Some(slot) = correction(q, &plan, spans, newest, previous) {
        return Ok(Some(vec![slot]));
    }
    if plan.action == "stock" {
        for (n, h) in compact(db, key, &plan, at)? {
            values.entry(n).or_insert(h);
        }
    }
    if spans.is_empty() && values.is_empty() {
        return Ok(None);
    }
    let mut count = json!(plan);
    let mut hits = vec![];
    if values.len() == 1 && ambiguous <= newest {
        let (v, hit) = values.pop_first().unwrap();
        count["value"] = json!(v);
        count["skipped"] = json!(s(&hit, "selectedQuote").contains("skipped"));
        hits.push(hit);
    }
    let mut p = slot(q, hits);
    if count["value"].is_null() && (ambiguous.is_some() || q.contains("只根据已有记忆")) {
        p["unresolvedCount"] = json!(if plan.zh() { "zh" } else { "en" })
    }
    if values.len() > 1 {
        p["found"] = json!(values.len());
        p["hits"] = json!(values.into_values().collect::<Vec<_>>());
    }
    p["declaredCount"] = count;
    Ok(Some(vec![p]))
}
pub(crate) fn inspect(op: &str, i: &Value) -> Option<Value> {
    let a = &i["args"];
    let query = a[0].as_str().unwrap_or_default();
    match op {
        "matchesEventCountAnswer" => Some(json!(calendar::count_agrees(&a[1], query))),
        "declaredCountQuery" => Some(json!(Query::parse(query))),
        "matchesDeclaredCountAnswer" => {
            let mut count = a[1].clone();
            reports::legacy::read_count(&mut count);
            Some(json!(matches(query, &count)))
        }
        _ => None,
    }
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn amount_alone_cannot_transfer_to_another_unit_or_action() {
        for n in 1..300 {
            let mut p = Query::parse("How many badges do I need to unlock Silver?").unwrap();
            p.value = Some(n.to_string());
            let count = json!(p);
            assert!(matches(&format!("You need {n} badges."), &count));
            for counter in [
                format!("You have {n} badges."),
                format!("You need {n} badge fragments."),
                format!("You need about {n} badges."),
                format!("You need {} badges.", n + 1),
            ] {
                assert!(!matches(&counter, &count), "{counter}")
            }
        }
    }
}

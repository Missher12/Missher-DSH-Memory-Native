//! Question interpretation and retrieval over authorized verbatim evidence.
use super::*;
pub(crate) mod advice;
pub(crate) mod binding;
pub(crate) mod brief;
pub(crate) mod calendar;
pub(crate) mod count;
pub(crate) mod coverage;
mod derived;
pub(crate) mod embeddings;
pub(crate) mod fields;
pub(crate) mod handoff;
pub(crate) mod interval;
mod measure;
pub(crate) mod notes;
mod number;
mod observations;
pub(crate) mod packing;
pub(crate) mod parameter;
pub(crate) mod passages;
mod personal;
mod place;
pub(crate) mod planning;
pub(crate) mod quantity;
pub(crate) mod race;
mod routine;
pub(crate) mod saved;
pub(crate) mod selection;
pub(crate) mod selector;
pub(crate) mod source;
mod state;
pub(crate) mod title;
mod unit;
pub(crate) mod work;

macro_rules! rx {
    ($p:literal) => {{
        static RE: LazyLock<Regex> = LazyLock::new(|| Regex::new($p).unwrap());
        &*RE
    }};
}
pub(super) use rx;
#[derive(Copy, Clone)]
struct Fragment<'a> {
    v: &'a Value,
    start: usize,
    end: usize,
}
impl Fragment<'_> {
    fn text(&self) -> &str {
        &s(self.v, "text")[self.start..self.end]
    }
    fn hit(&self) -> Value {
        source::hit(self.v, self.start, self.end)
    }
}
fn fragments(rows: &[Value]) -> Vec<Fragment<'_>> {
    let mut all = vec![];
    for v in rows {
        let text = s(v, "text");
        let mut offset = 0;
        let mut add = |end| {
            let piece = &text[offset..end];
            // Keep offsets in the original message when a permitted command wraps
            // an assertion. Instructions and private turns are still excluded.
            let raw = piece.trim();
            let trim = if offset == 0 && v["remembered"] == true {
                share::contract::explicit(raw).unwrap_or(raw)
            } else {
                raw
            };
            let start = offset + piece.len() - piece.trim_start().len()
                + (trim.as_ptr() as usize - raw.as_ptr() as usize);
            offset = end;
            let quote =
                rx!(r"(?i),\s*(?:have|do|did|can|could|would|will|are|were)\s+you\b[^?？]*[?？]$")
                    .replace(trim, "");
            let quote = quote.trim_end();
            if quote.encode_utf16().count()<=3 || rx!(r#"(?i)^(?:[>"'“‘「『]|引用|假设|示例|举例|例如|虚构|请|帮我|(?:if|unless|suppose|imagine|assuming|hypothetically|what|which|who|where|when|why|how|please|tell me)\b)|[?？]|(?:是什么|是多少|为什么|多少|多久|吗|呢)[。\s]*$"#).is_match(quote){return}
            all.push(Fragment {
                v,
                start,
                end: start + quote.len(),
            })
        };
        for (i, c) in text.char_indices() {
            if c == '.'
                && rx!(r"(?i)^(?:dr|mr|mrs|ms|prof|sr|jr)$")
                    .is_match(text[..i].split_whitespace().next_back().unwrap_or(""))
            {
                continue;
            }
            if "。！？!?\n".contains(c)
                || c == '.' && text[i + 1..].chars().next().is_none_or(char::is_whitespace)
            {
                add(i + c.len_utf8())
            }
        }
        add(text.len());
    }
    all
}
fn unsure(t: &str) -> bool {
    rx!(r"(?i)n['’]t\b|\b(?:if|unless|maybe|might|would|could|imagined?|fictional|fictitious|pretend|said|told|quoted|reported|example|not|never|planned?|considering|instead of)\b|假设|可能|准备|打算|计划|拟将|曾想|示例|举例|虚构|据说|转述|并非|不是|\b(?:reads?|says?|wrote|writes?|transcript|quotation)\s*[:：]|(?:同事|稿件|文档|脚本|样例|测试稿)(?:中|里)?(?:写着|写道|说)\s*[:：]").is_match(t)
}
fn slot(query: &str, hits: Vec<Value>) -> Value {
    json!({"query":query,"found":hits.len(),"injected":hits})
}
fn terms(q: &str) -> Vec<String> {
    rx!(r"(?i)[a-z0-9]+")
        .find_iter(q)
        .map(|m| m.as_str().to_ascii_lowercase())
        .filter(|word| {
            !matches!(
                word.as_str(),
                "of" | "a"
                    | "an"
                    | "the"
                    | "at"
                    | "by"
                    | "how"
                    | "my"
                    | "our"
                    | "in"
                    | "into"
                    | "inside"
                    | "i"
                    | "do"
                    | "did"
                    | "does"
                    | "is"
                    | "are"
                    | "was"
                    | "were"
                    | "to"
                    | "from"
                    | "which"
                    | "what"
                    | "why"
                    | "when"
                    | "where"
                    | "who"
                    | "have"
                    | "had"
                    | "we"
                    | "on"
                    | "it"
            )
        })
        .map(|word| {
            word.strip_suffix("ed")
                .filter(|x| x.len() > 3)
                .unwrap_or(&word)
                .to_owned()
        })
        .collect()
}
fn named(q: &str, spans: &[Fragment]) -> Option<Vec<Value>> {
    let wanted = terms(q);
    if wanted.len() < 2 {
        return None;
    }
    let mut hits = vec![];
    for span in spans {
        let t = span.text();
        if unsure(t) {
            continue;
        }
        let words = terms(t);
        if wanted.iter().all(|x| words.contains(x)) {
            hits.push(span.hit())
        }
    }
    if hits.is_empty() {
        None
    } else {
        Some(vec![slot(q, hits)])
    }
}
pub fn lookup(
    db: &Connection,
    key: &str,
    q: &str,
    at: i64,
    zone: &str,
    previous: &Value,
    include_passages: bool,
) -> Result<Option<Vec<Value>>> {
    if let Some(parts) = saved::resolve(db, key, q, at, include_passages)? {
        return Ok(Some(parts));
    }
    if let Some(c) =
        rx!(r"^(.+?项目)(?:最终)?把.+?交给哪款(.+?产品)、哪个版本[?？](.+?项目的.+?)及版本是什么")
            .captures(q)
    {
        let mut parts = vec![];
        for title in [format!("{}的{}", &c[1], &c[2]), c[3].to_owned()] {
            for suffix in ["", "版本"] {
                let mut p = slot(&format!("{title}{suffix}"), vec![]);
                p["productPair"] = json!(true);
                parts.push(p)
            }
        }
        return Ok(Some(parts));
    }
    if let Some(slots) = work::coding_evidence(db, key, q, at)? {
        return Ok(Some(slots));
    }
    if let Some(slots) = work::lookup(db, key, q, at)? {
        return Ok(Some(slots));
    }
    if let Some(slots) = binding::join(db, key, q, at)? {
        return Ok(Some(slots));
    }
    if let Some(slots) = parameter::dated(db, key, q, at)? {
        return Ok(Some(slots));
    }
    let rows = source::authorized(db, key, at)?;
    if let Some(parts) = title::resolve(db, key, q, at, &rows)? {
        return Ok(Some(parts));
    }
    // A single present-tense configuration field with no authorized
    // passage cannot resolve to a race, count or interval. Use the same
    // note and parameter selectors as a miss, including conflict checks.
    if rows.is_empty() && rx!(r"^[\p{Han}]{2,22}(?:网关|队列|数据库|服务|插件)的?(?:对外|对内|内网|外网|公网|生产|测试|开发|灰度|预发布)?(?:端口|超时时间|超时|重试上限|重试间隔|工作线程|并发线程|圆角)(?:是|为)?(?:多少|几秒|几次)[?？]?$").is_match(q) {
        return Ok(None)
    }
    let spans = fragments(&rows);
    if let Some(p) = quantity::expenses::resolve(q, at, zone, &spans) {
        return Ok(Some(p));
    }
    if let Some(parts) = place::resolve(db, key, q, at, &spans)? {
        return Ok(Some(parts));
    }
    if let Some(slots) = interval::documents::chinese(db, key, q, at, &spans)? {
        return Ok(Some(slots));
    }
    if let Some(slots) = interval::documents::personal(q, &rows) {
        return Ok(Some(slots));
    }
    if let Some(p) = race::resolve(q, at, zone, &spans) {
        return Ok(Some(p));
    }
    if let Some(p) = observations::lookup(q, &spans) {
        return Ok(Some(p));
    }
    if let Some(part) = derived::resolve(q, &spans) {
        return Ok(Some(vec![part]));
    }
    if let Some(slots) = quantity::receipts::resolve(q, &spans) {
        return Ok(Some(slots));
    }
    if let Some(slots) = quantity::resolve(db, key, q, at, &rows)? {
        return Ok(Some(slots));
    }
    if let Some(slots) = count::resolve(db, key, q, at, &spans, previous)? {
        return Ok(Some(slots));
    }
    if rows.is_empty() {
        return Ok(None);
    }
    if let Some(slots) = routine::resolve(q, &spans) {
        return Ok(Some(slots));
    }
    if let Some(slots) = interval::resolve(q, at, zone, &spans) {
        return Ok(Some(slots));
    }

    if let Some(slots) = unit::select(q, &spans) {
        return Ok(Some(slots));
    }
    if let Some(slots) = state::previous(q, &spans) {
        return Ok(Some(slots));
    }
    if let Some(slots) = personal::lookup(q, &spans).or_else(|| personal::adjacent(q, &spans)) {
        return Ok(Some(slots));
    }
    if let Some(mut slots) = fields::originals(q, &spans) {
        if slots.len() > 1
            && let Some(records) = parameter::search(db, key, q, at)?
            && records.len() == slots.len()
        {
            // Preserve each field independently. A recalled question, or
            // another task's answer, cannot satisfy a missing field.
            for (p, record) in slots.iter_mut().zip(records) {
                if record["found"].as_u64().unwrap_or(0) > 0 {
                    *p = record;
                } else if p["found"] == 1 {
                    let query = s(p, "query");
                    let owner = recall::subject(query);
                    let short = query.trim_start_matches(&owner).trim();
                    let prompt = if let Some(m) = rx!(r"快照|备份|归档").find(query) {
                        format!("{} {}", &query[..m.end()], query[m.end()..].trim())
                    } else {
                        format!("{owner} {short}")
                    };
                    let tokens = context::tokens(s(&p["injected"][0], "selectedQuote"));
                    p["deepSource"] = json!({"query":prompt,"tokens":tokens});
                }
            }
        }
        return Ok(Some(slots));
    }
    if let Some(slots) = advice::grounded(db, key, at, q, &spans, include_passages)? {
        return Ok(Some(slots));
    }
    if let Some(slots) = measure::resolve(q, &spans) {
        return Ok(Some(slots));
    }
    if let Some(slots) = calendar::resolve(q, at, zone, &spans) {
        return Ok(Some(slots));
    }
    if let Some(p) = fields::codename(q, &spans) {
        return Ok(Some(vec![p]));
    }
    if q.matches(['?', '？']).count() > 1 {
        let mut resolved = false;
        let mut combined = vec![];
        for part in q
            .split_inclusive(['?', '？'])
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            if let Some(mut slots) = fields::originals(part, &spans)
                .or_else(|| personal::lookup(part, &spans))
                .or_else(|| state::previous(part, &spans))
                .or_else(|| named(part, &spans))
            {
                combined.append(&mut slots);
                resolved = true
            } else {
                let mut p = slot(part, vec![]);
                p["needsRecord"] = json!(true);
                combined.push(p);
            }
        }
        if resolved {
            return Ok(Some(combined));
        }
    }
    Ok(named(q, &spans))
}

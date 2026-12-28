//! Ground a fact in a contiguous sentence, or in a named Markdown table
//! column. Section headings reset on siblings. Never flatten a code example
//! into prose or use a retired section as a current value.
use super::*;
#[cfg(test)]
mod section_tests {
    use super::*;
    #[test]
    fn superseded_titles_are_distinct_from_revoked_subsections() {
        for title in ["# Retired procedure", "# 已停用的制度", "# 退役方案"] {
            let mut note = json!({"title":title,"status":"superseded","validFrom":100,"validTo":300,
           "body":"## Example\nNot evidence.\n## Deprecated\nOutdated.\n## 生效条款\n财务书面签字。"});
            assert_eq!(paragraphs(&note, Some(200)), ["财务书面签字。"]);
            assert!(paragraphs(&note, None).is_empty());
            note["validTo"] = Value::Null;
            assert!(paragraphs(&note, Some(200)).is_empty());
        }
    }
    #[test]
    fn single_line_proof_survives_splitting_and_headings_do_not_leak() {
        let fact = "青鸟项目的打包工具是 Build 8.4.2。";
        for prefix in [
            "",
            "# 交接\n",
            "## 历史版本\n旧配置\n## 现行\n",
            "退役配置\n--------\n旧配置\n\n当前方案\n----------\n",
            "```ini\n伪配置\n```\n",
            "> 引文\n",
        ] {
            let doc = format!("{prefix}{fact}");
            let (title, body) = doc.split_once('\n').unwrap_or((&doc, ""));
            let note = json!({"title":title,"body":body});
            assert_eq!(paragraphs(&note, None), [fact], "{prefix}");
        }
        for heading in ["## 示例", "## Deprecated", "## 已撤回", "## 草稿"] {
            let note = json!({"title":"# 当前","body":format!("{heading}\n{fact}")});
            assert!(paragraphs(&note, None).is_empty());
            assert!(paragraphs(&note, Some(1)).is_empty())
        }
    }
}

#[derive(Default)]
struct Section<'a> {
    stack: Vec<(usize, &'a str)>,
    header: Option<&'a str>,
}

// Markdown first lines often contain the entire fact. Parse them in the
// same stream as the body so a fence, quotation or heading is never
// implicitly converted to a statement by an editor or a restart.
#[derive(Clone, Copy)]
struct ProseLine<'a> {
    text: &'a str,
    depth: usize,
}
fn lines<'a>(input: impl Iterator<Item = &'a str>) -> Vec<ProseLine<'a>> {
    let mut fence = None;
    let mut out: Vec<ProseLine> = vec![];
    let mut start = 0;
    for raw in input {
        let t = raw.trim();
        if let Some((c, n)) = fence {
            let end = t.trim_start_matches(c);
            if t.len() - end.len() >= n && end.is_empty() {
                fence = None
            }
            start = out.len();
            continue;
        }
        if t.starts_with("~~~") || t.starts_with("```") {
            let c = t.chars().next().unwrap();
            fence = Some((c, t.len() - t.trim_start_matches(c).len()));
            start = out.len();
            continue;
        }
        if t.starts_with('>') || raw.starts_with("    ") || raw.starts_with('\t') {
            start = out.len();
            continue;
        }
        if t.is_empty() {
            start = out.len();
            continue;
        }
        if rx!(r"^(?:={2,}|-{2,})$").is_match(t) {
            let depth = if t.starts_with('=') { 1 } else { 2 };
            // Setext headings may contain several lines; inherit any restriction
            // across the entire heading, without allocating a concatenated title.
            if start < out.len() {
                let last = out.len() - 1;
                let k = (start..=last)
                    .rev()
                    .find(|&k| excluded(out[k].text) || historical(out[k].text))
                    .unwrap_or(last);
                let header = out[k].text;
                // A preceding independent sentence is still evidence.
                let mut first = last;
                while first > start
                    && !out[first - 1]
                        .text
                        .ends_with(['。', '.', '！', '？', '!', '?'])
                {
                    first -= 1
                }
                out.truncate(first);
                out.push(ProseLine {
                    text: header,
                    depth,
                });
            }
            start = out.len();
            continue;
        }
        if t.starts_with('#') {
            let depth = t.bytes().take_while(|c| *c == b'#').count();
            out.push(ProseLine {
                text: t[depth..].trim(),
                depth,
            });
            start = out.len();
            continue;
        }
        out.push(ProseLine { text: t, depth: 0 });
    }
    out
}
fn excluded(t: &str) -> bool {
    rx!(r"(?i)\b(?:retired|deprecated|obsolete|outdated|example|sample|draft|withdrawn|revoked)\b|废弃|废止|停用|已作废|已撤销|已撤回|退役|过期|示例|样例|草稿|草案|测试稿|已取消").is_match(t)
}
fn historical(t: &str) -> bool {
    rx!(r"(?i)\b(?:historical|archived|former|previous)\b|旧版|旧方案|历史|原来|过去|迁移前")
        .is_match(t)
}
pub(crate) fn sections(note: &Value) -> Vec<(&str, bool)> {
    let mut out = vec![];
    let mut stack = Vec::new();
    let title = s(note, "title");
    for ProseLine { text: t, depth } in lines(title.lines().chain(s(note, "body").lines())) {
        if depth != 0 {
            stack.retain(|(d, _, _)| *d < depth);
            // A retired document may be the effective policy at the date
            // requested. That permission never extends to withdrawn examples
            // or deprecated sections inside it.
            let archived_title = depth == 1
                && title.trim_start_matches('#').trim() == t
                && note["status"] == "superseded"
                && matches!((note["validFrom"].as_i64(),note["validTo"].as_i64()),(Some(a),Some(b)) if a<b)
                && rx!(r"(?i)\bretired\b|退役|停用").is_match(t)
                && !excluded(&rx!(r"(?i)\bretired\b|退役|停用").replace_all(t, ""));
            stack.push((
                depth,
                !archived_title && excluded(t),
                archived_title || historical(t),
            ));
            continue;
        }
        if t.starts_with('|')
            || excluded(t)
            || stack.iter().any(|(_, hide, _)| *hide)
            || unsure(t)
            || capture::private(t)
        {
            continue;
        }
        out.push((t, stack.iter().any(|(_, _, dated)| *dated) || historical(t)));
    }
    out
}
pub(crate) fn paragraphs(note: &Value, when: Option<i64>) -> Vec<&str> {
    sections(note)
        .into_iter()
        .filter_map(|(text, dated)| (!dated || when.is_some()).then_some(text))
        .collect()
}
pub(super) fn semantic_line(h: &mut Value, verified: bool) {
    use chrono::{Local, TimeZone};
    let date = h["asOf"]
        .as_i64()
        .and_then(|ms| Local.timestamp_millis_opt(ms).single())
        .map(|t| format!("{} 时有效", t.format("%Y-%m-%d")));
    let label = if verified {
        "知识笔记"
    } else {
        "待核实候选原文"
    };
    let text = s(h, "selectedQuote").replace('<', "‹").replace('>', "›");
    h["verified"] = json!(verified);
    h["text"] = json!(format!(
        "- [{label} · {}] {text}",
        date.as_deref().unwrap_or("现行")
    ));
}
pub(super) fn semantic_hits(
    db: &Connection,
    key: &str,
    when: Option<i64>,
    mut offer: impl FnMut(Value, &str),
) -> Result<()> {
    for note in knowledge::notes_at(db, when)? {
        let owner = store::scope(&note)?;
        if owner != key && owner != store::GLOBAL {
            continue;
        }
        let row = knowledge::record(&note);
        for text in paragraphs(&note, when) {
            let mut h = hit(&row, text, text, when);
            h["provenance"] = json!("semantic-note");
            semantic_line(&mut h, false);
            offer(h, text)
        }
    }
    Ok(())
}
fn cells(t: &str) -> Vec<&str> {
    t.trim_matches('|').split('|').map(str::trim).collect()
}
fn object(t: &str) -> Option<&str> {
    rx!(r"(?i)([\p{Han}A-Za-z0-9._-]+?\s*(?:快照|归档|备份|冷备|镜像|日志|清理任务|报表|定时任务))")
        .captures(t)
        .and_then(|c| c.get(1))
        .map(|m| m.as_str().trim_start_matches("请问"))
}
fn norm(t: &str) -> String {
    t.to_lowercase().replace([' ', '\t'], "")
}
fn hit(v: &Value, quote: &str, field: &str, at: Option<i64>) -> Value {
    let mut h = json!({"verified":true,"provenance":"note","kind":"knowledge","text":format!("- [笔记] {}",quote.replace('<',"‹").replace('>',"›")),
        "fieldQuote":field,"selectedQuote":quote,"noteFile":v["file"],"sourceRefs":[],"asOf":at});
    for k in [
        "id",
        "scope",
        "projectKey",
        "revision",
        "validFrom",
        "validTo",
    ] {
        h[k] = v[k].clone()
    }
    h
}
fn table<'a>(header: &str, line: &'a str, name: &str, kind: &str) -> Option<&'a str> {
    let keys = cells(header);
    let row = cells(line);
    if row.len() != keys.len() || !row.iter().any(|cell| norm(cell) == name) {
        return None;
    }
    let column = keys.iter().position(|cell| match kind {
        "clock" => cell.contains("时间") || cell.contains("几点"),
        "retention" => cell.contains("保留"),
        "reason" => cell.contains("原因"),
        _ => false,
    })?;
    (!row[column].is_empty()).then_some(row[column])
}
fn search(rows: &[Value], query: &str, name: &str, kind: &str, when: Option<i64>) -> (bool, Value) {
    let name = norm(name);
    let prior = rx!(r"过去|原来|以前|之前|上一版|旧版").is_match(query);
    let mut found = false;
    let mut competing_retired_version = false;
    let mut hits = std::collections::BTreeMap::new();
    let mut cadence = String::new();
    for row in rows {
        let source = s(row, "content");
        if !norm(source).contains(&name) {
            continue;
        }
        if !intent::valid_at(row, when, false) {
            continue;
        }
        let mut section = Section::default();
        for ProseLine { text: t, depth } in lines(source.lines()) {
            if depth != 0 {
                section.stack.retain(|(d, _)| *d < depth);
                section.stack.push((depth, t));
                section.header = None;
                continue;
            }
            if t.starts_with('|') && t.contains("任务") && !rx!(r"\d").is_match(t) {
                section.header = Some(t);
                continue;
            }
            if !t.starts_with('|') {
                section.header = None
            }
            let named = norm(t).contains(&name);
            let heading = section
                .stack
                .iter()
                .rev()
                .find_map(|(_, s)| object(s).map(norm));
            if !named && (heading.as_deref() != Some(&name) || object(t).is_some()) {
                continue;
            }
            found = true;
            if prior
                && section.stack.iter().any(|(_, h)| {
                    rx!(r"退役|停用|废弃|已作废|(?i:\b(?:retired|deprecated|obsolete)\b)")
                        .is_match(h)
                })
            {
                competing_retired_version = true;
            }
            if section
                .stack
                .iter()
                .any(|(_, h)| excluded(h) || h.contains("假设"))
            {
                continue;
            }
            let old = section.stack.iter().any(|(_, h)| historical(h));
            if old != prior
                || capture::private(t)
                || rx!(r"不再|不会在|尚未|暂定|尚待|已撤销|已经取消|拟定|未生效|已作废|不是")
                    .is_match(t)
            {
                continue;
            }
            let schedule = section
                .stack
                .iter()
                .rev()
                .find_map(|(_, h)| rx!(r"周末|工作日|节假日").find(h).map(|m| m.as_str()))
                .unwrap_or("");
            if !schedule.is_empty()
                && (rx!(r"周末|工作日|节假日").is_match(query) && !query.contains(schedule)
                    || !cadence.is_empty() && cadence != schedule)
            {
                continue;
            }
            let mut record = |quote: &str, claim: &str| {
                let value = match kind {
                    "reason" => fields::reason(claim).map(str::to_owned),
                    _ => {
                        let values = fields::extract(kind, claim);
                        (values.len() == 1).then(|| values[0].clone())
                    }
                };
                let Some(value) = value else { return };
                let h = hit(row, quote, claim, when);
                hits.entry(value).or_insert(h);
            };
            if t.starts_with('|') {
                if let Some(header) = section.header
                    && let Some(value) = table(header, t, &name, kind)
                {
                    let claim = format!(
                        "{}是{value}",
                        match kind {
                            "clock" => "时间",
                            "reason" => "原因",
                            _ => "保留期限",
                        }
                    );
                    record(&format!("{header}\n{t}"), &claim)
                }
                continue;
            }
            section.header = None;
            for sentence in t
                .trim_start_matches("- ")
                .split_inclusive(['。', '；', ';'])
            {
                if named && !norm(sentence).contains(&name) {
                    continue;
                }
                if kind == "retention" && !sentence.contains("保留") {
                    continue;
                }
                if kind == "clock" && !rx!(r"每天|每日|执行|开始|运行").is_match(sentence)
                {
                    continue;
                }
                let displayed = if named {
                    sentence.to_owned()
                } else {
                    format!(
                        "{} · {sentence}",
                        section
                            .stack
                            .iter()
                            .rev()
                            .find(|(_, h)| norm(h).contains(&name))
                            .map_or("", |(_, h)| h)
                    )
                };
                record(&displayed, sentence);
            }
            if !schedule.is_empty() {
                cadence = schedule.to_owned()
            }
        }
    }
    if prior && (hits.len() > 1 || competing_retired_version) {
        hits.clear()
    }
    let conflict = hits.len() > 1;
    let mut evidence = hits.into_values().collect::<Vec<_>>();
    if conflict {
        for h in &mut evidence {
            h["verified"] = json!(false)
        }
    }
    let mut part = slot(query, evidence);
    part["detail"] = json!(kind);
    if conflict {
        part["valueConflict"] = json!(true)
    }
    (found, part)
}
pub fn resolve(
    db: &Connection,
    key: &str,
    q: &str,
    when: Option<i64>,
) -> Result<Option<Vec<Value>>> {
    if !knowledge::any(db)? {
        return Ok(None);
    }
    let mut rows = vec![];
    for v in knowledge::notes_at(db, when)? {
        let owner = store::scope(&v)?;
        if owner == key || owner == store::GLOBAL {
            rows.push(knowledge::record(&v))
        }
    }
    if rows.is_empty() {
        return Ok(None);
    }
    for row in &rows {
        for alias in row["aliases"]
            .as_array()
            .into_iter()
            .flatten()
            .filter_map(Value::as_str)
        {
            if alias.is_empty() || !q.starts_with(alias) {
                continue;
            }
            let topic = q[alias.len()..]
                .trim()
                .trim_start_matches('的')
                .trim_start_matches("采用的");
            let topic = topic.split(['是', '有', '？']).next().unwrap_or("");
            if topic.chars().count() < 2 {
                continue;
            }
            let mut matches = vec![];
            for sentence in s(row, "body").lines() {
                let by_alias = topic.contains("端口")
                    && binding::Binding::new(&q.replacen(
                        alias,
                        s(row, "title").trim_start_matches('#').trim(),
                        1,
                    ))
                    .value(sentence)
                    .is_some();
                if (sentence.contains(topic) || by_alias)
                    && !capture::private(sentence)
                    && !unsure(sentence)
                    && !sentence.starts_with('#')
                {
                    let quote = format!(
                        "{}，别名 {alias} · {sentence}",
                        s(row, "title").trim_start_matches('#').trim()
                    );
                    matches.push(hit(row, &quote, sentence, when))
                }
            }
            return Ok(Some(vec![slot(q, matches)]));
        }
    }
    if object(q).is_none() {
        return Ok(None);
    }
    let mut result = vec![];
    let mut name = None;
    let mut relevant = false;
    for part in q
        .split(['？', '?', '，', '、', '；'])
        .map(str::trim)
        .filter(|t| !t.is_empty())
    {
        if let Some(subject) = object(part) {
            name = Some(subject)
        }
        let (Some(name), Some(kind)) = (name, fields::detail(part)) else {
            let mut unknown = slot(part, vec![]);
            unknown["needsRecord"] = json!(true);
            result.push(unknown);
            continue;
        };
        let query = if object(part).is_none() {
            format!("{name}{part}")
        } else {
            part.to_string()
        };
        let (matched, mut item) = search(&rows, &query, name, kind, when);
        relevant |= matched;
        if !matched {
            item["needsRecord"] = json!(true)
        }
        result.push(item)
    }
    Ok(relevant.then_some(result))
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn scope_restarts_at_sibling() {
        for hour in 1..=20 {
            let row = json!({"content":format!("# 规则\n## 星海快照\n### 当前\n每天 {hour}:10 执行。\n## 青岚快照\n每天 23:44 执行。\n~~~\n## 星海快照\n每天 22:36 执行。\n~~~")});
            let (_, item) = search(&[row], "星海快照几点执行", "星海快照", "clock", None);
            assert_eq!(item["injected"].as_array().unwrap().len(), 1);
            assert!(s(&item["injected"][0], "text").contains(&format!("{hour}:10")))
        }
    }
}

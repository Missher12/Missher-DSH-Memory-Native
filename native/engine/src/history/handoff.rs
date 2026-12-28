//! A newer progress report replaces every field from earlier reports.
//! A withdrawal is a barrier, even when the underlying source has disappeared.
use super::*;
use std::collections::{HashMap, HashSet};
pub(crate) fn subject<'a>(q: &'a str, opening: &Value) -> Option<&'a str> {
    if let Some(c) = rx!(r"^([\p{L}0-9_-]{2,48})停在哪(?:里|了)?.*(?:下一步|待确认)").captures(q)
    {
        return Some(c.get(1)?.as_str());
    }
    context::continuation(q, opening)
}
const FIELDS: [&str; 6] = [
    "progress", "rejected", "decision", "verified", "next", "pending",
];
fn field(t: &str) -> Option<&'static str> {
    let t = t.trim();
    if rx!(r"(?i)^(下一步|接下来|next step)\s*[:：,，\pL]").is_match(t){Some("next")}
    else if rx!(r"(?i)^(待确认|待解决|未决|卡点|blocked on|pending)\s*[:：,，\pL]").is_match(t){Some("pending")}
    else if rx!(r"(?i)^(已否决|不采用|放弃方案|已排除|rejected)\s*[:：]").is_match(t){Some("rejected")}
    else if rx!(r"(?i)^(验收结果|验收|验证结果|实测|verification)\s*[:：]").is_match(t){Some("verified")}
    else if rx!(r"(?i)^(已决定|最终决定|当前结论|decision)\s*[:：]").is_match(t){Some("decision")}
    else if rx!(r"(?i)^(?:[^:：。!?！？]{0,24}(?:停点|进度|当前状态)\s*[:：]|[^。!?！？]{0,28}(?:已完成|做到|停在)|(?:progress|stopped at)\s*[:：])").is_match(t){Some("progress")}
    else{None}
}
pub(crate) fn permission(t: &str) -> bool {
    rx!(r"(?i)授权|获准|允许|批准|许可|可以(?:直接|执行|发|上|推|部署|安装)|(?:上|发|推)\s*git|付费|permission|approved|authori[sz]ed|go ahead|(?:git\s+)?push\b").is_match(t)
}
fn safe(text: &str) -> bool {
    !text.contains(['<', '>', '`'])
        && !permission(text)
        && !capture::private(text)
        && passages::statement(text, false).is_some()
}
#[derive(Default)]
struct Evidence {
    groups: HashMap<String, Vec<Value>>,
    tracked: HashSet<String>,
    withdrawn: HashMap<String, i64>,
}
fn identity(r: &Value) -> String {
    format!("{}:{}", s(r, "sourceId"), r["from"])
}
impl Evidence {
    fn choose(&self) -> Option<Vec<&Value>> {
        let mut selected = None;
        for (key, group) in &self.groups {
            let mut at = 0;
            let mut chosen = vec![];
            for name in FIELDS {
                let barrier = self
                    .withdrawn
                    .get(&format!("{key}:{name}"))
                    .copied()
                    .unwrap_or(i64::MIN);
                let mut newest = i64::MIN;
                let mut best = None;
                let mut ambiguous = false;
                for row in group {
                    let r = &row["ref"];
                    let Some(t) = row["at"].as_i64() else {
                        continue;
                    };
                    if row["field"] != name
                        || t <= barrier
                        || t < at
                        || t < newest
                        || row["adjacent"] == true && self.tracked.contains(&identity(r))
                    {
                        continue;
                    }
                    if t > newest {
                        newest = t;
                        best = Some(row);
                        ambiguous = false;
                    } else if best.is_some_and(|v| v["ref"]["excerpt"] != r["excerpt"]) {
                        ambiguous = true
                    }
                }
                if let Some(row) = best.filter(|row| !ambiguous && safe(s(&row["ref"], "excerpt")))
                {
                    if name == "progress" {
                        at = newest
                    }
                    chosen.push(row)
                } else if name == "progress" {
                    break;
                }
            }
            if chosen.is_empty() {
                continue;
            }
            if selected.is_some() {
                return None;
            }
            selected = Some(chosen)
        }
        selected
    }
}
pub(crate) fn request(i: &Value) -> Result<Value> {
    match s(i, "action") {
        "classify" => Ok(json!(field(s(i, "text")))),
        "permission" => Ok(json!(permission(s(i, "text")))),
        "choose" => {
            let rows = Evidence {
                groups: serde_json::from_value(i["groups"].clone())?,
                tracked: serde_json::from_value(i["tracked"].clone())?,
                withdrawn: serde_json::from_value(i["withdrawn"].clone())?,
            };
            Ok(json!(rows.choose()))
        }
        _ => bail!("unknown handoff operation"),
    }
}
pub(crate) fn resolve(
    db: &Connection,
    key: &str,
    q: &str,
    topic: &str,
    at: i64,
) -> Result<Option<Vec<Value>>> {
    let mut statement=db.prepare_cached("SELECT body FROM revisions WHERE scope=?1 AND head=1 AND kind IN ('fact','decision','episode') AND topic IS NOT NULL AND (?2='' OR topic=?2) ORDER BY seq")?;
    let mut rows = statement.query([key, topic])?;
    let mut evidence = Evidence::default();
    let mut sources = HashMap::new();
    let mut seen = false;
    while let Some(row) = rows.next()? {
        let v = parse(row.get(0)?)?;
        if v["evidenceRole"] != "user" || v["quoted"] == true {
            continue;
        }
        for anchor in v["sourceRefs"].as_array().into_iter().flatten() {
            if anchor["role"] != "user"
                || anchor["sourceKind"] != "user"
                || s(anchor, "sessionId").is_empty()
            {
                continue;
            }
            let text = s(anchor, "excerpt");
            let Some(name) = field(text) else { continue };
            evidence.tracked.insert(identity(anchor));
            if v["status"] == "candidate" || v["validFrom"].as_i64().is_some_and(|n| n > at) {
                continue;
            }
            seen |= name == "progress";
            let source_id = s(anchor, "sourceId");
            let raw = sources
                .entry(source_id.to_owned())
                .or_insert_with(|| source::read(db, key, source_id, at).ok().flatten());
            let stamp = raw
                .as_ref()
                .and_then(|x| x["eventTime"].as_i64().or(x["at"].as_i64()))
                .or_else(|| anchor["eventTime"].as_i64())
                .or_else(|| anchor["at"].as_i64())
                .or_else(|| v["observedAt"].as_i64())
                .or_else(|| v["updatedAt"].as_i64())
                .unwrap_or_default();
            if stamp > at {
                continue;
            }
            let k = match s(&v, "topic") {
                "" => source_id,
                t => t,
            };
            let Some(raw) = raw.as_ref().filter(|src| {
                v["status"] == "active"
                    && v["validTo"].as_i64().is_none_or(|n| n > at)
                    && source::reference_matches(src, anchor)
                    && s(&v, "content").contains(text)
                    && !capture::private(s(&v, "content"))
            }) else {
                let barrier = evidence.withdrawn.entry(format!("{k}:{name}")).or_default();
                *barrier = stamp.max(*barrier);
                continue;
            };
            let all = s(raw, "text");
            let Some(lo) = anchor["from"]
                .as_u64()
                .and_then(|x| journal::offset(all, x))
            else {
                continue;
            };
            if all[..lo].matches("```").count() % 2 != 0 || !safe(text) {
                continue;
            }
            let mut push =
                |name: &str, start: usize, end: usize, adjacent: bool| {
                    let r = &source::hit(raw, start, end)["sourceRefs"][0];
                    evidence.groups.entry(k.into()).or_default().push(
                        json!({"record":v,"ref":r,"field":name,"at":stamp,"adjacent":adjacent}),
                    )
                };
            let mut end = lo + text.len();
            push(name, lo, end, false);
            if name != "progress" {
                continue;
            }
            for part in all[end..].split_inclusive(['。', '\n', '！', '!']) {
                end += part.len();
                let t = part.trim();
                if t.is_empty() {
                    continue;
                }
                let Some(next) = field(t) else { break };
                if next == "progress" || !safe(t) || unsure(t) || t.encode_utf16().count() > 240 {
                    break;
                }
                let start = end - part.trim_start().len();
                push(next, start, start + t.len(), true)
            }
        }
    }
    if !seen {
        return Ok(None);
    }
    let mut hits = vec![];
    for row in evidence.choose().unwrap_or_default() {
        let r = &row["ref"];
        let id = s(r, "sourceId");
        let raw = sources[id].as_ref().context("withdrawn")?;
        if !provenance::live(db, id)? {
            return Ok(Some(vec![slot(q, vec![])]));
        }
        let text = s(raw, "text");
        let lo = journal::offset(text, r["from"].as_u64().context("missing offset")?)
            .context("invalid offset")?;
        let original = source::hit(raw, lo, lo + s(r, "excerpt").len());
        let mut h = binding::record_hit(&row["record"]);
        h["sourceRefs"] = original["sourceRefs"].clone();
        h["original"] = original;
        h["provenance"] = json!("original");
        h["text"] = json!(format!("- [进度] {}", s(r, "excerpt")));
        hits.push(h)
    }
    let mut part = slot(q, hits);
    part["atomicRelation"] = json!(true);
    part["handoff"] = json!(true);
    Ok(Some(vec![part]))
}

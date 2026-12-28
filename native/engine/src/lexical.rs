//! Stand-alone lexical workspaces for callers that own a live stream of
//! revisions. Durable collections continue to use the SQLite FTS projection.
//! No path, credential or external retrieval is accepted by this protocol.
use super::*;
use history::rx;
use std::collections::HashSet;

fn idf(n: usize, df: usize) -> f64 {
    (1. + (n.saturating_sub(df) as f64 + 0.5) / (df as f64 + 0.5)).ln()
}
mod packed;
use packed::Index;

// A candidate view can contain untrusted summaries and older revisions.
// Index only direct, bounded user excerpts. Never treat this index as a
// permission grant; delivery still has to re-open the underlying source.
fn excerpt_record(v: &Value, key: &str) -> Option<Value> {
    let task = s(v, "captureTaskId");
    if !valid(key)
        || s(v, "projectKey") != key
        || v["scope"] != "project"
        || v["status"] != "active"
        || v["evidenceRole"] != "user"
        || v["quoted"] == true
        || task.is_empty()
        || !s(v, "captureKey")
            .strip_prefix(task)
            .is_some_and(|r| r.starts_with(':'))
    {
        return None;
    }
    let mut accepted = vec![];
    let mut quotes = vec![];
    for r in v["sourceRefs"].as_array()? {
        let (Some(start), Some(end)) = (r["from"].as_u64(), r["to"].as_u64()) else {
            continue;
        };
        let quote = s(r, "excerpt");
        if r["role"] != "user"
            || r["sourceKind"] != "user"
            || s(r, "sourceId").is_empty()
            || end <= start
            || end > 9007199254740991
            || end - start > 240
            || quote.encode_utf16().count() as u64 != end - start
            || capture::private(quote)
        {
            continue;
        }
        accepted.push(r);
        if !quotes.contains(&quote) {
            quotes.push(quote)
        }
    }
    if quotes.is_empty() {
        return None;
    }
    let mut rec = json!({"content":quotes.join("\n"),"sourceRefs":accepted,"tags":[],"topic":null});
    for k in [
        "id",
        "scope",
        "projectKey",
        "status",
        "kind",
        "revision",
        "validFrom",
        "validTo",
        "confidence",
        "importance",
        "observedAt",
        "updatedAt",
    ] {
        rec[k] = v[k].clone()
    }
    Some(rec)
}
impl Index {
    fn select_excerpts(&self, i: &Value) -> Result<Value> {
        let plans = i["plans"].as_array().context("plans")?;
        let mut out = json!({});
        if self.docs.is_empty() {
            return Ok(out);
        }
        if self.docs.len() > 40 {
            return Ok(Value::Null);
        }
        for (n, plan) in plans.iter().enumerate() {
            if plan["timeIntent"]["kind"] != "current" {
                continue;
            }
            if ["personalQuestion", "detail", "quantity"]
                .iter()
                .any(|k| !plan[*k].is_null() && plan[*k] != false)
            {
                return Ok(Value::Null);
            }
            let terms = plan["entityTerms"]
                .as_array()
                .map_or(&[][..], Vec::as_slice);
            let mut possible = self
                .docs
                .values()
                .filter(|r| {
                    terms.is_empty()
                        || terms
                            .iter()
                            .filter_map(Value::as_str)
                            .any(|term| s(&r.record, "content").contains(term))
                })
                .peekable();
            if possible.peek().is_none() {
                continue;
            }
            let query = plan["searchQuery"].as_str().unwrap_or(s(plan, "query"));
            let page = self.page(query, &i["options"]);
            let hits = page["hits"].as_array().context("hits")?;
            if possible.any(|r| !hits.iter().any(|h| h["record"]["id"] == r.record["id"])) {
                return Ok(Value::Null);
            }
            out[n.to_string()] = page["hits"].clone();
        }
        Ok(out)
    }
}
#[cfg(test)]
mod excerpt_cases {
    use super::*;
    #[test]
    fn ranges_are_utf16_and_cannot_be_inferred_from_duplicate_content() {
        let mut source = json!({"id":"r","projectKey":"demo","scope":"project","status":"active","evidenceRole":"user","captureKey":"t:5","captureTaskId":"t","sourceRefs":[{"role":"user","sourceKind":"user","sourceId":"s","from":9,"to":11,"excerpt":"🌳"}]});
        for end in 0..32 {
            source["sourceRefs"][0]["to"] = json!(end);
            assert_eq!(excerpt_record(&source, "demo").is_some(), end == 11);
            assert!(excerpt_record(&source, "elsewhere").is_none());
        }
    }
}
#[derive(Default)]
pub struct Workspaces(HashMap<u64, Index>);
impl Workspaces {
    // The stream owns the frame. Transfer a full rebuild into a fresh index
    // and install it only once every record has been validated.
    pub fn consume(&mut self, i: &mut Value) -> Result<Value> {
        if s(i, "method") != "rebuild" {
            return self.handle(i);
        }
        let key = i["workspace"].as_u64().context("workspace")?;
        let rows = i
            .get_mut("records")
            .and_then(Value::as_array_mut)
            .context("records")?;
        self.replace(key, std::mem::take(rows))
    }

    fn replace(&mut self, key: u64, rows: impl IntoIterator<Item = Value>) -> Result<Value> {
        let mut next = Index::default();
        for row in rows {
            next.add(row)?;
        }
        let len = next.docs.len();
        self.0.insert(key, next);
        Ok(json!(len))
    }

    pub fn handle(&mut self, i: &Value) -> Result<Value> {
        let key = i["workspace"].as_u64().context("workspace")?;
        let op = s(i, "method");
        if op == "drop" {
            self.0.remove(&key);
            return Ok(Value::Null);
        }
        if op == "rebuild" {
            let rows = i["records"].as_array().context("records")?;
            return self.replace(key, rows.iter().cloned());
        }
        let index = self.0.get_mut(&key).context("unknown workspace")?;
        match op {
            "matches" => {
                let rows = i["records"].as_array().context("missing records")?;
                return Ok(json!(
                    rows.len() == index.docs.len()
                        && rows.iter().all(|row| index
                            .docs
                            .get(s(row, "id"))
                            .is_some_and(|d| d.record == *row))
                ));
            }
            "snapshot" => {
                let mut rows: Vec<_> = index.docs.values().map(|row| &row.record).collect();
                rows.sort_unstable_by_key(|r| s(r, "id"));
                return Ok(json!({"records":rows}));
            }
            "upsert" => index.upsert(&i["record"])?,
            "syncExcerpts" => {
                let project = s(i, "projectKey");
                for id in i["removed"]
                    .as_array()
                    .into_iter()
                    .flatten()
                    .filter_map(Value::as_str)
                {
                    index.remove(id)
                }
                for v in i["changed"].as_array().context("changed")? {
                    index.remove(s(v, "id"));
                    if let Some(row) = excerpt_record(v, project) {
                        index.upsert(&row)?
                    }
                }
            }
            "excerptPlans" => return index.select_excerpts(i),
            "excerptRefs" => {
                if index.docs.len() > 40 {
                    return Ok(Value::Null);
                }
                return Ok(json!(
                    index
                        .docs
                        .values()
                        .map(|x| json!({"id":x.record["id"],"refs":x.record["sourceRefs"]}))
                        .collect::<Vec<_>>()
                ));
            }
            "remove" => index.remove(s(i, "id")),
            "search" => return Ok(index.search(s(i, "query"), &i["options"])),
            "idf" => return Ok(json!(index.idf_of(s(i, "term")))),
            _ => bail!("invalid lexical operation"),
        }
        Ok(json!(index.docs.len()))
    }
}
fn content(t: &str) -> bool {
    t.encode_utf16().count() >= 2
        && !matches!(
            t,
            "怎么"
                | "如何"
                | "什么"
                | "这个"
                | "那个"
                | "然后"
                | "继续"
                | "好的"
                | "我们"
                | "上次"
                | "之前"
                | "多少"
                | "的是"
                | "了吗"
                | "知道"
                | "了么"
                | "the"
                | "what"
                | "was"
                | "and"
                | "have"
                | "did"
        )
}
fn rank(hits: &Value, opt: &Value) -> Value {
    let get = |v: &Value, k: &str| v[k].as_f64().unwrap_or(0.5);
    let at = opt["now"].as_i64().unwrap_or_else(now);
    let min = opt["minScore"].as_f64().unwrap_or(0.15);
    let mut seen = HashSet::new();
    let mut ranked = vec![];
    let list = hits.as_array().map_or(&[][..], Vec::as_slice);
    let top = list.iter().map(|v| get(v, "score")).fold(0., f64::max);
    for hit in list {
        let r = &hit["record"];
        if !seen.insert(r["contentHash"].as_str().unwrap_or_else(|| s(r, "content"))) {
            continue;
        }
        let last = ["lastRecalledAt", "observedAt", "updatedAt"]
            .iter()
            .find_map(|k| r[k].as_i64())
            .unwrap_or(at);
        let (factor, days) = match s(r, "kind") {
            "fact" => (0.8, 90.),
            "decision" => (0.9, 90.),
            "preference" => (1., 60.),
            "episode" => (0.6, 90.),
            _ => (0.5, 60.),
        };
        let recent = 0.5_f64.powf(at.saturating_sub(last).max(0) as f64 / (86400000. * days));
        let relevance = if top > 0. {
            get(hit, "score") / top
        } else {
            0.
        };
        let score = 0.55 * relevance
            + 0.15 * recent
            + 0.15 * get(r, "importance")
            + 0.1 * get(r, "confidence")
            + 0.05 * factor
            + if !s(opt, "topicHint").is_empty() && opt["topicHint"] == r["topic"] {
                0.05
            } else {
                0.
            };
        if score >= min {
            ranked.push(json!({"record":r,"score":score,"relevance":relevance}))
        }
    }
    ranked.sort_by(|a, b| get(b, "score").total_cmp(&get(a, "score")));
    ranked.truncate(opt["maxItems"].as_u64().unwrap_or(12) as usize);
    json!(ranked)
}
fn first(n: &Value) -> f64 {
    idf(n.as_u64().filter(|v| *v != 0).unwrap_or(2) as usize, 1)
}
fn gate(a: &Value) -> Value {
    let k = first(&a[2]["indexSize"]);
    let limits =
        json!({"auto":2.1*k,"soft":0.86*k,"discrimination":0.4*k,"drop":0.49*k,"coverage":0.5});
    let terms = search::tokenize(a[1].as_str().unwrap_or(""), true);
    let weight = terms
        .iter()
        .filter(|t| content(t))
        .map(|t| {
            a[2]["weights"]
                .get(t)
                .map_or(1., |v| v.as_f64().unwrap_or_default())
        })
        .sum::<f64>();
    let mut auto = vec![];
    let mut gray = vec![];
    for hit in a[0].as_array().into_iter().flatten() {
        let (mut sum, mut discr, mut total) = (0., 0_f64, 0.);
        for term in hit["termScores"].as_array().into_iter().flatten() {
            if content(s(term, "term")) {
                let d = term["idf"].as_f64().unwrap_or_default();
                total += d;
                discr = discr.max(d);
                sum += term["value"].as_f64().unwrap_or_default()
            }
        }
        if sum >= 2.1 * k || sum >= 0.86 * k && discr >= 0.4 * k && total >= 0.5 * weight {
            auto.push(hit)
        } else if sum >= 0.49 * k {
            gray.push(hit)
        }
    }
    json!({"auto":auto,"gray":gray,"i1":k,"thresholds":limits})
}
pub fn inspect(op: &str, i: &Value) -> Option<Value> {
    let a = &i["args"];
    let t = a[0].as_str().unwrap_or("").trim();
    Some(match op{
 "rankHits"=>rank(&a[0],&a[1]),
 "idfFirstOccurrence"=>json!(first(&a[0])),
 "classifyRecallHits"=>gate(a),
 "isPreferenceQuery"=>json!(rx!(r"(?i)偏好|喜欢|喜好|习惯|倾向|希望|风格|表达方式|沟通方式|回复语言|回答语言|语言要求|语言偏好|prefer|style|tone").is_match(t)),
 "isFollowUpQuery"=>json!(!t.is_empty()&&(t.encode_utf16().count()<=6||rx!(r"(?i)^(?:继续|接着|然后呢|还有呢|好|嗯|可以|行|go on|continue|and then)").is_match(t))),
 "hasMeaningfulMatch"|"hasContentMatch"=>json!(a[0].as_array().into_iter().flatten().filter_map(Value::as_str).any(|w|if op=="hasContentMatch"{content(w)}else{w.encode_utf16().count()>=2})),
 "adaptiveInjectionBudget"=>{
 let cap=a[0].as_u64().filter(|v|*v>0).unwrap_or(360);
 let n=a[1].as_u64().unwrap_or(1).clamp(1,6);
 json!(cap.min(if a[2]==true{220}else{(160+n*32).max(200)}))
 },
 _=>return None
 })
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn replacement_and_purge_bound_live_postings() -> Result<()> {
        let mut idx = Index::default();
        for i in 0..5000 {
            idx.upsert(&json!({"id":"row","content":format!("token{i}"),"status":"active"}))?;
        }
        assert_eq!(idx.docs.len(), 1);
        assert_eq!(idx.postings.len(), 1);
        for i in 0..5000 {
            idx.upsert(&json!({"id":i.to_string(),"content":format!("tag{i}"),"status":"active"}))?;
        }
        for i in 0..5000 {
            idx.remove(&i.to_string())
        }
        assert_eq!(idx.docs.len(), 1);
        assert_eq!(idx.postings.len(), 1);
        assert_eq!(idx.length, 1);
        Ok(())
    }
}

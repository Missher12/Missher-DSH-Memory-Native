//! In-process local embedding adapters. Rust issues a read-only, scoped batch
//! and recomputes the batch after inference. A worker never writes a vector,
//! a receipt or a selection belonging to a withdrawn revision.
use super::*;
fn vector(raw: &Value) -> Option<Vec<f64>> {
    let a = raw.as_array()?;
    if a.len() != 384 {
        return None;
    }
    let v: Vec<_> = a.iter().map(Value::as_f64).collect::<Option<_>>()?;
    let size = v.iter().map(|x| x * x).sum::<f64>().sqrt();
    if !size.is_finite() || size < 1e-12 {
        return None;
    }
    Some(v.into_iter().map(|x| x / size).collect())
}
pub(crate) fn plausible(query: &str, t: &str) -> bool {
    let field = binding::Binding::new(query);
    if field.named() {
        return field.value(t).is_some();
    }
    if rx!(r"端口|代号|直径|公转|保留|重试|时限|上限|最多|地区配置|编号|版本|几[个次秒天]|多少|几点|哪[一]?天|超时|(?i:\b(?:name|diameter|port|version|which|when|what|how many)\b)").is_match(query){return false}
    if let Some(m) = rx!(r"^.{1,18}?(?:缓存|设备|队列|主机|服务|项目|系统|工程|网关)").find(query)
        && !t.contains(m.as_str())
    {
        return false;
    }
    !unsure(t) && !capture::private(t)
}
pub(crate) enum Step {
    Run(Value),
    Gone,
    Use(Vec<(usize, Value)>),
}
pub(crate) fn solve(
    db: &Connection,
    key: &str,
    parts: &[Value],
    at: i64,
    input: &Value,
) -> Result<Step> {
    let skip = || Ok(Step::Use(vec![]));
    if input["localEmbeddings"] != true || input["embeddingResult"] == false {
        return skip();
    }
    let req: Vec<_> = parts
        .iter()
        .enumerate()
        .filter_map(|(n, p)| {
            let q = s(p, "query");
            (p["found"] == 0
                && p["requiresRelationTrace"] != true
                && p["handoff"] != true
                && p["pastWork"] != true
                && p["atomicEvidence"] != true
                && !p["quantity"].is_object()
                && !p["durationAtEvent"].is_object()
                && !p["eventOrder"].is_object()
                && p["valueConflict"] != true
                && p["unresolvedCount"].is_null()
                && !binding::linked(q)
                && !rx!(r"端口|归档.*保留|快照.*几点|网关.*监听").is_match(q)
                && !binding::Binding::new(q).named()
                && !capture::private(q)
                && !planning::local_task(q))
            .then_some((n, q))
        })
        .collect();
    if req.is_empty() {
        return skip();
    }
    let dates = req
        .iter()
        .map(|(_, q)| intent::time_at((*q).to_owned(), at).map(|(_, when)| when))
        .collect::<Result<Vec<_>>>()?;
    let mut candidates = vec![];
    let mut bytes = 0;
    let mut offer = |hit: Value, passage: &str| {
        if passage.is_empty()
            || capture::private(passage)
            || bytes + passage.len() > 2 * 1024 * 1024
        {
            return;
        }
        bytes += passage.len();
        candidates.push((hit, passage.to_owned()));
    };
    let periods = dates
        .iter()
        .copied()
        .collect::<std::collections::BTreeSet<_>>();
    if knowledge::any(db)? {
        for when in &periods {
            notes::semantic_hits(db, key, *when, &mut offer)?
        }
    }
    if periods.contains(&None) {
        let mut stmt=db.prepare_cached("SELECT body FROM revisions WHERE scope IN (?1,'@global') AND head=1 AND status='active' ORDER BY seq DESC")?;
        let mut rows = stmt.query([key])?;
        while let Some(r) = rows.next()? {
            let v = parse(r.get(0)?)?;
            if !intent::valid_at(&v, None, false) || !recall::evidence(db, &v)? {
                continue;
            }
            offer(binding::record_hit(&v), s(&v, "content"));
        }
        let sources = source::authorized(db, key, at)?;
        for fragment in fragments(&sources) {
            offer(fragment.hit(), fragment.text())
        }
    }
    let res = &input["embeddingResult"];
    if candidates.is_empty() {
        return if res.is_object() {
            Ok(Step::Gone)
        } else {
            skip()
        };
    }
    let id = sha(serde_json::to_vec(&(key, &req, &candidates))?);
    if res.is_null() {
        return Ok(Step::Run(
            json!({"id":id,"queries":req.iter().map(|(_,q)|q).collect::<Vec<_>>(),"passages":candidates.iter().map(|(_,t)|t).collect::<Vec<_>>()}),
        ));
    }
    if res["id"] != id {
        return Ok(Step::Gone);
    }
    let Some(vectors) = res["passages"]
        .as_array()
        .filter(|v| v.len() == candidates.len())
    else {
        return skip();
    };
    let mut chosen = vec![];
    for (idx, (slot, q)) in req.iter().enumerate() {
        let Some(query) = vector(&res["queries"][idx]) else {
            continue;
        };
        let (mut winner, mut best, mut second) = (None, 0.0, 0.0);
        for ((h, t), v) in candidates.iter().zip(vectors) {
            if h["asOf"].as_i64() != dates[idx] {
                continue;
            }
            let Some(p) = vector(v) else { continue };
            let score = query.iter().zip(p).map(|(a, b)| a * b).sum::<f64>();
            if score > best {
                second = best;
                best = score;
                winner = Some((h, t))
            } else if score > second {
                second = score
            }
        }
        if best + 1e-7 >= 0.90
            && best - second >= 0.035
            && let Some((h, t)) = winner
            && (plausible(q, t)
                || (h["provenance"] == "semantic-note"
                    && rx!(r"(?i)\bhow (?:should|do|did|can)\b|\bwhat should\b").is_match(q)
                    && !rx!(r"(?i)\b(?:port|version|how many|diameter)\b").is_match(q)))
        {
            let mut hit = h.clone();
            hit["similarity"] = json!(best);
            if hit["provenance"] == "record" {
                hit["selectedQuote"] = json!(t);
            }
            chosen.push((*slot, hit));
        }
    }
    Ok(Step::Use(chosen))
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn vectors_require_finite_nonzero_normalization() {
        for n in [0, 1, 383, 385, 768] {
            assert!(vector(&json!(vec![1.0; n])).is_none())
        }
        for v in [0., 1e308] {
            assert!(vector(&json!(vec![v; 384])).is_none())
        }
        let v = vector(&json!(vec![2.0; 384])).unwrap();
        assert!((v.iter().map(|x| x * x).sum::<f64>() - 1.).abs() < 1e-12)
    }
}

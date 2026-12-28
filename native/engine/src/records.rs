//! Normalization for newly authored records. Migration keeps every original
//! field and never routes imported history through a new-record policy.
use super::*;
fn limit(t: &str, max: usize) -> String {
    let mut size = 0;
    t.chars()
        .take_while(|ch| {
            size += ch.len_utf16();
            size <= max
        })
        .collect()
}
fn tags(arr: &Value) -> Vec<String> {
    let mut tags = vec![];
    for t in arr
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(Value::as_str)
    {
        let tag = limit(&norm(t), 40);
        if !tag.is_empty() && !tags.contains(&tag) {
            tags.push(tag)
        }
        if tags.len() == 8 {
            break;
        }
    }
    tags
}
fn timestamp(v: &Value) -> Result<Value> {
    if v.is_null() {
        return Ok(Value::Null);
    }
    let millis = v.as_f64().context("invalid time")?;
    ensure!(
        millis >= 0.0 && millis <= 9007199254740991.0,
        "time out of range"
    );
    Ok(json!(millis.floor() as i64))
}
fn weight(v: &Value, d: f64) -> f64 {
    v.as_f64().unwrap_or(d).clamp(0.0, 1.0)
}
fn role(v: &Value) -> &str {
    match v.as_str() {
        Some(r @ ("user" | "assistant")) => r,
        _ => "unknown",
    }
}
fn refs(v: &Value) -> Vec<Value> {
    let mut items = vec![];
    for r in v.as_array().into_iter().flatten().take(12) {
        let mut item = json!({});
        for k in ["sessionId", "messageId", "toolCallId", "sourceId"] {
            if r[k].is_string() {
                item[k] = r[k].clone()
            }
        }
        if item.as_object().unwrap().is_empty() {
            continue;
        }
        item["sourceKind"] = json!(
            r["sourceKind"]
                .as_str()
                .filter(|x| !x.is_empty())
                .unwrap_or("unknown")
        );
        for k in ["sourceForm", "excerpt"] {
            if !s(r, k).is_empty() {
                item[k] = r[k].clone()
            }
        }
        if r["role"].is_string() {
            item["role"] = json!(role(&r["role"]))
        }
        for k in ["at", "from", "to"] {
            if r[k].is_number()
                && let Ok(n) = timestamp(&r[k])
            {
                item[k] = n
            }
        }
        items.push(item)
    }
    items
}
fn fields(v: &mut Value, minimum: usize) -> Result<()> {
    let t = norm(s(v, "content"));
    ensure!(
        (minimum..=500).contains(&t.encode_utf16().count()),
        "content length must be {minimum}-500 characters"
    );
    ensure!(
        !capture::sensitive(&t),
        "content looks like a credential or private key"
    );
    ensure!(
        matches!(s(v, "kind"), "fact" | "preference" | "decision" | "episode"),
        "invalid kind"
    );
    ensure!(
        matches!(
            s(v, "status"),
            "active" | "candidate" | "archived" | "superseded" | "deleted"
        ),
        "invalid status"
    );
    v["contentHash"] = json!(sha(&t));
    v["content"] = json!(t);
    let topic = limit(&norm(s(v, "topic")), 48);
    v["topic"] = if topic.is_empty() {
        Value::Null
    } else {
        json!(topic)
    };
    v["tags"] = json!(tags(&v["tags"]));
    v["sourceRefs"] = json!(refs(&v["sourceRefs"]));
    v["evidenceRole"] = json!(role(&v["evidenceRole"]));
    v["pinned"] = json!(v["pinned"] == true);
    Ok(())
}
pub fn build(input: &Value, opt: &Value) -> Result<Value> {
    construct(input, opt, 5)
}
// Internal save/replay also handles pre-existing short entries. Do not relax
// validation for drafts, generated records or interactive edits.
pub fn restore(input: &Value, opt: &Value) -> Result<Value> {
    construct(input, opt, 1)
}
fn construct(input: &Value, opt: &Value, minimum: usize) -> Result<Value> {
    let scope = input["scope"].as_str().unwrap_or("project");
    let project = if scope == "project" {
        ensure!(
            valid(s(input, "projectKey")),
            "project scope requires a projectKey"
        );
        input["projectKey"].clone()
    } else {
        ensure!(scope == "global", "invalid scope");
        Value::Null
    };
    let at = opt["now"].as_i64().unwrap_or_else(now);
    let id = match [&opt["id"], &input["id"]]
        .into_iter()
        .filter_map(Value::as_str)
        .find(|id| !id.is_empty())
    {
        Some(id) => id.to_owned(),
        None => Connection::open_in_memory()?.query_row(
            "SELECT 'mem_'||lower(hex(randomblob(12)))",
            [],
            |r| r.get(0),
        )?,
    };
    ensure!(valid(&id), "invalid id");
    let from = timestamp(&input["validFrom"])?;
    let to = timestamp(&input["validTo"])?;
    ensure!(
        !from.as_i64().zip(to.as_i64()).is_some_and(|(a, b)| b < a),
        "validTo cannot precede validFrom"
    );
    let confidence = weight(&input["confidence"], 0.5);
    let threshold = opt["autoApproveConfidence"].as_f64().unwrap_or(0.75);
    let status = match s(input, "status") {
        "active" => "active",
        "candidate" => "candidate",
        _ if confidence >= threshold => "active",
        _ => "candidate",
    };
    let mut v = json!({"id":id,"scope":scope,"projectKey":project,"kind":input["kind"],"content":input["content"],
        "topic":input["topic"],"tags":input["tags"],"sourceRefs":input["sourceRefs"],"pinned":input["pinned"],"confidence":confidence,
        "importance":weight(&input["importance"],0.5),"validFrom":from,"validTo":to,"revision":1,"status":status,
        "createdAt":at,"updatedAt":at,"observedAt":opt["observedAt"].as_f64().map_or(at,|x|x.floor() as i64),
        "quoted":input["quoted"]==true,"evidenceRole":input["evidenceRole"],"recallCount":0,"lastRecalledAt":null});
    for key in ["supersedesId", "captureKey", "captureTaskId"] {
        v[key] = json!(input[key].as_str().filter(|x| !x.is_empty()))
    }
    fields(&mut v, minimum)?;
    Ok(v)
}
pub fn revise(v: &Value, patch: &Value, at: i64) -> Result<Value> {
    let mut next = v.clone();
    for (k, value) in patch.as_object().context("patch")? {
        ensure!(
            !matches!(k.as_str(), "id" | "projectKey" | "scope" | "revision") || value == &v[k],
            "identity change"
        );
        next[k] = value.clone()
    }
    for k in ["importance", "confidence"] {
        next[k] = json!(weight(&next[k], weight(&v[k], 0.5)))
    }
    next["revision"] = json!(
        v["revision"]
            .as_u64()
            .context("revision")?
            .checked_add(1)
            .context("revision overflow")?
    );
    next["updatedAt"] = json!(at);
    fields(&mut next, 5)?;
    Ok(next)
}

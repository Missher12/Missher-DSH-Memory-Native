//! Preserve old usage receipts separately from routing. A confirmed empty
//! answer can stall its own descendants, never another project or model.
use super::*;
use chrono::{Local, TimeZone, Utc};
use std::collections::HashSet;
fn day(at: i64) -> Option<String> {
    Some(
        Local
            .timestamp_millis_opt(at)
            .single()?
            .format("%Y-%m-%d")
            .to_string(),
    )
}
fn receipt(original: &Value, at: &Value, calendar: &Value) -> Value {
    if calendar != "local"
        && let Some(t) = at.as_i64()
        && let Some(utc) = Utc.timestamp_millis_opt(t).single()
        && original.as_str() == Some(utc.format("%Y-%m-%d").to_string().as_str())
    {
        return json!(day(t));
    }
    original.clone()
}
pub(super) fn usage(v: &Value) -> Value {
    let mut out = json!({});
    for (key, names) in [
        (
            "inputTokens",
            &[
                "inputTokens",
                "input_tokens",
                "promptTokens",
                "prompt_tokens",
            ][..],
        ),
        (
            "outputTokens",
            &[
                "outputTokens",
                "output_tokens",
                "completionTokens",
                "completion_tokens",
            ][..],
        ),
        ("totalTokens", &["totalTokens", "total_tokens"][..]),
    ] {
        if let Some(n) = names.iter().find_map(|k| v[*k].as_u64()) {
            out[key] = json!(n)
        }
    }
    if out.as_object().unwrap().is_empty() {
        Value::Null
    } else {
        out
    }
}
pub(crate) fn automatic(t: &Value) -> Value {
    if t["automaticCallDay"].is_string()
        && let Some(n) = t["automaticCalls"].as_i64()
    {
        let at = t
            .get("automaticCallAt")
            .filter(|v| !v.is_null())
            .unwrap_or(&t["lastCallAt"]);
        return json!({"day":receipt(&t["automaticCallDay"],at,&t["budgetReservation"]["calendar"]),"calls":n.max(0)});
    }
    if t["manual"] != true
        && t["explicit"] != true
        && let Some(n) = t["lastCallAt"].as_i64()
    {
        return json!({"day":day(n),"calls":1});
    }
    json!({"day":null,"calls":0})
}
fn empty(t: &Value) -> bool {
    t["callState"] == "completed"
        && s(t, "resultText").trim().is_empty()
        && (matches!(s(t, "resultFinishKind"), "max-tokens" | "length")
            || s(t, "reason").contains("输出预算耗尽且无可用文本"))
}
fn origin(t: &Value, rows: &HashMap<&str, &Value>) -> Option<String> {
    let mut current = t;
    let mut seen = HashSet::new();
    loop {
        seen.insert(s(current, "id"));
        let Some(id) = ["parentTaskId", "recoveryOf", "completionOf"]
            .iter()
            .find_map(|k| current[*k].as_str())
        else {
            break;
        };
        let Some(parent) = rows.get(id) else { break };
        if seen.contains(id)
            || parent["sessionId"] != t["sessionId"]
            || parent["projectKey"] != t["projectKey"]
        {
            break;
        }
        current = parent;
    }
    if s(current, "sessionId").is_empty() || s(current, "turnKey").is_empty() {
        None
    } else {
        Some(
            json!([
                current["sessionId"],
                current["projectKey"],
                current["turnKey"]
            ])
            .to_string(),
        )
    }
}
fn same_route(route: &Value, t: &Value) -> bool {
    ["provider", "model", "reasoningEffort"]
        .iter()
        .all(|k| route[*k] == t["route"][*k])
}
fn capacity(i: &Value) -> Value {
    let task = &i["task"];
    let limit = task["outputTokenLimit"]
        .as_u64()
        .filter(|n| *n > 0 && *n <= 9_007_199_254_740_991);
    let bad = !task["outputTokenLimit"].is_null() && limit.is_none()
        || task["singleRequest"] == true && task.get("outputTokenLimit").is_none();
    if bad {
        return json!({"blocked":true});
    }
    let route = i.get("route").unwrap_or(&task["route"]);
    let rows = i["tasks"].as_array().map_or(&[][..], Vec::as_slice);
    let by_id = rows
        .iter()
        .filter_map(|r| Some((r["id"].as_str()?, r)))
        .collect();
    let group = origin(task, &by_id);
    let mut fence = None;
    let mut latest = None;
    for (index, r) in rows.iter().enumerate() {
        let Some(at) = r["lastCallAt"].as_i64() else {
            continue;
        };
        if !same_route(route, r) || r["callState"] != "completed" {
            continue;
        }
        let order = (at, index);
        if empty(r)
            && limit.is_none() == (r.get("requestMaxTokens") == Some(&Value::Null))
            && group.is_some()
            && origin(r, &by_id) == group
        {
            if fence.is_none_or(|(prev, _)| order > prev) {
                fence = Some((order, r["requestMaxTokens"].as_u64().unwrap_or(800)))
            }
        } else if !s(r, "resultText").is_empty()
            && r["resultParseFailed"] != true
            && latest.is_none_or(|n| n < order)
            && let Ok(result) = extract::decode(s(r, "resultText"), r.get("requestMaxItems"))
            && (result["complete"] != false
                || result["items"]
                    .as_array()
                    .is_some_and(|items| !items.is_empty()))
        {
            latest = Some(order)
        }
    }
    let manual = task["manual"] == true && task["recoveryOf"].is_string();
    let blocked = fence.is_some_and(|(stamp, prior)| {
        latest.is_none_or(|n| n <= stamp) && limit.map_or(!manual, |n| n <= prior)
    });
    json!({"blocked":blocked,"maxTokens":limit})
}
pub(crate) fn uncertain(t: &Value) -> bool {
    t["status"] == "unknown"
        || matches!(s(t, "callState"), "requested" | "unknown")
        || (t["status"] == "failed"
            && t["callState"] == "completed"
            && matches!(s(t, "resultFinishKind"), "error" | "aborted"))
}
pub(crate) fn restart(t: &Value) -> Value {
    if t["status"] == "failed" && t["callState"] == "completed" && uncertain(t) {
        let mut patch = json!({"status":"unknown","callState":"unknown","reason":"旧版仅记录了宿主错误，模型结果未知；请确认后手动重试"});
        if t["budgetReservation"]["state"] == "settled" {
            patch["budgetReservation"] = t["budgetReservation"].clone();
            patch["budgetReservation"]["state"] = json!("reserved")
        }
        return patch;
    }
    if t["status"] != "running" {
        return Value::Null;
    }
    if uncertain(t) {
        return json!({"status":"unknown","callState":"unknown","reason":"提取请求发送后进程退出，结果未知；请确认后手动重试"});
    }
    if t["resultText"].is_string() {
        return json!({"status":"pending","callState":"completed","replay":true,"reason":"进程重启后本地重放已保存的模型结果"});
    }
    if t["callState"] == "completed" {
        return json!({"status":"unknown","callState":"unknown","reason":"模型已结束但结果未持久化，无法自动重放；请人工确认后重试"});
    }
    json!({"status":"pending","callState":"not-sent","reason":"进程重启时尚未发送请求"})
}
pub fn request(i: &Value) -> Result<Value> {
    let t = &i["task"];
    Ok(match s(i, "action") {
        "capacity" => capacity(i),
        "automatic" => automatic(t),
        "usage" => usage(&i["usage"]),
        "day" => json!(day(i["at"].as_i64().context("invalid timestamp")?)),
        "receipt" => receipt(&i["day"], &i["at"], &i["calendar"]),
        "empty" => json!(empty(t)),
        "uncertain" => json!(uncertain(t)),
        "restart" => restart(t),
        _ => bail!("invalid receipt operation"),
    })
}

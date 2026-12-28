//! Eligibility and scheduling are independent of the host transport. Never
//! infer consent to send an interrupted durable write as a new request.
use super::*;
pub fn delay(tries: i64) -> i64 {
    (15_000_i64 << tries.clamp(0, 8)).min(3_600_000)
}
pub fn plan(t: &Value, c: &Value) -> Value {
    let state = s(t, "status");
    let phase = s(t, "callState");
    if c["enabled"] != true
        || c["automatic"] != true
        || t["revokedOnRestore"] == true
        || t["continuationTaskIds"]
            .as_array()
            .is_some_and(|l| !l.is_empty())
        || t["segment"]["entries"].as_array().is_none_or(Vec::is_empty)
        || !matches!(state, "failed" | "unknown" | "partial")
    {
        return Value::Null;
    }
    let missing = !s(t, "replayUnavailableSourceId").is_empty();
    let local = state == "failed"
        && phase == "completed"
        && t["resultText"].is_string()
        && (t["resultParseFailed"] != true || missing)
        && !matches!(s(t, "resultFinishKind"), "error" | "aborted");
    if !local {
        if c["autoRetry"] != true
            || t["singleRequest"] == true
            || t["localRepair"] == true
            || t["localWriteFailed"] == true
            || missing
            || phase == "requested"
        {
            return Value::Null;
        }
        if !match state {
            "unknown" => phase == "unknown",
            "failed" => {
                [
                    "resultParseFailed",
                    "repairLeaf",
                    "routeMissing",
                    "sourceMissing",
                ]
                .iter()
                .any(|k| t[k] == true)
                    || phase == "completed"
                        && s(t, "resultText").is_empty()
                        && t["resultFinishKind"] == "tool-calls"
            }
            "partial" => phase == "completed",
            _ => false,
        } {
            return Value::Null;
        }
    }
    let Some(start) = ["lastCallAt", "completedAt", "repairCheckedAt", "failedAt"]
        .iter()
        .filter_map(|k| t[k].as_i64())
        .filter(|n| *n > 0)
        .max()
        .or(t["updatedAt"].as_i64())
        .or(t["createdAt"].as_i64())
    else {
        return Value::Null;
    };
    json!({"local":local,"at":start.saturating_add(delay(t["repairTries"].as_i64().unwrap_or(0)))})
}
pub fn routes(t: &Value, configured: &Value, current: &Value, metadata: bool) -> Value {
    let prior = &t["route"];
    let mut seen = std::collections::HashSet::new();
    let mut result = vec![];
    let unavailable = matches!(
        s(t, "resultFailureCode"),
        "UNKNOWN_MODEL" | "UNKNOWN_PROVIDER"
    ) || t["resultHttpStatus"] == 404
        || t["routeMissing"] == true;
    let valid = |x: &Value| !s(x, "provider").is_empty() && !s(x, "model").is_empty();
    let candidates = if valid(configured) {
        vec![configured]
    } else if unavailable {
        vec![current, prior]
    } else {
        vec![prior, current]
    };
    for v in candidates {
        if !valid(v)
            || (!s(prior, "provider").is_empty() && prior["provider"] != v["provider"])
            || (!metadata && (unavailable || v != prior))
            || !seen.insert(s(v, "model"))
        {
            continue;
        }
        result.push(json!({"provider":v["provider"],"model":v["model"]}))
    }
    json!(result)
}

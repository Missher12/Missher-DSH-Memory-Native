//! V2 disk envelopes contain no raw session id. Treat the recent-session
//! directory as a cache. The receipt itself is checked again on every read.
use super::*;
fn array(v: &Value, check: impl Fn(&Value) -> bool) -> bool {
    v.as_array().is_some_and(|a| a.iter().all(check))
}
fn whole(v: &Value) -> bool {
    v.as_u64().is_some_and(|n| n <= 9_007_199_254_740_991)
}
fn evidence(v: &Value, text: bool) -> bool {
    v["id"].is_string()
        && whole(&v["revision"])
        && v["revision"] != 0
        && (!text || v["text"].is_string())
        && array(&v["sourceRefs"], |r| {
            r.is_object() && (r["sourceId"].is_null() || r["sourceId"].is_string())
        })
}
fn usage(v: &Value) -> bool {
    ["at", "tokens", "items", "budget"]
        .iter()
        .all(|&key| whole(&v[key]))
        && v["tokens"].as_u64() <= v["budget"].as_u64()
}
pub(super) fn report(v: &Value) -> bool {
    let pending = v["outcome"] == "pending";
    let deep = &v["localDeepRecall"];
    valid(s(v, "projectKey"))
        && (pending || matches!(s(v, "outcome"), "completed" | "aborted"))
        && v.get("contextUsage").is_none_or(usage)
        && (deep.is_null()
            || deep["queries"].is_array()
                && deep["tokens"].is_number()
                && deep["limit"].is_number())
        && array(&v["questions"], |q| {
            q["query"].is_string()
                && q["answerCoverage"].is_string()
                && q.get("answerExcerpt")
                    .is_some_and(|a| a.is_null() || a.is_string())
                && (!pending || q["answerCoverage"] == "pending" && q["answerExcerpt"].is_null())
                && array(&q["hits"], |h| evidence(h, false))
                && array(&q["notInjected"], |h| evidence(h, false))
                && array(&q["injected"], |h| evidence(h, true))
        })
}
pub(super) fn rollup(value: &Value, previous: &Value) -> Value {
    let mut counts = previous.as_object().cloned().unwrap_or_default();
    let mut record = || -> Option<()> {
        let time = value["at"].as_i64()?;
        let key = value["turnKey"].as_str().filter(|t| !t.is_empty())?;
        let turn = sha(key);
        for q in value["questions"].as_array()? {
            for h in q["injected"].as_array()? {
                if matches!(s(h, "kind"), "source" | "knowledge") {
                    continue;
                }
                let project = if h["scope"] == "global" {
                    &Value::Null
                } else {
                    &value["projectKey"]
                };
                let k = sha(json!([project, h["id"], h["revision"]]).to_string());
                let last = counts.entry(k).or_insert(Value::Null);
                if last["turn"] == turn || last["at"].as_i64().is_some_and(|t| t > time) {
                    continue;
                }
                let count = last["count"]
                    .as_u64()
                    .filter(|n| *n < 9_007_199_254_740_991)
                    .unwrap_or(0);
                *last = json!({"count":count+1,"turn":turn,"at":time})
            }
        }
        Some(())
    };
    if value["outcome"] == "completed" {
        record();
    }
    Value::Object(counts)
}
fn references(v: &Value, t: &Value, project: &Value) -> bool {
    if let Some(rows) = v.as_array() {
        return rows.iter().any(|r| references(r, t, project));
    }
    let Some(row) = v.as_object() else {
        return false;
    };
    if let Some(id) = v["id"].as_str() {
        if t["records"].get(id).is_some() {
            return true;
        }
        if let Some(n) = v["revision"].as_u64()
            && t["revisions"][id]
                .as_array()
                .is_some_and(|list| list.contains(&json!(n)))
        {
            return true;
        }
        let key = if v["scope"] == "global" {
            &Value::Null
        } else {
            v.get("projectKey")
                .filter(|v| !v.is_null())
                .unwrap_or(project)
        };
        let mut scopes = vec![key, &Value::Null];
        if row.contains_key("scope") || row.contains_key("projectKey") {
            scopes.truncate(1)
        }
        let any = json!("*");
        scopes.push(&any);
        for scope in scopes {
            let k = json!([scope, id]).to_string();
            if let Some(n) = t["through"][&k].as_u64()
                && n > 0
                && (!whole(&v["revision"]) || v["revision"].as_u64() <= Some(n))
            {
                return true;
            }
        }
    }
    if let Some(id) = v["sourceId"].as_str()
        && t["sources"].get(id).is_some()
    {
        return true;
    }
    row.values().any(|r| references(r, t, project))
}
pub(crate) fn request(i: &Value) -> Result<Value> {
    let v = &i["value"];
    Ok(match s(i, "action") {
        "rollup" => rollup(v, &i["previous"]),
        "report" => json!(report(v)),
        "usage" => json!(usage(v)),
        "envelope" => json!(
            v["version"] == 1
                && v["sessionKey"] == i["key"]
                && v["profileIdentity"].is_string()
                && (i["any"] == true || v["profileIdentity"] == i["profile"])
                && v["projectKey"] == v["report"]["projectKey"]
                && report(&v["report"])
        ),
        "references" => json!(references(v, &i["targets"], &v["projectKey"])),
        "index" => {
            let raw = s(i, "raw");
            let rows: Value = serde_json::from_str(raw)?;
            ensure!(
                array(&rows, |r| s(r, "sessionKey").len() == 64
                    && s(r, "sessionKey")
                        .bytes()
                        .all(|b| b.is_ascii_hexdigit() && !b.is_ascii_uppercase())
                    && valid(s(r, "projectKey"))
                    && r["at"].is_number()),
                "invalid session list"
            );
            json!(format!(
                "{{\"version\":1,\"checksum\":\"{}\",\"sessions\":{raw}}}\n",
                sha(raw)
            ))
        }
        _ => bail!("invalid report operation"),
    })
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn counts_turns_and_fences_project_revisions() {
        for n in 1..40 {
            let h = json!({"id":"a","revision":n,"scope":"project"});
            let mut r = json!({"outcome":"completed","at":1,"turnKey":"t","projectKey":"demo","questions":[{"injected":[h,h]}]});
            let counted = rollup(&r, &Value::Null);
            assert_eq!(
                counted.as_object().unwrap().values().next().unwrap()["count"],
                1
            );
            assert_eq!(rollup(&r, &counted), counted);
            for key in ["demo", "elsewhere", "*"] {
                let mut t = json!({"through":{}});
                t["through"][json!([key, "a"]).to_string()] = json!(n);
                assert_eq!(references(&r, &t, &r["projectKey"]), key != "elsewhere");
                r["questions"][0]["injected"][0]["revision"] = json!(n);
            }
        }
    }
}

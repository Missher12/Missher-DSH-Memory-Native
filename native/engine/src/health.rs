//! Redacted operational status. Old tasks contribute to review counts.
//! Only failures observed by this runtime affect live extraction status.
use super::*;
fn n(v: &Value, key: &str) -> u64 {
    v[key].as_u64().unwrap_or_default().min(u32::MAX.into())
}
fn events(rows: &Value) -> Vec<Value> {
    rows.as_array()
        .into_iter()
        .flatten()
        .take(24)
        .filter_map(|row| {
            let code = s(row, "code");
            let count = row["count"].as_u64()?;
            let at = row["at"].as_u64()?;
            (matches!(
                code,
                "index-rebuilt"
                    | "cache-rebuilt"
                    | "rust-fallback"
                    | "semantic-restored"
                    | "lexical-restored"
                    | "injection-restored"
                    | "obsidian-restored"
                    | "storage-restored"
                    | "local-replay"
                    | "local-write"
                    | "json-repaired"
                    | "partial-saved"
                    | "receipt-saved"
                    | "replacement-restored"
            ) && (1..=9_007_199_254_740_991).contains(&count)
                && (1..=8_640_000_000_000_000).contains(&at))
            .then(|| json!({"code":code,"count":count,"at":at}))
        })
        .collect()
}
pub fn log(i: &Value) -> Value {
    let mut rows = events(&i["rows"]);
    if let Some(item) = events(&json!([i["item"]])).pop() {
        let at = item["at"].as_u64().unwrap();
        if let Some(r) = rows.first_mut()
            && r["code"] == item["code"]
            && at
                .checked_sub(r["at"].as_u64().unwrap())
                .is_some_and(|dt| dt < 60000)
        {
            r["at"] = json!(at);
            r["count"] = json!(
                (r["count"].as_u64().unwrap() + item["count"].as_u64().unwrap())
                    .min(9_007_199_254_740_991)
            );
        } else {
            rows.insert(0, item);
            rows.truncate(24);
        }
    }
    Value::Array(rows)
}
pub fn report(i: &Value) -> Value {
    let c = &i["checks"];
    let queue = if i["capture"].is_object() {
        &i["capture"]
    } else {
        &c["capture"]
    };
    let partial = n(queue, "partial");
    let stopped = n(&c["capture"], "stoppedPartial").min(partial);
    let failed = n(queue, "failed");
    let unknown = n(queue, "unknown");
    let running = n(queue, "running");
    let corrupt = i["scopes"]
        .as_array()
        .into_iter()
        .flatten()
        .map(|v| n(v, "corrupt"))
        .sum::<u64>();
    let counts = json!({"total":n(i,"total"),"memories":n(i,"total"),"deleted":n(i,"deleted"),"corruptLines":corrupt,"pending":n(queue,"pending"),"running":running,"partial":partial,"stoppedPartial":stopped,"failed":failed,"unknown":unknown});
    let r = &c["receipts"];
    let capture = c["capture"]["reviewCount"]
        .as_u64()
        .unwrap_or(failed + unknown + partial - stopped)
        .min(u32::MAX.into());
    let review = json!({"capture":capture,"unknown":n(r,"unknown"),"partial":n(r,"partial"),"failed":n(r,"failed"),"pending":n(r,"pending"),"unreadable":n(r,"unreadable"),"references":n(r,"references"),"total":capture+n(r,"unknown")+n(r,"partial")+n(r,"failed")});
    let isolation = match s(i, "isolation") {
        "profile" => "profile",
        "explicit" => "explicit",
        _ => "unavailable",
    };
    let unavailable = i["unavailable"].is_object();
    let mut issues = vec![];
    if unavailable {
        issues.push(match s(&i["unavailable"], "code") {
            "storage-owner-conflict" => "storage-owner-conflict",
            "storage-probe-failed" => "storage-probe-failed",
            _ => "storage-unavailable",
        })
    }
    if i["settingsIssue"].is_object() {
        issues.push(if i["settingsIssue"]["code"] == "settings-invalid" {
            "settings-invalid"
        } else {
            "settings-unreadable"
        })
    }
    if !unavailable && isolation != "profile" {
        issues.push("profile-explicit")
    }
    if !i["maintenance"]["backupError"].is_null() && i["maintenance"]["backupError"] != false {
        issues.push("backup-failed")
    }
    if corrupt > 0 {
        issues.push("corrupt-lines")
    }
    if c["capture"]["degraded"] == true || n(r, "unreadable") > 0 {
        issues.push("journal-damaged")
    }
    if c["inspectionFailed"] == true {
        issues.push("inspection-failed")
    }
    let mut components = json!({});
    for name in [
        "storage",
        "panel",
        "hooks",
        "capture",
        "extraction",
        "lexical",
        "semantic",
        "injection",
        "obsidian",
    ] {
        let x = &c[name];
        let hooks = &c["hooks"];
        let last = s(x, "lastStatus");
        let state = s(x, "state");
        let (st, issue) = match name {
            "storage" if state == "failed" => ("attention", "storage-probe-failed"),
            "storage" if unavailable => ("unavailable", ""),
            "storage" if state == "pending" => ("running", ""),
            "storage" => ("ready", ""),
            "panel" if x["transport"] == "unavailable" => ("unavailable", "panel-unavailable"),
            "panel" if x["selfTest"] == "failed" => ("attention", "panel-check-failed"),
            "panel" if x["selfTest"] == "ready" => ("ready", ""),
            "hooks" if x["sessionEventRegistered"] == false || x["preStepRegistered"] == false => {
                ("attention", "hooks-unavailable")
            }
            "hooks" if n(x, "events") + n(x, "preSteps") > 0 => ("ready", ""),
            "capture" | "extraction" | "injection" | "obsidian" if x["enabled"] == false => {
                ("disabled", "")
            }
            "capture" if running > 0 => ("running", ""),
            "capture" if n(hooks, "userMessages") > 0 => ("ready", ""),
            "extraction" if n(x, "routeUnavailable") > 0 => {
                ("attention", "extraction-route-unavailable")
            }
            "extraction" if n(x, "running") > 0 => ("running", ""),
            "extraction" if last == "unknown" && unknown > 0 => ("attention", "capture-unknown"),
            "extraction" if last == "failed" && failed > 0 => ("attention", "capture-incomplete"),
            "extraction" if !last.is_empty() => ("ready", ""),
            "lexical" if n(x, "failures") > 0 && x["failing"] != false => {
                ("attention", "lexical-failed")
            }
            "lexical" if n(x, "runs") > 0 => ("ready", ""),
            "semantic" if state == "disabled" => ("disabled", ""),
            "semantic" if state == "failed" => ("attention", "semantic-failed"),
            "semantic"
                if matches!(
                    state,
                    "loading" | "preparing" | "downloading" | "importing" | "indexing"
                ) =>
            {
                ("running", "")
            }
            "semantic" if state == "ready" => ("ready", ""),
            "injection" if n(x, "failures") > 0 && x["failing"] != false => {
                ("attention", "injection-failed")
            }
            "injection" if n(x, "injected") > 0 => ("ready", ""),
            "obsidian" if x["running"] == true => ("running", ""),
            "obsidian"
                if n(x, "errors") > 0 || x["watchersReady"] == false && n(x, "lastAt") > 0 =>
            {
                ("attention", "obsidian-failed")
            }
            "obsidian" if n(x, "lastAt") > 0 => ("ready", ""),
            _ => ("waiting", ""),
        };
        let action = match name {
            "storage" if unavailable => "reload",
            "capture" | "extraction" | "injection" if st != "ready" => "capture",
            "semantic" if st != "ready" => "model",
            "obsidian" => "obsidian",
            _ => "none",
        };
        if !issue.is_empty() && !issues.contains(&issue) {
            issues.push(issue)
        }
        components[name] =
            json!({"state":st,"action":action,"issue":(!issue.is_empty()).then_some(issue)});
    }
    let status = if unavailable {
        "unavailable"
    } else if issues.iter().any(|x| *x != "semantic-failed") {
        "attention"
    } else {
        "ok"
    };
    json!({"at":now(),"version":env!("CARGO_PKG_VERSION"),"status":status,"isolation":isolation,"issues":issues,"counts":counts,"components":components,"review":review,"recent":events(&c["recent"])})
}
#[derive(Default)]
pub struct Live {
    events: u64,
    queries: u64,
    users: u64,
    injected: u64,
    failed: bool,
    last: Option<&'static str>,
    recent: Value,
}
impl Live {
    pub fn observe(&mut self, op: &str, i: &Value, result: &Result<Value>) {
        match op {
            "recall" => {
                self.queries += 1;
                self.failed = result.is_err();
                if result.as_ref().is_ok_and(|v| !s(v, "block").is_empty()) {
                    self.injected += 1
                }
            }
            "event" => {
                self.events += 1;
                if i["data"]["message"]["role"] == "user"
                    || i["data"]["inserted"]
                        .as_array()
                        .is_some_and(|rows| rows.iter().any(|r| r["role"] == "user"))
                {
                    self.users += 1
                }
            }
            "settle" => {
                if let Ok(v) = result {
                    let applied = n(v, "applied");
                    if applied > 0 {
                        self.recent = log(
                            &json!({"rows":self.recent,"item":{"at":now(),"code":if v["status"]=="done"{"local-write"}else{"partial-saved"},"count":applied}}),
                        );
                    }
                    self.last = match s(v, "status") {
                        "done" => Some("done"),
                        "unknown" => Some("unknown"),
                        "partial" => Some("partial"),
                        "retry" | "blocked" | "failed" => Some("failed"),
                        _ => self.last,
                    }
                }
            }
            _ => {}
        }
    }
    pub fn snapshot(&self, out: &Value, settings: &Value) -> Value {
        let capture = &out["capture"];
        let checks = json!({
   "recent":self.recent,
   "panel":{"selfTest":"ready"},
   "hooks":{"events":self.events,"preSteps":self.queries,"userMessages":self.users},
   "capture":{"enabled":settings["captureEnabled"],"stoppedPartial":out["captureStoppedPartial"]},
   "extraction":{"enabled":settings["captureEnabled"],"running":capture["running"],"lastStatus":self.last},
   "semantic":{"state":out["semantic"]["state"]},
   "lexical":{"runs":self.queries,"failures":u8::from(self.failed)},
   "injection":{"enabled":settings["injectEnabled"],"injected":self.injected,"attempts":self.queries},
   "obsidian":{"enabled":settings["obsidianAutoSync"]}});
        report(
            &json!({"isolation":out["health"]["isolation"],"total":out["total"],"deleted":out["deleted"],"capture":capture,"checks":checks,"settingsIssue":out["settingsIssue"],"maintenance":{"backupError":out["maintenance"]["backupError"]}}),
        )
    }
}

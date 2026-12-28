//! Aggregate only counts, durations and token usage. Never persist a copy of
//! a prompt, provider settings or recalled text in the usage log.
use super::*;
use chrono::{DateTime, Days, Local};
use std::collections::BTreeMap;
pub fn install(db: &Connection) -> Result<()> {
    db.execute_batch("CREATE TABLE IF NOT EXISTS metrics(at INTEGER NOT NULL,data TEXT NOT NULL);CREATE INDEX IF NOT EXISTS recent_metrics ON metrics(at)")?;
    Ok(())
}
fn metric(v: &Value, at: i64) -> Option<Value> {
    let kind = s(v, "kind");
    if !matches!(kind, "inject" | "extract") {
        return None;
    }
    let mut row = json!({"kind":kind,"at":at,"tokens":v["tokens"].as_u64().unwrap_or_default(),"items":v["items"].as_u64().unwrap_or_default()});
    if kind == "inject" {
        if v["budget"].is_u64() {
            row["budget"] = v["budget"].clone()
        }
    } else {
        for k in ["calls", "applied"] {
            if v[k].is_u64() {
                row[k] = v[k].clone()
            }
        }
        if matches!(
            s(v, "outcome"),
            "done" | "failed" | "partial" | "unknown" | "skipped" | "completed" | "not-sent"
        ) {
            row["outcome"] = v["outcome"].clone()
        }
        if row["calls"] == 0 {
            row["tokens"] = json!(0)
        } else {
            for (label, provider) in [
                ("inputTokens", "providerInputTokens"),
                ("outputTokens", "providerOutputTokens"),
                ("totalTokens", "providerTotalTokens"),
            ] {
                if let Some(value) = v["usage"][label].as_u64().or(v[provider].as_u64()) {
                    row[provider] = json!(value)
                }
            }
        }
    }
    Some(row)
}
pub fn record(db: &Connection, input: &Value) -> Result<()> {
    let v = metric(input, input["at"].as_i64().context("time")?).context("usage kind")?;
    db.prepare_cached("INSERT INTO metrics VALUES(?,?)")?
        .execute(params![v["at"].as_i64().context("time")?, v.to_string()])?;
    Ok(())
}
fn add(target: &mut Value, key: &str, n: u64) {
    target[key] = json!(target[key].as_u64().unwrap_or(0).saturating_add(n));
}
pub(crate) fn day(at: i64) -> Option<String> {
    Some(
        DateTime::from_timestamp_millis(at)?
            .with_timezone(&Local)
            .date_naive()
            .to_string(),
    )
}
fn local_usage(db: &Connection) -> Result<Value> {
    window(Some(db), &[], now(), 7)
}
fn window(db: Option<&Connection>, archive: &[u8], at: i64, days_back: u64) -> Result<Value> {
    let today = DateTime::from_timestamp_millis(at)
        .context("invalid day")?
        .with_timezone(&Local)
        .date_naive();
    let days_back = days_back.clamp(1, 90);
    let mut days = BTreeMap::new();
    for n in 0..days_back {
        let date = today
            .checked_sub_days(Days::new(n))
            .context("invalid range")?
            .to_string();
        days.insert(date.clone(),json!({"date":date,"inject":{"calls":0,"items":0,"tokens":0,"overBudget":0},"extract":{"calls":0,"items":0,"tokens":0,"applied":0,"providerCalls":0,"providerInputCalls":0,"providerOutputCalls":0,"providerTotalCalls":0,"providerInputTokens":0,"providerOutputTokens":0,"providerTotalTokens":0}}));
    }

    let mut last_inject = Value::Null;
    let mut last_extract = Value::Null;
    let mut consume = |v: Value| {
        let Some(at) = v["at"].as_i64() else { return };
        let Some(key) = day(at) else { return };
        let Some(d) = days.get_mut(&key) else { return };
        let kind = s(&v, "kind");
        if !matches!(kind, "inject" | "extract") {
            return;
        }
        let b = &mut d[kind];
        if kind == "extract" {
            add(b, "applied", v["applied"].as_u64().unwrap_or(0));
            if v["calls"] == 0 {
                return;
            }
            let mut usage = false;
            for part in ["Input", "Output", "Total"] {
                let k = format!("provider{part}Tokens");
                if let Some(n) = v[&k].as_u64() {
                    add(b, &k, n);
                    add(b, &format!("provider{part}Calls"), 1);
                    usage = true
                }
            }
            if usage {
                add(b, "providerCalls", 1)
            }
            if at >= last_extract["at"].as_i64().unwrap_or(0) {
                last_extract =
                    json!({"at":at,"tokens":v["tokens"],"items":v["items"],"applied":v["applied"]})
            }
        } else {
            let tokens = v["tokens"].as_u64().unwrap_or(0);

            if v["budget"].as_u64().is_some_and(|limit| tokens > limit) {
                add(b, "overBudget", 1)
            }
            if at >= last_inject["at"].as_i64().unwrap_or(0) {
                last_inject = json!({"at":at,"tokens":tokens,"items":v["items"]})
            }
        }
        add(b, "calls", 1);
        for k in ["items", "tokens"] {
            add(b, k, v[k].as_u64().unwrap_or(0))
        }
    };
    for line in archive.split(|b| *b == 10) {
        if let Ok(v) = serde_json::from_slice(line) {
            consume(v)
        }
    }
    if let Some(db) = db {
        if let Some(bytes) = db
            .query_row(
                "SELECT content FROM legacy WHERE path='usage.jsonl'",
                [],
                |r| r.get::<_, Vec<u8>>(0),
            )
            .optional()?
        {
            for line in bytes.split(|&b| b == 10) {
                if let Ok(v) = serde_json::from_slice(line) {
                    consume(v)
                }
            }
        }
        let mut stmt = db.prepare_cached("SELECT data FROM metrics WHERE at>=? ORDER BY at")?;
        let mut rows = stmt.query([at.saturating_sub((days_back as i64 + 1) * 86400000)])?;
        while let Some(r) = rows.next()? {
            consume(parse(r.get(0)?)?)
        }
    }
    let peak = days
        .values()
        .filter_map(|v| v["inject"]["tokens"].as_u64())
        .max()
        .unwrap_or(0);
    let days = days.into_values().collect::<Vec<_>>();
    let mut totals = json!({});
    for d in &days {
        for kind in ["inject", "extract"] {
            for (key, n) in d[kind].as_object().unwrap() {
                let name = if key == "overBudget" {
                    key.clone()
                } else {
                    format!("{kind}{}{}", key[0..1].to_uppercase(), &key[1..])
                };
                add(&mut totals, &name, n.as_u64().unwrap_or(0));
            }
        }
    }
    for part in ["Input", "Output", "Total"] {
        if totals[format!("extractProvider{part}Calls")] == 0 {
            totals[format!("extractProvider{part}Tokens")] = Value::Null
        }
    }
    let avg = (totals["injectTokens"].as_f64().unwrap_or(0.)
        / totals["injectCalls"].as_f64().unwrap_or(0.).max(1.))
    .round() as u64;
    Ok(
        json!({"lastInjection":last_inject,"lastExtraction":last_extract,"usage":{"windowDays":days_back,"days":days,"totals":totals,"peakInjectTokens":peak,"avgInjectTokens":avg}}),
    )
}
// Offline V2 exchange. Only the usage log in the caller's chosen working
// directory can be addressed. The live engine uses SQLite, never this path.
pub fn archive(request: &Value) -> Result<Value> {
    #[cfg(unix)]
    use std::os::unix::fs::MetadataExt;
    let root = std::env::current_dir()?;
    ensure!(
        !root.join(".memory3").try_exists()? && !root.join("meta.json").try_exists()?,
        "offline archive required"
    );
    let file = root.join("usage.jsonl");
    let guard = fs::File::open(&root)?;
    guard.lock()?;
    if let Ok(info) = file.symlink_metadata() {
        ensure!(info.is_file(), "redirected log");
        #[cfg(unix)]
        ensure!(info.nlink() == 1, "redirected log")
    }
    let original = vault::read(&file)?;
    let text = original.as_deref().unwrap_or_default();
    if let Some(opts) = request.get("read") {
        return Ok(window(
            None,
            text.as_bytes(),
            opts["now"].as_i64().unwrap_or_else(now),
            opts["days"].as_u64().unwrap_or(7),
        )?["usage"]
            .take());
    }
    let rows = request["append"].as_array().context("usage rows")?;
    let mut next = if text.len() > 256 * 1024 {
        let mut tail = text
            .lines()
            .rev()
            .filter(|line| !line.is_empty())
            .take(2000)
            .collect::<Vec<_>>();
        tail.reverse();
        tail.join("\n")
    } else {
        text.to_owned()
    };
    let mut written = 0;
    for entry in rows {
        let Some(v) = metric(entry, entry["at"].as_i64().unwrap_or_else(now)) else {
            continue;
        };
        if !next.is_empty() && !next.ends_with('\n') {
            next.push('\n')
        }
        next.push_str(&v.to_string());
        next.push('\n');
        written += 1;
    }
    if written > 0 {
        vault::replace(&file, original.as_deref(), &next)?
    }
    Ok(json!(written))
}
pub(crate) fn timings(items: &[Value]) -> Value {
    let mut out = json!({});
    for (name, from, to) in [
        ("queue", "createdAt", "lastCallAt"),
        ("model", "lastCallAt", "resultReceivedAt"),
        ("parse", "resultReceivedAt", "parsedAt"),
        ("apply", "parsedAt", "completedAt"),
        ("total", "createdAt", "completedAt"),
    ] {
        let mut ms = items
            .iter()
            .filter(|v| {
                v["attempts"] == 1
                    && v["status"] == "done"
                    && v["continuationTaskIds"]
                        .as_array()
                        .is_none_or(Vec::is_empty)
            })
            .filter_map(|v| {
                let start = v["createdAt"].as_i64()?;
                let call = v["lastCallAt"].as_i64()?;
                let end = v["completedAt"].as_i64()?;
                if call < start || end < call {
                    return None;
                }
                if !matches!(name, "queue" | "total") {
                    let received = v["resultReceivedAt"].as_i64()?;
                    let parsed = v["parsedAt"].as_i64()?;
                    if received < call || parsed < received || end < parsed {
                        return None;
                    }
                }
                v[to].as_i64()?.checked_sub(v[from].as_i64()?)
            })
            .filter(|&x| x >= 0)
            .collect::<Vec<_>>();
        ms.sort_unstable();
        let p = |n: usize| ms.get((ms.len() * n).div_ceil(100).saturating_sub(1));
        out[name] = json!({"count":ms.len(),"p50":p(50),"p95":p(95)});
    }
    out
}
pub fn capture(db: &Connection, out: &mut Value) -> Result<()> {
    let items = out["tasks"].as_array().context("tasks")?;
    let stopped = items
        .iter()
        .filter(|v| v["status"] == "partial" && v["locked"] == true)
        .count();
    let unavailable = items
        .iter()
        .filter(|v| {
            matches!(s(v, "error"), "UNKNOWN_MODEL" | "NO_AUTHORIZATION") || v["httpStatus"] == 404
        })
        .count();
    let review = items
        .iter()
        .filter(|v| v["status"] == "unknown" || v["status"] == "failed")
        .count();
    let timing = timings(items);
    let (sources, bytes): (i64, i64) = db.query_row(
        "SELECT count(*),coalesce(sum(length(cast(data as blob))),0) FROM sources",
        [],
        |r| Ok((r.get(0)?, r.get(1)?)),
    )?;
    let task_bytes: i64 = db.query_row(
        "SELECT coalesce(sum(length(cast(data as blob))),0) FROM tasks",
        [],
        |r| r.get(0),
    )?;
    let used:i64=db.query_row("SELECT count(*) FROM requests WHERE state!='not-sent' AND at>=strftime('%s','now','localtime','start of day','utc')*1000",[],|r|r.get(0))?;
    let mut turns = 0;
    let mut pending = 0;
    let mut corrupt = 0;
    let mut replacements = 0;
    let mut extra = 0;
    for name in [
        "capture/capture-turns.jsonl",
        "capture/capture-replacements.jsonl",
    ] {
        if let Some(bytes) = db
            .query_row("SELECT content FROM legacy WHERE path=?", [name], |r| {
                r.get::<_, Vec<u8>>(0)
            })
            .optional()?
        {
            extra += bytes.len() as i64;
            let mut latest = HashMap::new();
            for l in bytes.split(|&b| b == 10).filter(|l| !l.is_empty()) {
                if let Ok(v) = serde_json::from_slice::<Value>(l) {
                    latest.insert(s(&v, "id").to_owned(), v);
                } else {
                    corrupt += 1
                }
            }
            if name.contains("turns") {
                turns = latest.len();
                pending = latest.values().filter(|v| v["status"] == "pending").count()
            } else {
                replacements = latest.len()
            }
        }
    }
    let storage = json!({"sources":{"count":sources,"bytes":bytes},"tasks":task_bytes,"turns":turns,"replacements":replacements,"bytes":bytes+task_bytes+extra});
    let v = json!({"timings":timing,"storageState":"ready","storage":storage,"budget":{"used":used},"stoppedPartial":stopped,"routeUnavailable":unavailable,"intakes":{"total":turns,"pending":pending,"corrupt":corrupt},"reviewCount":review,"health":{"corruptTasks":0},"degraded":corrupt>0});
    out.as_object_mut()
        .unwrap()
        .extend(v.as_object().unwrap().clone());
    Ok(())
}
#[derive(Default)]
pub struct Cache {
    stamp: Option<(u64, i64, i64)>,
    data: Value,
}
impl Engine {
    pub fn details(&mut self, out: &mut Value) -> Result<()> {
        let stamp = (self.db.total_changes(), self.version, now() / 60000);
        if self.insights.stamp != Some(stamp) {
            let capture = operations::tasks(&self.db, false)?;
            let last: Option<i64> = self.db.query_row(
                "SELECT max(updated) FROM revisions WHERE head=1 AND status!='deleted'",
                [],
                |r| r.get(0),
            )?;
            let mut detail = local_usage(&self.db)?;
            detail["lastCapturedAt"] = json!(last);
            for (field, name) in [
                ("capture", "counts"),
                ("captureBudget", "budget"),
                ("captureStorage", "storage"),
                ("captureStorageState", "storageState"),
                ("captureStoppedPartial", "stoppedPartial"),
                ("captureTimings", "timings"),
            ] {
                detail[field] = capture[name].clone()
            }
            detail["maintenance"] = self
                .db
                .query_row("SELECT v FROM meta WHERE k='maintenance'", [], |r| r.get(0))
                .optional()?
                .map(parse)
                .transpose()?
                .unwrap_or_default();
            self.insights = Cache {
                stamp: Some(stamp),
                data: detail,
            }
        }
        out.as_object_mut()
            .unwrap()
            .extend(self.insights.data.as_object().unwrap().clone());
        out["acceleration"] = json!({"engine":"rust","index":"fts5","fallbacks":self.fallbacks});
        out["idleMaintenance"] = json!(if self.settings["maintenanceEnabled"] == true {
            if out["maintenance"]["at"]
                .as_i64()
                .is_some_and(|t| now() - t < 86400000)
            {
                "done"
            } else {
                "waiting"
            }
        } else {
            "disabled"
        });
        for field in ["lastRecall", "contextUsage", "settingsIssue"] {
            out[field] = Value::Null
        }
        let current = out["currentProjectKey"].clone();
        out["scope"] = json!(if current.is_null() {
            "global"
        } else {
            "project"
        });
        out["projectKey"] = current;
        Ok(())
    }
}

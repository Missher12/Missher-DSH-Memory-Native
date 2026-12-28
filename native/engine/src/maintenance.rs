//! Idle work has no provider path. Preserve original revisions and a verified
//! pre-change backup. Each run re-checks current state before archiving.
use super::*;
fn eligible(v: &Value, at: i64, days: i64) -> bool {
    let updated = v["updatedAt"]
        .as_i64()
        .or(v["observedAt"].as_i64())
        .unwrap_or(at);
    days > 0
        && v["status"] == "active"
        && v["kind"] == "episode"
        && v["pinned"] != true
        && v["confidence"].as_f64().unwrap_or(0.5) < 0.75
        && at.saturating_sub(updated) > days.saturating_mul(86400000)
}
fn due(at: i64, last: Option<i64>) -> bool {
    last.is_none_or(|last| last > at || at.saturating_sub(last) > 86400000)
}
pub(crate) fn request(i: &Value) -> Result<Value> {
    let at = i["now"].as_i64().unwrap_or_else(now);
    match s(i, "action") {
        "policy" => {
            Ok(json!({"enabled":i["enabled"]!=false,"days":i["days"].as_i64().unwrap_or(90)}))
        }
        "eligible" => Ok(json!(eligible(
            &i["row"],
            at,
            i["days"].as_i64().unwrap_or(90)
        ))),
        "due" => Ok(json!(i["pending"] == true || due(at, i["last"].as_i64()))),
        "obsolete" => {
            use std::collections::HashSet;
            let keep = i["keep"].as_u64().context("keep")? as usize;
            let mut preserved: HashSet<&str> = i["preserve"]
                .as_array()
                .context("preserved")?
                .iter()
                .filter_map(Value::as_str)
                .filter(|s| !s.is_empty())
                .collect();
            let mut obsolete = vec![];
            for (n, row) in i["entries"]
                .as_array()
                .context("entries")?
                .iter()
                .enumerate()
            {
                let path = s(row, "path");
                if preserved.len() < keep {
                    preserved.insert(path);
                }
                if !preserved.contains(path) {
                    obsolete.push(n)
                }
            }
            Ok(json!(obsolete))
        }
        _ => bail!("invalid maintenance action"),
    }
}
pub(crate) enum Decision {
    Ready(Value),
    Backup(Plan),
}
pub(crate) struct Plan {
    _lock: fs::File,
    at: i64,
    days: i64,
    config: Value,
}
impl Engine {
    pub fn maintain(&mut self, i: &Value) -> Result<Value> {
        match self.maintenance_plan(i)? {
            Decision::Ready(result) => Ok(result),
            Decision::Backup(plan) => {
                let result =
                    recovery::snapshot::Work::pin(self, Some(plan), i64::MAX, None)?.run()?;
                self.invalidate_reports();
                Ok(result)
            }
        }
    }
    pub(crate) fn maintenance_plan(&mut self, i: &Value) -> Result<Decision> {
        let vault = i["phase"] == "vault";
        if vault {
            if self.settings["obsidianAutoSync"] != true
                || s(&self.settings, "obsidianVaultPath").is_empty()
            {
                return Ok(Decision::Ready(json!({"state":"disabled"})));
            }
        } else if self.settings["maintenanceEnabled"] != true {
            return Ok(Decision::Ready(json!({"state":"disabled"})));
        }
        use chrono::Timelike;
        let light = i["phase"] == "light";
        let minimum = if vault {
            60_000
        } else if light || chrono::Local::now().hour() < 6 {
            900_000
        } else {
            1_800_000
        };
        if i["idleMs"].as_u64().unwrap_or(0) < minimum
            || !self.pending.is_empty()
            || self
                .db
                .prepare("SELECT 1 FROM tasks WHERE state IN ('requested','received')")?
                .exists([])?
        {
            return Ok(Decision::Ready(json!({"state":"waiting"})));
        }
        if vault {
            let result = self.vault("obsidianSync", &json!({}))?;
            return Ok(Decision::Ready(json!({"state":"done","result":result})));
        }
        if light {
            self.db.execute_batch("PRAGMA shrink_memory;")?;
            return Ok(Decision::Ready(json!({"state":"organized"})));
        }
        let at = now();
        let lock = self.root.join(".memory3/maintenance.lock");
        ensure!(!lock.is_symlink(), "maintenance path");
        // Windows cannot lock an append-only handle. Never truncate an active lock file.
        let file = fs::File::options()
            .create(true)
            .read(true)
            .write(true)
            .truncate(false)
            .open(lock)?;
        match file.try_lock() {
            Ok(()) => {}
            Err(fs::TryLockError::WouldBlock) => {
                return Ok(Decision::Ready(json!({"state":"waiting"})));
            }
            Err(fs::TryLockError::Error(error)) => return Err(error.into()),
        }
        let prev: Option<i64> = self
            .db
            .query_row(
                "SELECT json_extract(v,'$.at') FROM meta WHERE k='maintenance'",
                [],
                |r| r.get(0),
            )
            .optional()?;
        if !due(at, prev) {
            return Ok(Decision::Ready(json!({"state":"done"})));
        }
        let days = self.settings["retentionEpisodeDays"]
            .as_i64()
            .context("retention")?;
        Ok(Decision::Backup(Plan {
            _lock: file,
            at,
            days,
            config: self.config.clone(),
        }))
    }
}
impl Plan {
    pub(crate) fn apply(
        self,
        db: &mut Connection,
        version: i64,
        stage: recovery::snapshot::Stage,
        live: impl Fn() -> bool,
    ) -> Result<Value> {
        let (at, days) = (self.at, self.days);
        let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
        // Another profile process can edit during the full integrity scan.
        // Never archive anything outside the revision set we backed up.
        if !live()
            || recovery::snapshot::version(&tx)? != version
            || tx
                .prepare("SELECT 1 FROM tasks WHERE state IN ('requested','received')")?
                .exists([])?
        {
            return Ok(json!({"state":"waiting"}));
        }
        let mut archived = 0;
        let cfg = config::settings(&tx, &self.config)?;
        ensure!(
            cfg["maintenanceEnabled"] == true && cfg["retentionEpisodeDays"] == days,
            "maintenance policy changed"
        );
        if days > 0 {
            let pending=tx.prepare("SELECT scope,id,rev,body FROM revisions WHERE head=1 AND status='active' AND kind='episode' AND coalesce(confidence,0.5)<0.75 AND coalesce(json_extract(body,'$.pinned'),0)=0")?.query_map([],|r|Ok((r.get::<_,String>(0)?,r.get::<_,String>(1)?,r.get::<_,i64>(2)?,r.get::<_,String>(3)?)))?.collect::<rusqlite::Result<Vec<_>>>()?;
            for (scope, id, rev, raw) in pending {
                if !live() {
                    return Ok(json!({"state":"waiting"}));
                }
                if !eligible(&parse(raw)?, at, days) {
                    continue;
                }
                operations::mutate(
                    &tx,
                    "update",
                    &scope,
                    &json!({"id":id,"expectedRevision":rev,"patch":{"status":"archived"}}),
                )?;
                archived += 1;
            }
        }
        if !live() {
            return Ok(json!({"state":"waiting"}));
        }
        // No archival change is committed until a durable backup exists.
        let snapshot = stage.publish()?;
        let result =
            json!({"at":at,"state":"done","archived":archived,"backedUp":snapshot["path"]});
        tx.execute(
            "INSERT OR REPLACE INTO meta VALUES('maintenance',?)",
            [result.to_string()],
        )?;
        if !live() {
            return Ok(json!({"state":"waiting"}));
        }
        tx.commit()?;
        Ok(result)
    }
}

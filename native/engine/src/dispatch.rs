//! A process holds a unique file lock for its entire dispatch lifetime.
//! Crash recovery must never mark another live engine's work as abandoned.
use super::*;
pub struct Owner {
    pub nonce: String,
    path: PathBuf,
    _file: fs::File,
}
impl Drop for Owner {
    fn drop(&mut self) {
        let _ = fs::remove_file(&self.path);
    }
}
impl Owner {
    /// A downgrade must not race an active process that owns unsaved
    /// session events. Do not delete stale markers or interrupt any writer.
    pub fn require_idle(&self) -> Result<()> {
        for item in fs::read_dir(self.path.parent().context("owner directory")?)? {
            let item = item?;
            let path = item.path();
            if path == self.path || path.extension().is_none_or(|s| s != "owner") {
                continue;
            }
            ensure!(item.file_type()?.is_file(), "invalid owner marker");
            match fs::File::options().read(true).write(true).open(&path) {
                Ok(file) => {
                    if let Err(err) = file.try_lock() {
                        match err {
                            std::fs::TryLockError::WouldBlock => bail!("memory engine active"),
                            std::fs::TryLockError::Error(e) => return Err(e.into()),
                        }
                    }
                }
                Err(e) if e.kind() == std::io::ErrorKind::NotFound => continue,
                Err(e) => return Err(e.into()),
            }
        }
        Ok(())
    }

    pub fn claim(db: &mut Connection, root: &Path) -> Result<Self> {
        let dir = root.join(".memory3");
        let nonce: String = db.query_row("SELECT lower(hex(randomblob(16)))", [], |r| r.get(0))?;
        let path = dir.join(format!("{nonce}.owner"));
        let file = fs::File::create_new(&path)?;
        file.try_lock()?;
        let current = Self {
            nonce,
            path,
            _file: file,
        };
        let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let pending = tx
            .prepare("SELECT id,json_extract(data,'$.holder') FROM tasks WHERE state='requested'")?
            .query_map([], |r| {
                Ok((r.get::<_, String>(0)?, r.get::<_, Option<String>>(1)?))
            })?
            .collect::<rusqlite::Result<Vec<_>>>()?;
        for (id, holder) in pending {
            if let Some(name) = holder {
                ensure!(
                    name.len() == 32 && name.bytes().all(|b| b.is_ascii_hexdigit()),
                    "invalid dispatch owner"
                );
                let path = dir.join(format!("{name}.owner"));
                ensure!(!path.is_symlink(), "owner symlink");
                if path.try_exists()? {
                    match fs::File::open(&path)?.try_lock() {
                        Ok(()) => {
                            let _ = fs::remove_file(path);
                        }
                        Err(std::fs::TryLockError::WouldBlock) => continue,
                        Err(std::fs::TryLockError::Error(e)) => return Err(e.into()),
                    }
                }
            }
            tx.execute(
                "UPDATE requests SET state='unknown' WHERE task=? AND state='requested'",
                [&id],
            )?;
            tx.execute("UPDATE tasks SET state='unknown',data=json_set(data,'$.error','INTERRUPTED') WHERE id=?",[id])?;
        }
        tx.commit()?;
        Ok(current)
    }
}
pub fn policy(db: &Connection, key: &str, sid: &str) -> Result<Value> {
    let token = format!("policy:{}", json!([key, sid]));
    if let Some(raw) = db
        .prepare_cached("SELECT v FROM meta WHERE k=?")?
        .query_row([token], |r| r.get::<_, String>(0))
        .optional()?
    {
        return parse(raw);
    }
    let owner: Option<String> = db
        .prepare_cached("SELECT v FROM meta WHERE k='owner'")?
        .query_row([], |r| r.get(0))
        .optional()?;
    if let Some(owner) = owner {
        let name = format!(
            "session-policy/{}.json",
            sha(json!([owner, sid]).to_string())
        );
        if let Some(bytes) = db
            .prepare_cached("SELECT content FROM legacy WHERE path=?")?
            .query_row([name], |r| r.get::<_, Vec<u8>>(0))
            .optional()?
        {
            return Ok(policy::session_from(&bytes));
        }
    }
    Ok(json!({"read":true,"write":true}))
}
pub fn retry(db: &mut Connection, i: &Value) -> Result<Value> {
    let id = s(i, "taskId");
    let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
    ensure!(
        tx.prepare("SELECT 1 FROM tasks WHERE id=?")?.exists([id])?,
        "task not found"
    );
    let (key,sid,state,attempt,at):(String,String,String,i64,i64)=tx.query_row("SELECT t.scope,t.sid,t.state,t.attempt,coalesce(json_extract(s.data,'$.at'),0) FROM tasks t JOIN sources s ON s.id=t.src AND s.scope=t.scope WHERE t.id=? AND NOT EXISTS(SELECT 1 FROM denied WHERE id=t.src)",[id],|r|Ok((r.get(0)?,r.get(1)?,r.get(2)?,r.get(3)?,r.get(4)?)))?;
    let p = policy(&tx, &key, &sid)?;
    ensure!(
        p["write"] == true && p["writeFrom"].as_i64().is_none_or(|a| at > a),
        "会话已禁止提炼"
    );
    ensure!(
        matches!(state.as_str(), "unknown" | "partial" | "retry" | "blocked")
            && i["expectedRevision"] == attempt,
        "任务状态已变更"
    );
    ensure!(
        state != "unknown" || i["confirmUnknown"] == true,
        "请先确认未收到结果的请求"
    );
    ensure!(i["localOnly"] != true, "没有可离线重放的回执");
    tx.execute("UPDATE tasks SET state='pending',due=0 WHERE id=?", [id])?;
    tx.commit()?;
    Ok(json!({"taskId":id,"queued":true}))
}

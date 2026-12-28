use super::*;
pub(crate) mod manifest;
pub(crate) mod snapshot;
pub(crate) mod staging;
use rusqlite::DatabaseName;
use std::io::Read;

// sqlite3_backup_step returns its own error code. The destination's
// sqlite3_errmsg can still say "not an error" until the handle is finished.
// Surface the step code and retain the original error for diagnostics.
pub(crate) fn copy_error(error: rusqlite::Error) -> anyhow::Error {
    use rusqlite::ErrorCode::*;
    let rusqlite::Error::SqliteFailure(code, _) = &error else {
        return error.into();
    };
    let action = match code.code {
        DiskFull | SystemIoFailure | TooBig => "请检查可用空间、单文件大小限制和磁盘状态",
        DatabaseBusy | DatabaseLocked => "数据库正忙，请稍后重试",
        PermissionDenied | CannotOpen | ReadOnly => "请检查目录位置和读写权限",
        DatabaseCorrupt | NotADatabase => "请保留原文件并检查数据库完整性",
        _ => "请保留原文件并核对错误码",
    };
    let message = format!("数据库复制失败，{action}（SQLite {}）", code.extended_code);
    anyhow::Error::new(error).context(message)
}

#[test]
fn sqlite_copy_failure_keeps_the_step_code_despite_a_stale_handle_message() {
    use rusqlite::{Error::SqliteFailure, ffi::*};
    for (code, hint) in [
        (SQLITE_FULL, "可用空间"),
        (SQLITE_IOERR_WRITE, "单文件"),
        (SQLITE_READONLY, "读写权限"),
        (SQLITE_BUSY_RECOVERY, "重试"),
        (SQLITE_LOCKED, "重试"),
        (SQLITE_NOTADB, "完整性"),
        (SQLITE_CORRUPT, "完整性"),
        (SQLITE_ERROR, "错误码"),
    ] {
        let failure = copy_error(SqliteFailure(
            rusqlite::ffi::Error::new(code),
            Some("not an error".into()),
        ));
        let shown = failure.to_string();
        assert!(shown.contains(hint) && shown.contains(&format!("SQLite {code}）")));
        assert!(!shown.contains("not an error"));
        assert!(
            matches!(failure.downcast_ref::<rusqlite::Error>(), Some(SqliteFailure(inner, _)) if inner.extended_code == code)
        );
    }
}

pub fn digest(path: &Path) -> Result<String> {
    checked_digest(path, || Ok(()))
}
fn checked_digest(path: &Path, check: impl Fn() -> Result<()>) -> Result<String> {
    let mut h = Sha256::new();
    let mut f = fs::File::open(path)?;
    let mut buf = [0; 65536];
    loop {
        check()?;
        let count = f.read(&mut buf)?;
        if count == 0 {
            break;
        }
        h.update(&buf[..count])
    }
    Ok(format!("{:x}", h.finalize()))
}
pub fn verify(db: &Connection) -> Result<()> {
    ensure!(
        db.query_row("PRAGMA integrity_check", [], |r| r.get::<_, String>(0))? == "ok"
            && !db.prepare("PRAGMA foreign_key_check")?.exists([])?,
        "backup integrity"
    );
    Ok(())
}
pub fn export(db: &Connection) -> Result<Value> {
    let mut out = json!({"schemaVersion":2,"exportedAt":now(),"global":[],"projects":{}});
    let rows = manage::records(db, "")?;
    for row in rows {
        let key = store::scope(&row)?;
        let target = if key == store::GLOBAL {
            &mut out["global"]
        } else {
            &mut out["projects"][key]
        };
        if target.is_null() {
            *target = json!([])
        }
        target.as_array_mut().unwrap().push(row)
    }
    Ok(out)
}

// Validate the batch before applying any row, including duplicates/skips.
// Neither a newer revision nor an old-style session/message reference can
// undo a local forget.
pub(crate) fn validate(data: &Value) -> Result<()> {
    ensure!(data["schemaVersion"] == 2, "不支持此导入版本");
    let mut scopes = HashMap::new();
    let projects = data["projects"].as_object().context("无效的项目范围")?;
    ensure!(
        projects.keys().all(|k| valid(k) && k != store::GLOBAL),
        "无效的项目范围"
    );
    for (key, group) in projects
        .iter()
        .map(|(k, v)| (k.as_str(), v))
        .chain([(store::GLOBAL, &data["global"])])
    {
        for row in group.as_array().context("无效的导入记录列表")? {
            let id = s(row, "id");
            ensure!(
                store::scope(row).ok() == Some(key) && scopes.insert(id, key).is_none(),
                "记录范围冲突"
            );
            ensure!(
                valid(id)
                    && row["revision"].as_i64().is_some_and(|v| v > 0)
                    && matches!(
                        s(row, "kind"),
                        "fact" | "decision" | "episode" | "preference"
                    )
                    && matches!(
                        s(row, "status"),
                        "candidate" | "active" | "deleted" | "archived" | "superseded"
                    )
                    && row["content"].is_string()
                    && !norm(s(row, "content")).is_empty()
                    && [
                        "createdAt",
                        "updatedAt",
                        "observedAt",
                        "validFrom",
                        "validTo",
                        "lastRecalledAt"
                    ]
                    .iter()
                    .all(|k| row[*k].is_null()
                        || row[*k].as_u64().is_some_and(|n| n <= 9_007_199_254_740_991))
                    && row
                        .get("tags")
                        .is_none_or(|v| v.as_array().is_some_and(|tags| tags.len() <= 8
                            && tags.iter().all(|t| t
                                .as_str()
                                .is_some_and(|s| s.encode_utf16().count() <= 40))))
                    && !capture::sensitive(s(row, "content"))
                    && ["importance", "confidence"].iter().all(|k| row
                        .get(k)
                        .is_none_or(|v| v.as_f64().is_some_and(|n| (0.0..=1.0).contains(&n))))
                    && row.get("sourceRefs").is_none_or(|v| v.is_null()
                        || v.as_array().is_some_and(
                            |refs| refs.len() <= 12 && refs.iter().all(Value::is_object)
                        )),
                "导入记录字段无效"
            );
        }
    }
    Ok(())
}
fn withheld(db: &Connection, key: &str, v: &Value) -> Result<bool> {
    if db
        .prepare_cached("SELECT 1 FROM meta WHERE k=?")?
        .exists([format!("purge:{}", s(v, "id"))])?
    {
        return Ok(true);
    }
    for r in v["sourceRefs"].as_array().into_iter().flatten() {
        let id = s(r, "sourceId");
        let sid = s(r, "sessionId");
        if !id.is_empty()
            && (!valid(id)
                || db
                    .prepare_cached("SELECT 1 FROM denied WHERE id=?")?
                    .exists([id])?)
        {
            return Ok(true);
        }
        let message = s(r, "messageId");
        if !sid.is_empty()&&(!message.is_empty()||r["eventSeq"].is_i64())
 &&db.prepare_cached("SELECT 1 FROM sources JOIN denied USING(id) WHERE scope=?1 AND sid=?2 AND ((?3!='' AND json_extract(data,'$.messageId')=?3) OR (?4 IS NOT NULL AND json_extract(data,'$.eventSeq')=?4))")?.exists(params![key,sid,message,r["eventSeq"].as_i64()])?{return Ok(true)}
    }
    Ok(false)
}

pub fn import(db: &mut Connection, i: &Value) -> Result<Value> {
    let data = &i["payload"];
    validate(data)?;
    let dry = i["dryRun"] == true;
    let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
    let (mut imported, mut skipped, mut protected) = (0, 0, 0);
    let scopes = data["projects"]
        .as_object()
        .context("projects")?
        .iter()
        .map(|(k, v)| (k.as_str(), v))
        .chain([(store::GLOBAL, &data["global"])]);
    for (key, group) in scopes {
        for row in group.as_array().context("records")? {
            let id = s(row, "id");
            ensure!(
                store::scope(row)? == key && valid(id) && !capture::sensitive(s(row, "content")),
                "invalid record"
            );
            let current: Option<(String, String, i64)> = tx
                .query_row(
                    "SELECT scope,status,rev FROM revisions WHERE id=? AND head=1",
                    [id],
                    |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
                )
                .optional()?;
            if let Some((k, _, _)) = &current {
                ensure!(key == k, "scope conflict")
            }
            if tx
                .prepare("SELECT 1 FROM barrier WHERE id=? AND scope=?")?
                .exists([id, key])?
                || current.as_ref().is_some_and(|(_, st, _)| st == "deleted")
                || withheld(&tx, key, row)?
            {
                skipped += 1;
                protected += 1;
                continue;
            }
            if current.is_some_and(|(_, _, rev)| row["revision"].as_i64().unwrap_or(0) <= rev) {
                skipped += 1;
                continue;
            }
            // V2 editable JSON exports carry a derived index key. Recreate
            // it from the imported text just as the original writer did.
            // Raw migration and checksummed snapshot restore keep their own checks.
            let mut fresh = row.clone();
            let content = norm(s(row, "content"));
            fresh["contentHash"] = json!(sha(&content));
            fresh["content"] = json!(content);
            store::append(&tx, &fresh)?;
            imported += 1;
        }
    }
    if dry {
        tx.rollback()?
    } else {
        tx.commit()?
    }
    Ok(json!({"imported":imported,"skipped":skipped,"protectedDeleted":protected,"dryRun":dry}))
}
impl Engine {
    pub fn backup(&self) -> Result<Value> {
        snapshot::Work::pin(self, None, i64::MAX, None)?.run()
    }
    pub fn restore(&self, i: &Value) -> Result<Value> {
        let raw = Path::new(s(i, "path"));
        ensure!(
            raw.is_absolute() && !raw.ancestors().any(Path::is_symlink),
            "untrusted backup"
        );
        let path = config::canonical(raw)?;
        ensure!(
            path.parent() == Some(self.root.join(".memory3/backups").as_path()),
            "untrusted backup"
        );
        let original = path.join("memory.sqlite");
        let manifest = path.join("manifest.json");
        ensure!(
            !original.is_symlink()
                && !manifest.is_symlink()
                && parse(fs::read_to_string(manifest)?)?["sha256"] == digest(&original)?,
            "backup digest"
        );
        let dest = config::empty_destination(s(i, "dest"), &self.root)?;
        let old =
            Connection::open_with_flags(&original, rusqlite::OpenFlags::SQLITE_OPEN_READ_ONLY)?;
        verify(&old)?;
        let owner = |db: &Connection| {
            db.query_row("SELECT v FROM meta WHERE k='owner'", [], |r| {
                r.get::<_, String>(0)
            })
        };
        ensure!(owner(&old)? == owner(&self.db)?, "wrong owner");
        // A rejected backup must leave the user's empty destination reusable.
        let mut stage = staging::Staging::new(dest.join(".restore-staging"))?;
        let out = stage.path().join("memory.sqlite");
        drop(stage.create(&out)?);
        // Current committed state owns newer changes, request ledgers and deletion barriers.
        self.db
            .backup(DatabaseName::Main, &out, None)
            .map_err(copy_error)?;
        let mut copy = Connection::open(&out)?;
        knowledge::freeze_notes(&self.db, &copy)?;
        let tx = copy.transaction_with_behavior(TransactionBehavior::Immediate)?;
        tx.execute("INSERT OR REPLACE INTO meta VALUES('portable','true')", [])?;
        let mut stmt =
            old.prepare("SELECT scope,id,body FROM revisions WHERE head=1 AND status='active'")?;
        let mut rows = stmt.query([])?;
        let mut restored = 0;
        while let Some(r) = rows.next()? {
            let scope: String = r.get(0)?;
            let id: String = r.get(1)?;
            if tx.prepare_cached("SELECT 1 FROM revisions WHERE scope=?1 AND id=?2 UNION ALL SELECT 1 FROM barrier WHERE scope=?1 AND id=?2")?.exists([&scope,&id])?{continue}
            let v = parse(r.get(2)?)?;
            ensure!(
                recall::evidence(&tx, &v)?,
                "old source cannot be authorized"
            );
            store::append(&tx, &v)?;
            restored += 1
        }
        tx.commit()?;
        verify(&copy)?;
        copy.close().map_err(|(_, err)| err)?;
        fs::File::options().write(true).open(&out)?.sync_all()?;
        stage.publish(&dest.join(".memory3"), true)?;
        Ok(json!({"restored":restored,"path":dest}))
    }
}
#[cfg(test)]
mod import_rules {
    use super::*;
    #[test]
    fn invalid_or_revoked_rows_do_not_enter_a_restored_index() -> Result<()> {
        let dir = tempfile::tempdir()?;
        let mut db = store::open(dir.path(), "portable")?;
        let first = store::record(store::GLOBAL, "mem_first", "一条独立的有效记录。");
        for (k, bad) in [
            ("scope", json!("other")),
            ("content", json!(12)),
            ("confidence", json!(1.8)),
            ("importance", json!(-0.3)),
            ("revision", json!(0)),
            ("id", json!("../outside")),
            ("kind", json!("invalid")),
        ] {
            let mut other = store::record(store::GLOBAL, "mem_secondary", "这是第二条记录。");
            other[k] = bad;
            let input = json!({"payload":{"schemaVersion":2,"global":[first,other],"projects":{}}});
            assert!(import(&mut db, &input).is_err(), "{k}");
            assert_eq!(export(&db)?["global"], json!([]));
        }
        let sid = "src_1234567890abcdef12345678";
        let m = json!({"sourceId":sid,"sessionId":"previous","messageId":"ref1","role":"user"});
        db.execute(
            "INSERT INTO sources VALUES(?1,'same','previous',?2)",
            params![sid, m.to_string()],
        )?;
        db.execute("INSERT INTO denied VALUES(?)", [sid])?;
        let mut direct = store::record("same", "mem_direct", "关联的来源已经撤销。");
        direct["sourceRefs"] = json!([m]);
        let mut legacy = direct.clone();
        legacy["id"] = json!("mem_legacy");
        legacy["sourceRefs"][0]
            .as_object_mut()
            .unwrap()
            .remove("sourceId");
        let mut good = legacy.clone();
        good["id"] = json!("mem_safe");
        good["sourceRefs"][0]["sessionId"] = json!("independent");
        for dry in [true, false] {
            let res = import(
                &mut db,
                &json!({"payload":{"schemaVersion":2,"global":[],"projects":{"same":[direct,legacy,good]}},"dryRun":dry}),
            )?;
            assert_eq!(res["protectedDeleted"], 2);
            assert_eq!(res["imported"], 1);
        }
        Ok(())
    }
}

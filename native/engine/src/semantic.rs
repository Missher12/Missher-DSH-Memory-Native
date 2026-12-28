//! E5 runs only on demand. One IO worker owns the embedding subprocess and
//! index connection. Main-thread requests can never queue behind bulk indexing.
use super::*;
use std::{
    io::{BufRead, BufReader, Write},
    process::{Child, Command, Stdio},
    sync::{Arc, Mutex, mpsc::*},
    time::{Duration, Instant},
};
#[path = "../../lexical-index/src/vector.rs"]
mod vector;
#[derive(Default)]
pub struct Service {
    state: Arc<Mutex<Value>>,
    tx: Option<SyncSender<Query>>,
    child: Arc<Mutex<Option<Child>>>,
}
type Answer = std::result::Result<Option<(i64, String)>, &'static str>;
struct Query {
    words: String,
    scope: String,
    until: Instant,
    reply: SyncSender<Answer>,
}
pub(super) enum Lookup {
    Hit(Value),
    Miss,
    Incomplete(&'static str),
}

// Use the remaining wire time, including any cold start and earlier clauses.
// Leave a small part for evidence checks, receipt persistence and IPC.
fn search_until(expires: Option<i64>) -> Option<Instant> {
    let ms = expires.map_or(1750, |end| end.saturating_sub(now()));
    if ms <= 0 {
        return None;
    }
    Instant::now().checked_add(Duration::from_millis((ms - 50.min(ms / 10)) as u64))
}

fn version(db: &Connection) -> Result<i64> {
    Ok(db.query_row("PRAGMA data_version", [], |r| r.get(0))?)
}

// head_off removes the previous vector, including on delete. Each active
// head gets exactly one entry (empty for screened text). Read both counts
// in one snapshot so unrelated report writes never require a full rescan.
fn coverage(db: &Connection) -> Result<(i64, i64)> {
    Ok(db.query_row(
        "SELECT (SELECT count(*) FROM vectors), coalesce(sum(n),0) FROM rollup WHERE status='active'",
        [], |r| Ok((r.get(0)?, r.get(1)?)),
    )?)
}

const BATCH: i64 = 16;

// The ranking set is this project plus global records. Coverage in any
// other project is irrelevant. Both counts refer to the same snapshot.
fn scoped_coverage(db: &Connection, scope: &str) -> Result<(i64, i64)> {
    Ok(db.prepare_cached(
        "SELECT (SELECT count(*) FROM vectors WHERE scope IN (?1,'@global')), coalesce(sum(n),0)
         FROM rollup WHERE scope IN (?1,'@global') AND status='active'"
    )?.query_row([scope], |r| Ok((r.get(0)?, r.get(1)?)))?)
}

// Only wait for the first inference or a small, bounded refresh. Local
// coding requests retain the nonblocking path during model startup.
fn can_wait(db: &Connection, scope: &str, words: &str) -> Result<bool> {
    if history::planning::local_task(words) {
        return Ok(false);
    }
    let (indexed, total) = scoped_coverage(db, scope)?;
    Ok(total > 0 && (0..=BATCH).contains(&(total - indexed)))
}

// A targeted refresh may run ahead of a bulk import. Do not move the
// ordinary indexing cursor past any rows when doing this.
fn scoped_missing(db: &Connection, scope: &str, left: i64) -> Result<Vec<(i64, String)>> {
    ensure!((1..=BATCH).contains(&left), "invalid refresh size");
    Ok(db.prepare_cached(
        "SELECT seq,body FROM revisions WHERE scope IN (?1,'@global') AND head=1 AND status='active'
         AND NOT EXISTS(SELECT 1 FROM vectors v WHERE v.seq=revisions.seq) ORDER BY seq DESC LIMIT ?2"
    )?.query_map(params![scope, left], |r| Ok((r.get(0)?,r.get(1)?)))?
        .collect::<rusqlite::Result<_>>()?)
}

fn answer(
    db: &mut Connection,
    q: Query,
    mut embed: impl FnMut(String) -> Result<Vec<f32>>,
) -> Result<()> {
    if Instant::now() >= q.until {
        return Ok(());
    }
    let v = embed(format!("query: {}", q.words))?;
    if Instant::now() >= q.until {
        return Ok(());
    }
    // A save can race the inference. Never promote an old top hit or a
    // negative result if a local or global competitor is still unindexed.
    let snapshot = db.transaction()?;
    let (indexed, total) = scoped_coverage(&snapshot, &q.scope)?;
    let result = if indexed == total {
        Ok(nearest_until(&snapshot, &q.scope, &v, || {
            Instant::now() >= q.until
        })?)
    } else {
        Err("not-ready")
    };
    snapshot.commit()?;
    if Instant::now() < q.until {
        let _ = q.reply.send(result);
    }
    Ok(())
}

fn missing(db: &Connection, cursor: i64, indexed: i64, total: i64) -> Result<Vec<(i64, String)>> {
    if indexed == total {
        return Ok(Vec::new());
    }
    // New heads normally have the largest seq. Stop as soon as the known
    // gap is filled. A missed or reused rowid elsewhere remains eligible.
    let left = total - indexed;
    if cursor == 0 && indexed > 0 && (1..=BATCH).contains(&left) {
        return Ok(db.prepare_cached("SELECT seq,body FROM revisions WHERE head=1 AND status='active' AND NOT EXISTS(SELECT 1 FROM vectors v WHERE v.seq=revisions.seq) ORDER BY seq DESC LIMIT ?")?
            .query_map([left], |r| Ok((r.get(0)?,r.get(1)?)))?.collect::<rusqlite::Result<_>>()?);
    }
    Ok(db.prepare_cached("SELECT seq,body FROM revisions WHERE seq>? AND head=1 AND status='active' AND NOT EXISTS(SELECT 1 FROM vectors v WHERE v.seq=revisions.seq) ORDER BY seq LIMIT ?")?
        .query_map([cursor,BATCH],|r|Ok((r.get(0)?,r.get(1)?)))?.collect::<rusqlite::Result<_>>()?)
}

impl Drop for Service {
    fn drop(&mut self) {
        self.tx.take();
        if let Some(mut child) = self.child.lock().unwrap().take() {
            let _ = child.kill();
            let _ = child.wait();
        }
    }
}
impl Service {
    pub fn unavailable(&mut self) {
        *self.state.lock().unwrap() =
            json!({"state":"failed","error":"已配置的本地模型或运行库不可用"})
    }
    pub fn status(&self) -> Value {
        let v = self.state.lock().unwrap().clone();
        if v.is_null() {
            json!({"state":"idle"})
        } else {
            v
        }
    }
    pub fn query(
        &self,
        db: &Connection,
        scope: &str,
        words: &str,
        expires: Option<i64>,
    ) -> Result<Lookup> {
        use Lookup::*;
        let Some(tx) = self.tx.as_ref() else {
            return Ok(Miss);
        };
        let Some(until) = search_until(expires) else {
            return Ok(Incomplete("deadline"));
        };
        match self.status()["state"].as_str() {
            Some("ready") => {}
            Some("loading" | "indexing") if can_wait(db, scope, words)? => {}
            _ => return Ok(Incomplete("not-ready")),
        }
        if Instant::now() >= until {
            return Ok(Incomplete("deadline"));
        }
        let (reply, result) = sync_channel(1);
        let work = Query {
            words: words.to_owned(),
            scope: scope.into(),
            until,
            reply,
        };
        match tx.try_send(work) {
            Ok(()) => {}
            Err(TrySendError::Full(_)) => return Ok(Incomplete("busy")),
            Err(TrySendError::Disconnected(_)) => return Ok(Incomplete("unavailable")),
        }
        let answer = result.recv_timeout(until.saturating_duration_since(Instant::now()));
        if Instant::now() >= until {
            return Ok(Incomplete("deadline"));
        }
        let (seq, raw) = match answer {
            Ok(Ok(Some(hit))) => hit,
            Ok(Ok(None)) => return Ok(Miss),
            Ok(Err(reason)) => return Ok(Incomplete(reason)),
            Err(RecvTimeoutError::Timeout) => return Ok(Incomplete("deadline")),
            Err(RecvTimeoutError::Disconnected) => return Ok(Incomplete("unavailable")),
        };
        // Rowids are reusable after purge. Match the exact revision selected
        // by the worker against the caller's own snapshot before disclosure.
        let current = db.prepare_cached(
            "SELECT 1 FROM revisions WHERE seq=? AND head=1 AND status='active' AND scope IN (?,'@global') AND body=?"
        )?.exists(params![seq,scope,raw])?;
        if current {
            let v = parse(raw)?;
            if !capture::private(s(&v, "content"))
                && v["quoted"] != true
                && intent::valid_at(&v, None, false)
                && recall::evidence(db, &v)?
            {
                return Ok(Hit(v));
            }
        }
        Ok(Incomplete("revision-changed"))
    }
    fn start(&mut self, dbpath: PathBuf, dir: &Path, lib: &Path) -> Result<()> {
        *self = Self::default();
        let bin = std::env::current_exe()?
            .with_file_name(format!("memory-semantic{}", std::env::consts::EXE_SUFFIX));
        ensure!(
            !bin.is_symlink()
                && sha(fs::read(&bin)?)
                    == fs::read_to_string(bin.with_file_name("memory-semantic.sha256"))?.trim(),
            "semantic binary mismatch"
        );
        ensure!(
            dir.is_absolute() && dir.is_dir() && lib.is_absolute() && lib.is_file(),
            "本地离线模型或运行库不可用"
        );
        let mut child = Command::new(bin)
            .args([dir, lib])
            .env_clear()
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .spawn()?;
        let mut stdin = child.stdin.take().context("worker input")?;
        let mut stdout = BufReader::new(child.stdout.take().context("worker output")?);
        *self.child.lock().unwrap() = Some(child);
        let (tx, rx) = sync_channel(2);
        self.tx = Some(tx);
        let state = self.state.clone();
        *state.lock().unwrap() = json!({"state":"loading"});
        let child = self.child.clone();
        std::thread::spawn(move || {
            let run = || -> Result<()> {
                let mut embed = |text: String| -> Result<Vec<f32>> {
                    serde_json::to_writer(&mut stdin, &text)?;
                    writeln!(stdin)?;
                    stdin.flush()?;
                    let mut line = String::new();
                    stdout.read_line(&mut line)?;
                    let vector: Vec<f32> = serde_json::from_str(&line)?;
                    ensure!(vector::unit(&vector), "invalid vector");
                    Ok(vector)
                };
                embed("query: 本地检索".to_string())?;
                let mut db = Connection::open_with_flags(
                    dbpath,
                    rusqlite::OpenFlags::SQLITE_OPEN_READ_WRITE,
                )?;
                db.busy_timeout(Duration::from_secs(3))?;
                db.execute_batch(
                    "PRAGMA foreign_keys=ON;PRAGMA synchronous=FULL;PRAGMA cache_size=-2048;",
                )?;
                // Keep moving forward even when receipts are being written.
                // A purged rowid can be reused below the cursor: check for
                // holes at the end of the pass, not after every external write.
                let mut cursor = 0_i64;
                let mut first_ready = true;
                let mut pending: Option<Query> = None;
                let mut observed = version(&db)?;
                let (mut indexed, mut total) = coverage(&db)?;
                loop {
                    let current = version(&db)?;
                    if current != observed {
                        (indexed, total) = coverage(&db)?;
                        observed = current;
                    }
                    let complete = indexed == total;
                    if complete {
                        cursor = 0;
                        if first_ready {
                            db.execute_batch("PRAGMA shrink_memory;")?;
                            store::release_staging_memory();
                            first_ready = false;
                        }
                    }
                    *state.lock().unwrap() = json!({"state":if complete{"ready"}else{"indexing"},"total":total,"indexed":indexed});
                    // Admit one question at each batch boundary. A busy project
                    // cannot block other scopes and a stream of questions
                    // cannot indefinitely postpone a background batch.
                    if pending.is_none() {
                        let wait = if complete {
                            Duration::from_secs(2)
                        } else {
                            Duration::ZERO
                        };
                        pending = match rx.recv_timeout(wait) {
                            Ok(q) => Some(q),
                            Err(RecvTimeoutError::Disconnected) => return Ok(()),
                            Err(RecvTimeoutError::Timeout) => None,
                        };
                    }
                    if pending.as_ref().is_some_and(|q| Instant::now() >= q.until) {
                        pending.take();
                    }
                    if pending.is_some() && version(&db)? != observed {
                        continue;
                    }
                    let mut priority = Vec::new();
                    if let Some(q) = pending.take() {
                        let gap = if complete {
                            0
                        } else {
                            let (covered, n) = scoped_coverage(&db, &q.scope)?;
                            n - covered
                        };
                        if gap == 0 {
                            answer(&mut db, q, &mut embed)?;
                        } else if (1..=BATCH).contains(&gap) {
                            priority = if total - indexed == gap {
                                missing(&db, 0, indexed, total)?
                            } else {
                                scoped_missing(&db, &q.scope, gap)?
                            };
                            pending = Some(q);
                            if priority.is_empty() {
                                if version(&db)? != observed {
                                    continue;
                                }
                                bail!("inconsistent scoped vector coverage");
                            }
                        } else {
                            let _ = q.reply.send(Err("not-ready"));
                        }
                    }
                    if complete {
                        continue;
                    }
                    let targeted = !priority.is_empty();
                    let batch = if targeted {
                        priority
                    } else {
                        missing(&db, cursor, indexed, total)?
                    };
                    if batch.is_empty() {
                        if version(&db)? != observed {
                            continue;
                        }
                        ensure!(cursor > 0, "inconsistent vector coverage");
                        cursor = 0;
                        continue;
                    }
                    let mut ready = vec![];
                    for (seq, body) in batch {
                        if child.lock().unwrap().is_none() {
                            return Ok(());
                        }
                        let row: Value = serde_json::from_str(&body)?;
                        let bytes = if capture::private(s(&row, "content"))
                            || !recall::evidence(&db, &row)?
                        {
                            vec![]
                        } else {
                            embed(format!("passage: {}", s(&row, "content")))?
                                .into_iter()
                                .flat_map(f32::to_le_bytes)
                                .collect::<Vec<_>>()
                        };
                        ready.push((seq, bytes, body))
                    }
                    let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
                    for (seq, bytes, body) in ready {
                        if !targeted {
                            cursor = seq;
                        }
                        indexed+=tx.execute("INSERT OR IGNORE INTO vectors SELECT seq,scope,? FROM revisions WHERE seq=? AND head=1 AND status='active' AND body=?",params![bytes,seq,body])? as i64;
                    }
                    tx.commit()?;
                }
            };

            if run().is_err() {
                *state.lock().unwrap() = json!({"state":"failed","error":"本地模型校验、推理或索引失败，仍可使用关键词检索"})
            }
            if let Some(mut c) = child.lock().unwrap().take() {
                let _ = c.kill();
                let _ = c.wait();
            }
        });
        Ok(())
    }
}
fn nearest_until(
    db: &Connection,
    key: &str,
    q: &[f32],
    mut expired: impl FnMut() -> bool,
) -> Result<Option<(i64, String)>> {
    if expired() || !vector::unit(q) {
        return Ok(None);
    }
    let query = q.iter().copied().map(f64::from).collect::<Vec<_>>();
    let mut stmt =
        db.prepare_cached("SELECT seq,vector FROM vectors WHERE scope IN (?,'@global')")?;
    let mut rows = stmt.query([key])?;
    let mut best = Vec::new();
    let mut doc = [0.0f32; vector::D];
    let mut scanned = 0usize;
    while let Some(r) = rows.next()? {
        scanned += 1;
        if scanned.is_multiple_of(128) && expired() {
            return Ok(None);
        }
        let bytes = r.get_ref(1)?.as_blob()?;
        if bytes.len() != doc.len() * 4 {
            continue;
        }
        for (x, b) in doc.iter_mut().zip(bytes.as_chunks::<4>().0) {
            *x = f32::from_le_bytes(*b)
        }
        let score = vector::score(&doc, &query);
        if score >= 0.9 - 0.035 && vector::unit(&doc) {
            best.push((r.get::<_, i64>(0)?, score))
        }
    }
    if expired() {
        return Ok(None);
    }
    best.sort_unstable_by(|a, b| b.1.total_cmp(&a.1).then(a.0.cmp(&b.0)));
    // An invalidated top hit must not block a lower-ranked current row.
    // Check only contenders inside the uncertainty interval, then recheck
    // the winning revision in the caller after crossing the thread boundary.
    let mut current=db.prepare_cached("SELECT body FROM revisions WHERE seq=? AND head=1 AND status='active' AND scope IN (?,'@global')")?;
    let mut first = None;
    for (seq, score) in best {
        if expired() {
            return Ok(None);
        }
        if let Some((_, top)) = &first {
            if *top - score >= 0.035 {
                return Ok(first.map(|(winner, _)| winner));
            }
        } else if score < 0.90 {
            return Ok(None);
        }
        let Some(raw) = current
            .query_row(params![seq, key], |r| r.get::<_, String>(0))
            .optional()?
        else {
            continue;
        };
        let row: Value = serde_json::from_str(&raw)?;
        if row["quoted"] == true
            || !intent::valid_at(&row, None, false)
            || capture::private(s(&row, "content"))
            || !recall::evidence(db, &row)?
        {
            continue;
        }
        if first.is_some() {
            return Ok(None);
        }
        first = Some(((seq, raw), score))
    }
    Ok(first.map(|(winner, _)| winner))
}
/// The host owns the file transfer. Only the worker can report readiness.
/// Apply to the response, never to the durable settings or service state.
pub(crate) fn show_transfer(status: &mut Value, phase: &str) {
    if status["state"] == "disabled"
        || !matches!(phase, "preparing" | "importing" | "downloading" | "failed")
    {
        return;
    }
    status["state"] = json!(phase);
    status["progress"] = Value::Null;
    status["error"] = json!((phase == "failed").then_some("model-preparation-failed"));
}

impl Engine {
    pub fn model(&mut self, i: &Value) -> Result<Value> {
        let mut result = self.model_action(i)?;
        result["model"] = json!("multilingual-e5-small-761b726-v1");
        let total = result["total"].as_i64().unwrap_or_default();
        let indexed = result["indexed"].as_i64().unwrap_or_default();
        result["indexed"] = json!(indexed);
        result["total"] = json!(total);
        result["queued"] = json!((total - indexed).max(0));
        result["preparedChunks"] = json!(indexed);
        result["progress"] = if total > 0 {
            json!(indexed as f64 / total as f64)
        } else {
            Value::Null
        };
        if result.get("error").is_none() {
            result["error"] = Value::Null
        }
        Ok(result)
    }
    fn model_action(&mut self, i: &Value) -> Result<Value> {
        if self.config["semantic"]["enabled"] == false {
            return Ok(json!({"state":"disabled"}));
        }
        match s(i, "action") {
            "status" | "" => {}
            "cancel" => {
                self.semantic = Service::default();
                self.db
                    .execute("INSERT OR REPLACE INTO meta VALUES('e5_paused','1')", [])?;
            }
            "prepare" | "import" | "retry" => {
                let folder = if i["action"] == "import" {
                    s(i, "sourceDir").to_owned()
                } else {
                    self.db
                        .query_row("SELECT v FROM meta WHERE k='e5'", [], |r| {
                            r.get::<_, String>(0)
                        })
                        .optional()?
                        .unwrap_or_else(|| s(&self.config["semantic"], "modelDir").into())
                };
                self.semantic.start(
                    self.root.join(".memory3/memory.sqlite"),
                    Path::new(&folder),
                    Path::new(s(&self.config["semantic"], "runtime")),
                )?;
                self.db.execute(
                    "INSERT OR REPLACE INTO meta VALUES('e5',?),('e5_paused','0')",
                    [folder],
                )?;
            }
            _ => bail!("semantic operation"),
        }
        Ok(self.semantic.status())
    }
}
#[cfg(test)]
mod ranking_tests {
    use super::*;
    #[test]
    fn host_progress_cannot_enable_a_disabled_model_or_claim_readiness() {
        for initial in ["disabled", "idle", "ready", "loading", "failed"] {
            for phase in [
                "",
                "ready",
                "indexing",
                "disabled",
                "arbitrary",
                "importing",
                "preparing",
                "downloading",
                "failed",
            ] {
                let before = json!({"state":initial,"indexed":11,"total":20,"progress":0.55});
                let mut view = before.clone();
                show_transfer(&mut view, phase);
                if initial == "disabled"
                    || !matches!(phase, "preparing" | "importing" | "downloading" | "failed")
                {
                    assert_eq!(view, before);
                } else {
                    assert_eq!(view["state"], phase);
                    assert_eq!(view["indexed"], 11);
                    assert_eq!(view["total"], 20);
                    assert!(view["progress"].is_null());
                    assert_eq!(view["error"].is_string(), phase == "failed");
                }
            }
        }
    }
    fn nearest(db: &Connection, key: &str, q: &[f32]) -> Result<Option<i64>> {
        Ok(nearest_until(db, key, q, || false)?.map(|(seq, _)| seq))
    }
    fn vector_at(cos: f32) -> Vec<u8> {
        let mut v = [0.0f32; vector::D];
        v[0] = cos;
        v[1] = (1. - cos * cos).sqrt();
        v.into_iter().flat_map(f32::to_le_bytes).collect()
    }
    #[test]
    fn cold_model_waits_only_for_local_evidence_with_at_most_one_batch_left() -> Result<()> {
        let db = Connection::open_in_memory()?;
        db.execute_batch("CREATE TABLE revisions(seq INTEGER PRIMARY KEY,scope TEXT,body TEXT,head INT,status TEXT);
            CREATE TABLE rollup(scope TEXT,status TEXT,n INT);
            CREATE TABLE vectors(seq INTEGER PRIMARY KEY,scope TEXT DEFAULT 'a');
            INSERT INTO rollup VALUES('a','active',18),('b','active',0),('@global','inactive',2)")?;
        let row = json!({"content":"Carry an umbrella.","scope":"project","projectKey":"a","status":"active"});
        let raw = row.to_string();
        db.execute("INSERT INTO revisions VALUES(1,'a',?,1,'active')", [&raw])?;
        let (tx, rx) = sync_channel(1);
        let mut service = Service::default();
        service.tx = Some(tx);
        *service.state.lock().unwrap() = json!({"state":"loading"});
        for indexed in 0..=18 {
            if indexed > 0 {
                db.execute("INSERT INTO vectors(seq) VALUES(?)", [indexed])?;
            }
            assert_eq!(
                can_wait(&db, "a", "下雨天出门要带什么？")?,
                18 - indexed <= BATCH
            );
            assert!(!can_wait(&db, "b", "下雨天出门要带什么？")?);
            assert!(!can_wait(&db, "a", "修复缓存插件并写单测")?);
            if 18 - indexed > BATCH {
                assert!(matches!(
                    service.query(&db, "a", "rain", Some(now() + 80))?,
                    Lookup::Incomplete("not-ready")
                ));
                assert!(matches!(rx.try_recv(), Err(TryRecvError::Empty)));
            }
        }
        for state in ["failed", "idle", "disabled"] {
            *service.state.lock().unwrap() = json!({"state":state});
            assert!(matches!(
                service.query(&db, "a", "rain", Some(now() + 80))?,
                Lookup::Incomplete("not-ready")
            ));
            assert!(matches!(rx.try_recv(), Err(TryRecvError::Empty)));
        }
        let worker = std::thread::spawn(move || {
            for _ in 0..2 {
                let q = rx.recv_timeout(Duration::from_secs(5)).unwrap();
                assert_eq!(q.words, "rain");
                assert_eq!(q.scope, "a");
                std::thread::sleep(Duration::from_millis(60));
                q.reply.send(Ok(Some((1, raw.clone())))).unwrap();
            }
        });
        for state in ["loading", "indexing"] {
            *service.state.lock().unwrap() = json!({"state":state});
            assert!(matches!(
                service.query(&db, "a", "rain", Some(now()))?,
                Lookup::Incomplete("deadline")
            ));
            assert!(
                matches!(service.query(&db,"a","rain",Some(now()+3000))?,Lookup::Hit(r) if r==row)
            );
            db.execute("DELETE FROM vectors WHERE seq=18", [])?;
        }
        worker.join().unwrap();
        db.execute("UPDATE rollup SET scope='@global' WHERE scope='a'", [])?;
        db.execute("UPDATE vectors SET scope='@global' WHERE scope='a'", [])?;
        assert!(can_wait(&db, "b", "rain")?);
        Ok(())
    }

    #[test]
    fn a_bulk_import_only_delays_scopes_with_missing_competitors() -> Result<()> {
        let db = Connection::open_in_memory()?;
        db.execute_batch("CREATE TABLE revisions(seq INTEGER PRIMARY KEY,scope TEXT,body TEXT,head INT,status TEXT);
            CREATE TABLE rollup(scope TEXT,status TEXT,n INT);
            CREATE TABLE vectors(seq INTEGER PRIMARY KEY,scope TEXT);
            INSERT INTO rollup VALUES('a','active',21),('b','active',368),('@global','active',21),('a','revoked',2);
            INSERT INTO revisions VALUES(51,'a','removed',1,'revoked'),(52,'a','old',0,'active'),(53,'b','other',1,'active')")?;
        for seq in 1..=42 {
            let key = if seq % 2 == 0 { "a" } else { "@global" };
            db.execute(
                "INSERT INTO revisions VALUES(?,?,'ok',1,'active')",
                params![seq, key],
            )?;
            db.execute("INSERT INTO vectors VALUES(?,?)", params![seq, key])?;
        }
        for gap in 0..=42_i64 {
            let (indexed, all) = coverage(&db)?;
            assert_eq!(all - indexed, 368 + gap);
            assert_eq!(scoped_coverage(&db, "a")?, (42 - gap, 42));
            assert_eq!(scoped_coverage(&db, "@global")?, (21 - (gap + 1) / 2, 21));
            assert_eq!(can_wait(&db, "a", "rain")?, gap <= BATCH);
            assert_eq!(can_wait(&db, "c", "rain")?, (gap + 1) / 2 <= BATCH);
            assert!(!can_wait(&db, "b", "rain")?);
            if (1..=BATCH).contains(&gap) {
                let rows = scoped_missing(&db, "a", gap)?;
                assert_eq!(
                    rows,
                    (1..=gap)
                        .rev()
                        .map(|i| (i, "ok".to_string()))
                        .collect::<Vec<_>>()
                );
            } else {
                assert!(scoped_missing(&db, "a", gap).is_err());
            }
            db.execute("DELETE FROM vectors WHERE seq=?", [gap + 1])?;
        }
        Ok(())
    }

    #[test]
    fn only_a_complete_snapshot_can_return_a_match_or_a_miss() -> Result<()> {
        let mut db = Connection::open_in_memory()?;
        db.execute_batch("CREATE TABLE revisions(seq INTEGER PRIMARY KEY,scope TEXT,body TEXT,head INT,status TEXT);
            CREATE TABLE rollup(scope TEXT,status TEXT,n INT);
            CREATE TABLE vectors(seq INTEGER PRIMARY KEY,scope TEXT,vector BLOB);
            INSERT INTO rollup VALUES('a','active',1),('b','active',1000),('@global','active',0)")?;
        let raw = json!({"content":"Carry an umbrella.","scope":"project","projectKey":"a","status":"active"}).to_string();
        db.execute("INSERT INTO revisions VALUES(1,'a',?,1,'active')", [&raw])?;
        db.execute("INSERT INTO vectors VALUES(1,'a',?)", [vector_at(1.)])?;
        for key in ["@global", "a", "b"] {
            for identical in [true, false] {
                db.execute("UPDATE rollup SET n=n+1 WHERE scope=?", [key])?;
                let (reply, rx) = sync_channel(1);
                let q = Query {
                    words: "rain".into(),
                    scope: "a".into(),
                    until: Instant::now() + Duration::from_secs(3),
                    reply,
                };
                answer(&mut db, q, |input| {
                    assert_eq!(input, "query: rain");
                    let mut q = vec![0.0; vector::D];
                    q[usize::from(!identical)] = 1.0;
                    Ok(q)
                })?;
                let got = rx.try_recv()?;
                assert_eq!(
                    got,
                    if key == "b" {
                        Ok(identical.then(|| (1, raw.clone())))
                    } else {
                        Err("not-ready")
                    }
                );
                db.execute("UPDATE rollup SET n=n-1 WHERE scope=?", [key])?;
            }
        }
        let (reply, rx) = sync_channel(1);
        let q = Query {
            words: "rain".into(),
            scope: "a".into(),
            until: Instant::now(),
            reply,
        };
        answer(&mut db, q, |_| panic!("expired work entered the model"))?;
        assert!(matches!(rx.try_recv(), Err(TryRecvError::Disconnected)));
        Ok(())
    }

    #[test]
    fn refresh_finds_older_holes_as_well_as_new_heads() -> Result<()> {
        let db = Connection::open_in_memory()?;
        db.execute_batch(
            "CREATE TABLE revisions(seq INTEGER PRIMARY KEY,body TEXT,head INT,status TEXT);
            CREATE TABLE vectors(seq INTEGER PRIMARY KEY);
            INSERT INTO revisions VALUES(100,'old',0,'active'),(101,'revoked',1,'removed')",
        )?;
        for i in 1..=47 {
            db.execute("INSERT INTO revisions VALUES(?,'active',1,'active')", [i])?;
        }
        for gaps in 0..=47 {
            db.execute("DELETE FROM vectors", [])?;
            let mut pending = std::collections::BTreeSet::new();
            for i in 0..47 {
                let key = (i * 17 + 5) % 47 + 1;
                if i < gaps {
                    pending.insert(key);
                } else {
                    db.execute("INSERT INTO vectors VALUES(?)", [key])?;
                }
            }
            let mut cursor = 0;
            let mut indexed = 47 - gaps;
            for _ in 0..4 {
                let rows = missing(&db, cursor, indexed, 47)?;
                assert_eq!(rows.len(), pending.len().min(BATCH as usize));
                if rows.is_empty() {
                    break;
                }
                for (seq, body) in rows {
                    assert_eq!(body, "active");
                    assert!(pending.remove(&seq));
                    db.execute("INSERT INTO vectors VALUES(?)", [seq])?;
                    cursor = seq;
                    indexed += 1;
                }
            }
            assert!(pending.is_empty());
            assert!(missing(&db, 0, indexed, 47)?.is_empty());
        }
        Ok(())
    }

    #[test]
    fn ipc_deadline_allows_slow_matches_but_cannot_enqueue_expired_work() -> Result<()> {
        let db = Connection::open_in_memory()?;
        db.execute_batch("CREATE TABLE revisions(seq INTEGER PRIMARY KEY,scope TEXT,body TEXT,head INT,status TEXT)")?;
        let row = json!({"content":"Carry an umbrella.","scope":"project","projectKey":"a","status":"active"});
        db.execute(
            "INSERT INTO revisions VALUES(1,'a',?,1,'active')",
            [row.to_string()],
        )?;
        let (tx, rx) = sync_channel(1);
        let mut service = Service::default();
        service.tx = Some(tx);
        *service.state.lock().unwrap() = json!({"state":"ready"});
        for end in [i64::MIN, 0, now()] {
            assert!(matches!(
                service.query(&db, "a", "rain", Some(end))?,
                Lookup::Incomplete("deadline")
            ));
            assert!(matches!(rx.try_recv(), Err(TryRecvError::Empty)));
        }
        let raw = row.to_string();
        let worker = std::thread::spawn(move || {
            for round in 0..2 {
                let q = rx.recv_timeout(Duration::from_secs(5)).unwrap();
                if round == 0 {
                    std::thread::sleep(Duration::from_millis(160));
                }
                q.reply.send(Ok(Some((1, raw.clone())))).unwrap();
            }
        });
        assert!(
            matches!(service.query(&db,"a","rain",Some(now()+3000))?,Lookup::Hit(value) if value==row)
        );
        db.execute(
            "UPDATE revisions SET body=? WHERE seq=1",
            [json!({"content":"Unrelated replacement."}).to_string()],
        )?;
        assert!(matches!(
            service.query(&db, "a", "rain", Some(now() + 3000))?,
            Lookup::Incomplete("revision-changed")
        ));
        worker.join().unwrap();
        Ok(())
    }

    #[test]
    fn a_partial_vector_scan_never_promotes_an_early_candidate() -> Result<()> {
        let db = Connection::open_in_memory()?;
        db.execute_batch("CREATE TABLE revisions(seq INTEGER PRIMARY KEY,scope TEXT,body TEXT,head INT,status TEXT);CREATE TABLE vectors(seq INTEGER PRIMARY KEY,scope TEXT,vector BLOB)")?;
        let value=json!({"content":"Carry an umbrella.","scope":"project","projectKey":"a","status":"active"}).to_string();
        let mut q = [0f32; vector::D];
        q[0] = 1.;
        for i in 1..=260 {
            db.execute(
                "INSERT INTO revisions VALUES(?,'a',?,1,'active')",
                params![i, value],
            )?;
            db.execute(
                "INSERT INTO vectors VALUES(?,'a',?)",
                params![i, vector_at(if i == 1 { 0.96 } else { 0.88 })],
            )?;
        }
        let mut checks = 0;
        assert_eq!(
            nearest_until(&db, "a", &q, || {
                checks += 1;
                false
            })?
            .unwrap()
            .0,
            1
        );
        assert!(checks >= 6);
        for cancel_at in 1..=checks {
            let mut n = 0;
            assert_eq!(
                nearest_until(&db, "a", &q, || {
                    n += 1;
                    n >= cancel_at
                })?,
                None
            );
        }
        db.execute(
            "UPDATE vectors SET vector=? WHERE seq=260",
            [vector_at(0.99)],
        )?;
        assert_eq!(nearest(&db, "a", &q)?, None);
        Ok(())
    }

    #[test]
    fn unavailable_neighbors_never_consume_the_margin_or_the_top_slot() -> Result<()> {
        let db = Connection::open_in_memory()?;
        db.execute_batch("CREATE TABLE revisions(seq INTEGER PRIMARY KEY,scope TEXT,body TEXT,head INT,status TEXT);CREATE TABLE vectors(seq INTEGER PRIMARY KEY,scope TEXT,vector BLOB)")?;
        let query = {
            let mut v = [0f32; vector::D];
            v[0] = 1.;
            v
        };
        let current = json!({"content":"The toolchain uses a local mirror.","scope":"project","projectKey":"a","status":"active","validTo":now()+1_000_000});
        let insert = |seq: i64, scope: &str, v: &Value, cos: f32| -> Result<()> {
            db.execute(
                "INSERT OR REPLACE INTO revisions VALUES(?,?,?,1,'active')",
                params![seq, scope, v.to_string()],
            )?;
            db.execute(
                "INSERT OR REPLACE INTO vectors VALUES(?,?,?)",
                params![seq, scope, vector_at(cos)],
            )?;
            Ok(())
        };
        insert(1, "a", &current, 0.94)?;
        insert(2, "b", &current, 1.)?;
        for (k, value) in [
            ("quoted", json!(true)),
            ("validTo", json!(1)),
            ("validFrom", json!(now() + 90000)),
            ("evidenceRole", json!("assistant")),
            ("content", json!("api_key=confidential-value")),
        ] {
            let mut blocked = current.clone();
            blocked[k] = value;
            for score in [0.92, 0.94, 0.97, 1.] {
                insert(3, "a", &blocked, score)?;
                assert_eq!(nearest(&db, "a", &query)?, Some(1), "{k} {score}");
            }
        }
        insert(3, "a", &current, 0.93)?;
        assert_eq!(nearest(&db, "a", &query)?, None);
        db.execute("UPDATE revisions SET head=0 WHERE seq=3", [])?;
        assert_eq!(nearest(&db, "a", &query)?, Some(1));
        db.execute(
            "UPDATE vectors SET vector=? WHERE seq=1",
            [vec![255u8; vector::D * 4]],
        )?;
        assert_eq!(nearest(&db, "a", &query)?, None);
        Ok(())
    }
}

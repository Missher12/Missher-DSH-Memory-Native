//! The desktop opens stats and then activity, often during first import.
//! Run the same read-only SQL on the selected scope's verified heads.
//! Never hold up the IPC reader for the background FTS build or write any
//! part of this view into the live store or the recall preview.
use super::*;

#[derive(Deserialize)]
struct Columns<'a> {
    #[serde(borrow)]
    id: Cow<'a, str>,
    #[serde(borrow)]
    status: Cow<'a, str>,
    #[serde(borrow)]
    kind: Cow<'a, str>,
    #[serde(borrow)]
    topic: Option<Cow<'a, str>>,
    #[serde(rename = "updatedAt")]
    updated: Option<i64>,
}

impl Directory {
    pub(super) fn browse(&mut self, e: &mut Engine, request: &Value) -> Result<Value> {
        if let Some(full) = &self.full {
            ensure!(migration::scan(&e.root)? == *full, "profile changed");
            let value = e.handle("panel", request)?;
            ensure!(migration::scan(&e.root)? == *full, "profile changed");
            return Ok(value);
        }

        if request["method"] == "list"
            && identity(&request["session"]).is_err()
            && self.summary.is_none()
        {
            self.overview(e, &json!({"method":"stats","input":{}}))?;
        }
        let (key, current) = self.target(request)?;
        self.project(&e.root, request, &key, current)
    }

    fn target(&self, request: &Value) -> Result<(String, Option<String>)> {
        let method = s(request, "method");
        let input = &request["input"];
        let mut current = identity(&request["session"]).ok();
        let mut key = panel::requested_scope(method, input, current.as_deref())?.to_owned();
        if method == "list" {
            current = current.or_else(|| {
                self.summary
                    .as_ref()
                    .and_then(|v| v["currentProjectKey"].as_str())
                    .map(str::to_owned)
            });
            if key.is_empty() {
                key = current.clone().unwrap_or_default();
            }
        }
        Ok((key, current))
    }

    fn project(
        &mut self,
        root: &Path,
        request: &Value,
        key: &str,
        current: Option<String>,
    ) -> Result<Value> {
        let input = &request["input"];
        let list = request["method"] == "list";
        self.check_access(root)?;
        let file = if key == store::GLOBAL {
            root.join("global")
        } else {
            root.join("projects").join(key)
        }
        .join("memories.jsonl");
        ensure!(!file.ancestors().any(Path::is_symlink), "legacy link");
        let mut db = Connection::open_in_memory()?;
        db.execute_batch("PRAGMA temp_store=MEMORY;CREATE TABLE revisions(
            scope TEXT,head INTEGER DEFAULT 1,id TEXT,status TEXT,kind TEXT,topic TEXT,updated INTEGER,body TEXT)")?;
        let exists = !key.is_empty() && file.try_exists()?;
        // Filtered text searches need the original JSON. Ordinary pages
        // can select only the matching row numbers and read up to 200 spans.
        let search = list && !s(input, "query").is_empty();
        let mut observed = None;
        if exists {
            let (raw, page) = self.page(&file, key, false)?;
            let tx = db.transaction()?;
            {
                let mut insert=tx.prepare("INSERT INTO revisions(scope,id,status,kind,topic,updated,body) VALUES(?,?,?,?,?,?,?)")?;
                for span in &page.rows {
                    let line = &raw[span.clone()];
                    let row: Columns = serde_json::from_str(line)?;
                    // Activity only needs the kind, status and timestamp.
                    insert.execute(params![
                        key,
                        list.then_some(&*row.id),
                        &*row.status,
                        &*row.kind,
                        row.topic.as_deref().filter(|_| list),
                        row.updated.unwrap_or_default(),
                        search.then_some(line)
                    ])?;
                }
            }
            tx.commit()?;
            observed = Some(raw);
        }
        let result = if list {
            let preview = observed
                .as_deref()
                .map(|raw| (raw.as_str(), self.scopes[key].rows.as_slice()));
            let mut page = panel::list_rows(&db, input, key, preview)?;
            for record in page["items"].as_array().context("items")? {
                ensure!(store::scope(record)? == key, "scope mismatch");
                store::checked_hash(record)?;
            }
            page["currentProjectKey"] = json!(current);
            page
        } else {
            manage::activity(&db, key, input)?
        };
        if !key.is_empty() {
            ensure!(
                !file.ancestors().any(Path::is_symlink) && file.try_exists()? == exists,
                "legacy changed"
            );
            if exists {
                Fingerprint::Exact(observed.context("missing page")?).verify(&file)?;
            } else {
                ensure!(!self.scopes.contains_key(key), "legacy disappeared");
            }
        }
        self.check_access(root)?;
        Ok(result)
    }
}

pub(super) fn model_status(request: &Value) -> bool {
    request["method"] == "semanticModel" && matches!(s(&request["input"], "action"), "" | "status")
}

pub(super) fn interactive(request: &Value) -> bool {
    request["method"] == "activity"
        || (request["method"] == "list" && request["input"]["withUsage"] == true)
}

// Only one independent reader, and at most two waiting panels. No other
// engine, second importer, shared SQLite handle or unbounded thread per RPC.
type Read = Box<dyn FnOnce() -> Result<()> + Send>;
pub(super) struct Reader {
    client: Arc<()>,
    tx: std::sync::mpsc::SyncSender<Read>,
    worker: JoinHandle<Result<()>>,
}
impl Reader {
    fn start() -> Result<Self> {
        let (tx, rx) = std::sync::mpsc::sync_channel::<Read>(2);
        let worker = std::thread::Builder::new()
            .name("library".into())
            .spawn(move || {
                for run in rx {
                    run()?;
                }
                Ok(())
            })?;
        Ok(Self {
            client: Arc::new(()),
            tx,
            worker,
        })
    }
}
impl Runtime {
    // Cold browsing and durable snapshots use the same bounded reader.
    // The importer and all preview reads finish before a snapshot can start.
    pub fn defer_storage(
        &mut self,
        op: &str,
        request: &Value,
        deadline: i64,
        reply: impl FnOnce(Result<Value>) -> Result<()> + Send + 'static,
    ) -> Result<bool> {
        if op == "panel" && request["method"] != "backup" {
            return self.defer_panel(request, deadline, reply);
        }
        if op != "panel" && !(op == "maintenance" && request["phase"] == "heavy") {
            return Ok(false);
        }
        ensure!(deadline >= now(), "deadline");
        if self.worker.is_some() {
            self.join_import()?;
            ensure!(deadline >= now(), "deadline");
        }
        let engine = self.ready.as_mut().context("import unavailable")?;
        engine.refresh()?;
        let plan = if op == "panel" {
            let current = identity(&request["session"]).ok();
            panel::requested_scope("backup", &request["input"], current.as_deref())?;
            self.idle = None;
            None
        } else {
            match engine.maintenance_plan(request)? {
                maintenance::Decision::Ready(value) => {
                    reply(Ok(value))?;
                    return Ok(true);
                }
                maintenance::Decision::Backup(plan) => Some(plan),
            }
        };
        if self.reader.is_none() {
            self.reader = Some(Reader::start()?);
        }
        let reader = self.reader.as_ref().context("library reader stopped")?;
        let client = if plan.is_some() {
            Arc::downgrade(self.idle.insert(Arc::new(())))
        } else {
            Arc::downgrade(&reader.client)
        };
        let job = recovery::snapshot::Work::pin(engine, plan, deadline, Some(client))?;
        reader
            .tx
            .try_send(Box::new(move || reply(job.run())))
            .map_err(|_| anyhow::anyhow!("snapshot queue busy"))?;
        Ok(true)
    }

    // Only a previously validated page can be shared. The importer must
    // drain these reads before a writer or the durable engine can take over.
    pub fn defer_panel(
        &mut self,
        request: &Value,
        deadline: i64,
        reply: impl FnOnce(Result<Value>) -> Result<()> + Send + 'static,
    ) -> Result<bool> {
        if !interactive(request)
            || self.directory.full.is_some()
            || self.worker.as_ref().is_none_or(JoinHandle::is_finished)
            || self.directory.completed.len() >= 512
            || (request["method"] == "list"
                && self.directory.summary.is_none()
                && identity(&request["session"]).is_err())
        {
            return Ok(false);
        }
        let (key, current) = self.directory.target(request)?;
        let Some(page) = self.directory.scopes.get(&key) else {
            return Ok(false);
        };
        // No new rows may be admitted. page() uses only the shared, verified
        // offsets and will reject a change, even for an equal-length edit.
        let mut view = Directory {
            scopes: HashMap::from([(key.clone(), Arc::clone(page))]),
            access: self.directory.access.clone(),
            ..Default::default()
        };
        let root = self.front.as_ref().context("no view")?.root.clone();
        let request = request.clone();
        if self.reader.is_none() {
            self.reader = Some(Reader::start()?);
        }
        self.reader
            .as_ref()
            .unwrap()
            .tx
            .send(Box::new(move || {
                let result = if now() > deadline {
                    Err(anyhow::anyhow!("deadline"))
                } else {
                    view.project(&root, &request, &key, current)
                };
                reply(result)
            }))
            .map_err(|_| anyhow::anyhow!("library reader stopped"))?;
        Ok(true)
    }
    pub(super) fn drain_reader(&mut self) -> Result<()> {
        if let Some(reader) = self.reader.take() {
            drop(reader.client);
            drop(reader.tx);
            reader
                .worker
                .join()
                .map_err(|_| anyhow::anyhow!("library reader interrupted"))??;
        }
        Ok(())
    }
}

#[cfg(test)]
mod snapshot_tests {
    use super::*;
    use std::sync::mpsc;
    use std::time::Duration;

    #[test]
    fn a_saturated_snapshot_reader_never_parks_foreground_writes() -> Result<()> {
        let root = tempfile::tempdir()?;
        let mut rt = Runtime::start(
            &json!({"config":{"dataDir":root.path(),"semantic":{"enabled":false},"capture":{"enabled":false}}}),
        )?;
        let reader = Reader::start()?;
        let (started, wait) = mpsc::channel();
        let (release, gate) = mpsc::channel();
        let timeout = Duration::from_secs(8);
        reader
            .tx
            .send(Box::new(move || {
                started.send(())?;
                gate.recv_timeout(timeout)?;
                Ok(())
            }))
            .map_err(|_| anyhow::anyhow!("reader unavailable"))?;
        wait.recv_timeout(timeout)?;
        rt.reader = Some(reader);
        let ask = json!({"method":"backup","input":{}});
        let deadline = now() + 8000;
        assert!(
            rt.defer_storage(
                "panel",
                &json!({"method":"backup","input":{"scope":"all"}}),
                deadline,
                |_| Ok(())
            )
            .is_err()
        );
        let (send, receive) = mpsc::channel();
        for n in 0..2 {
            let sender = send.clone();
            assert!(rt.defer_storage("panel", &ask, deadline, move |v| {
                sender.send((n, v?))?;
                Ok(())
            })?);
            let record = json!({"session":{"id":"session","cwd":root.path()},"id":format!("memory-{n}"),"event":format!("save-{n}"),"content":format!("frozen row {n}")});
            assert_eq!(rt.handle("save", &record)?["revision"], 1);
        }
        assert!(
            rt.defer_storage("panel", &ask, deadline, |_| Ok(()))
                .unwrap_err()
                .to_string()
                .contains("busy")
        );
        release.send(())?;
        for n in 0..2 {
            let (order, value) = receive.recv_timeout(timeout)?;
            assert_eq!(order, n);
            let source = Path::new(s(&value, "path")).join("memory.sqlite");
            let copy =
                Connection::open_with_flags(source, rusqlite::OpenFlags::SQLITE_OPEN_READ_ONLY)?;
            assert_eq!(
                copy.query_row("SELECT count(*) FROM revisions WHERE head=1", [], |r| r
                    .get::<_, i64>(0))?,
                n
            );
        }
        rt.finish()
    }
}

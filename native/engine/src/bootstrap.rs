//! Cold reads during a first import only. Nothing here writes to the old root.
//! A partial view is admissible only when every candidate can be verified.
use super::*;
use serde::Deserialize;
mod browse;
use std::{
    borrow::Cow,
    sync::Arc,
    thread::{JoinHandle, spawn},
};
#[derive(Deserialize)]
struct Header<'a> {
    #[serde(borrow)]
    id: Cow<'a, str>,
    revision: i64,
    #[serde(borrow)]
    status: Cow<'a, str>,
    #[serde(borrow)]
    kind: Cow<'a, str>,
    confidence: Option<f64>,
    #[serde(borrow, rename = "projectKey")]
    project_key: Option<Cow<'a, str>>,
    #[serde(borrow)]
    scope: Cow<'a, str>,
}
#[derive(Default)]
struct Directory {
    scopes: HashMap<String, Arc<Page>>,
    summary: Option<Value>,
    deferred_receipts: usize,
    completed: HashMap<(String, String), Value>,
    retained: usize,
    access: Option<Arc<std::collections::BTreeMap<PathBuf, String>>>,
    restrictions: migration::Restrictions,
    scoped: Option<(String, std::collections::BTreeMap<PathBuf, String>)>,
    full: Option<std::collections::BTreeMap<PathBuf, String>>,
}
#[derive(Clone)]
enum Fingerprint {
    // During first import only, retain a bounded window for scoped lookups.
    // All authoritative migration and rollback digests are still SHA-256.
    Exact(Arc<String>),
    Digest(String),
}
impl Fingerprint {
    // Re-read the file, not just its metadata, without allocating another
    // full-size buffer. Short reads, truncation and extra bytes all fail.
    fn verify(&self, path: &Path) -> Result<()> {
        use std::io::Read;
        ensure!(!path.ancestors().any(Path::is_symlink), "legacy link");
        let mut file = fs::File::open(path)?;
        match self {
            Self::Exact(old) => {
                let mut buf = [0u8; 64 * 1024];
                for part in old.as_bytes().chunks(buf.len()) {
                    file.read_exact(&mut buf[..part.len()])?;
                    ensure!(&buf[..part.len()] == part, "legacy changed");
                }
                ensure!(file.read(&mut buf[..1])? == 0, "legacy changed");
            }
            Self::Digest(old) => {
                let mut digest = Sha256::new();
                std::io::copy(&mut file, &mut digest)?;
                ensure!(format!("{:x}", digest.finalize()) == *old, "legacy changed");
            }
        }
        Ok(())
    }
}
struct Page {
    proof: Fingerprint,
    rows: Vec<std::ops::Range<usize>>,
    counts: HashMap<(String, String), (i64, f64)>,
}
impl Directory {
    fn check_access(&self, root: &Path) -> Result<()> {
        let stable = if let Some(files) = &self.access {
            migration::access_matches(root, files)
        } else if self.full.is_none() {
            // A revocation or purge may first appear during the import.
            ["recovery-revocations.json","obsidian-purged-ids.json","session-policy"].iter()
                .all(|name| matches!(root.join(name).symlink_metadata(),Err(e) if e.kind()==std::io::ErrorKind::NotFound))
        } else {
            true
        };
        ensure!(stable, "permissions changed during import");
        Ok(())
    }

    fn page(&mut self, path: &Path, scope: &str, foreground: bool) -> Result<(Arc<String>, &Page)> {
        ensure!(!path.ancestors().any(Path::is_symlink), "legacy link");
        let bytes = if let Some(page) = self.scopes.get(scope) {
            match &page.proof {
                Fingerprint::Exact(bytes) => {
                    page.proof.verify(path)?;
                    Arc::clone(bytes)
                }
                Fingerprint::Digest(old) => {
                    let text = fs::read_to_string(path)?;
                    ensure!(sha(text.as_bytes()) == *old, "legacy changed");
                    Arc::new(text)
                }
            }
        } else {
            Arc::new(fs::read_to_string(path)?)
        };
        if let std::collections::hash_map::Entry::Vacant(slot) = self.scopes.entry(scope.into()) {
            let mut seen = HashMap::with_capacity((bytes.len() / 480).min(262144));
            for line in bytes.lines().filter(|l| !l.trim().is_empty()) {
                let v: Header = serde_json::from_str(line)?;
                ensure!(
                    (v.scope == "global" && scope == store::GLOBAL && v.project_key.is_none())
                        || (v.scope == "project" && v.project_key.as_deref() == Some(scope)),
                    "legacy scope mismatch"
                );
                ensure!(
                    v.revision > 0
                        && valid(&v.id)
                        && matches!(&*v.kind, "fact" | "preference" | "decision" | "episode")
                        && matches!(
                            &*v.status,
                            "active" | "candidate" | "deleted" | "archived" | "superseded"
                        ),
                    "bad legacy record"
                );
                if !self
                    .restrictions
                    .allowed(scope, &v.id, v.revision, &v.status)
                {
                    continue;
                }
                let entry =
                    seen.entry(v.id)
                        .or_insert((0, "", Cow::Borrowed(""), Cow::Borrowed(""), 0.));
                if v.revision == entry.0 && entry.1 != line {
                    bail!("revision conflict")
                }
                if v.revision > entry.0 {
                    *entry = (
                        v.revision,
                        line,
                        v.status,
                        v.kind,
                        v.confidence.unwrap_or(0.5),
                    )
                }
            }
            let proof =
                if foreground && self.retained.saturating_add(bytes.len()) <= 32 * 1024 * 1024 {
                    self.retained += bytes.len();
                    Fingerprint::Exact(bytes.clone())
                } else {
                    Fingerprint::Digest(sha(bytes.as_bytes()))
                };
            let mut page = Page {
                proof,
                rows: Vec::with_capacity(seen.len()),
                counts: HashMap::new(),
            };
            let mut counters = HashMap::new();
            for (_rev, line, status, kind, confidence) in seen.into_values() {
                let a = line.as_ptr() as usize - bytes.as_ptr() as usize;
                page.rows.push(a..a + line.len());
                let pair = counters.entry((status, kind)).or_insert((0i64, 0.0f64));
                pair.0 += 1;
                pair.1 += confidence;
            }
            page.counts = counters
                .into_iter()
                .map(|((a, b), v)| ((a.into_owned(), b.into_owned()), v))
                .collect();
            page.rows.sort_unstable_by_key(|r| r.start);
            slot.insert(Arc::new(page));
        }
        Ok((bytes, &self.scopes[scope]))
    }
    fn overview(&mut self, e: &mut Engine, i: &Value) -> Result<Value> {
        if self.summary.is_none() {
            let mut paths = vec![(
                store::GLOBAL.to_string(),
                e.root.join("global/memories.jsonl"),
            )];
            let projects = e.root.join("projects");
            ensure!(!projects.is_symlink(), "legacy link");
            if projects.try_exists()? {
                for f in fs::read_dir(projects)? {
                    let f = f?;
                    ensure!(!f.file_type()?.is_symlink(), "legacy link");
                    if !f.file_type()?.is_dir() {
                        continue;
                    }
                    let key = f
                        .file_name()
                        .into_string()
                        .map_err(|_| anyhow::anyhow!("invalid name"))?;
                    ensure!(valid(&key), "project key");
                    paths.push((key, f.path().join("memories.jsonl")));
                }
            }
            let db = Connection::open_in_memory()?;
            db.execute_batch(include_str!("../migrations/001_core.sql"))?;
            for (key, path) in paths {
                if !path.try_exists()? {
                    continue;
                }
                migration::remember_modified(&db, &key, &path)?;
                let (_, page) = self.page(&path, &key, false)?;
                for ((status, kind), (count, score)) in &page.counts {
                    db.execute(
                        "INSERT INTO rollup VALUES(?,?,?,?,?)",
                        params![key, status, kind, count, score],
                    )?;
                }
            }
            let mut stats = panel::stats(&db, e.settings.clone())?;
            e.details(&mut stats)?;
            stats["semantic"] = loading(e.model(&json!({"action":"status"}))?);
            // Migration has not read all update timestamps.
            stats["lastCapturedAt"] = Value::Null;
            stats["migrating"] = json!(true);
            stats["health"]["status"] = json!("migrating");
            self.summary = Some(stats)
        }
        let mut out = self.summary.as_ref().unwrap().clone();
        // Per-request status must never enter the cached import summary.
        semantic::show_transfer(&mut out["semantic"], s(i, "transfer"));
        let mut session = i.clone();
        if !session["input"].is_object() {
            session["input"] = json!({})
        }
        session["input"]["sessionOnly"] = json!(true);
        let detail = e.handle("panel", &session)?;
        for key in ["lastRecall", "contextUsage", "currentProjectKey"] {
            if !detail[key].is_null() {
                out[key] = detail[key].clone()
            }
        }
        Ok(out)
    }
}
fn loading(mut status: Value) -> Value {
    if status["state"] == "idle" {
        status["state"] = json!("loading");
    }
    status["migrating"] = json!(true);
    status
}

pub struct Runtime {
    idle: Option<Arc<()>>,
    reader: Option<browse::Reader>,
    directory: Directory,
    front: Option<Engine>,
    worker: Option<JoinHandle<Result<Engine>>>,
    ready: Option<Engine>,
}
// For small captures, use a complete in-memory import while the private
// on-disk generation is being published. Large sources fall back to the
// regular importer. Never preview a subset of the grants or revocations.
fn small_capture(root: &Path) -> Result<bool> {
    if !root.join("capture").is_dir() {
        return Ok(false);
    }
    let mut stack = vec![root.join("capture")];
    for dir in ["global", "projects"] {
        if root.join(dir).is_dir() {
            stack.push(root.join(dir))
        }
    }
    let mut files = 0;
    let mut bytes = 0u64;
    while let Some(p) = stack.pop() {
        for e in fs::read_dir(p)? {
            let e = e?;
            files += 1;
            let t = e.file_type()?;
            if t.is_symlink() || files > 512 {
                return Ok(false);
            }
            if t.is_dir() {
                stack.push(e.path())
            } else if t.is_file() {
                bytes = bytes.saturating_add(e.metadata()?.len());
                if bytes <= 2 * 1024 * 1024
                    && e.path().parent() == Some(root.join("capture/sources").as_path())
                    && e.path().extension().is_some_and(|x| x == "json")
                {
                    let meta: Value = serde_json::from_slice(&fs::read(e.path())?)?;
                    if meta["compressed"] == true {
                        let Some(n) = meta["textBytes"].as_u64() else {
                            return Ok(false);
                        };
                        bytes = bytes.saturating_add(n);
                    }
                }
                if bytes > 2 * 1024 * 1024 {
                    return Ok(false);
                }
            } else {
                return Ok(false);
            }
        }
    }
    Ok(true)
}
impl Runtime {
    pub fn start(i: &Value) -> Result<Self> {
        if !i["profile"].is_null() || i["config"]["claimDirectory"] == true {
            config::prepare(i)?;
        }
        let (root, owner) = config::root(i)?;
        ensure!(!root.join("settings.json").is_symlink(), "settings symlink");
        let existing = root.join(".memory3/memory.sqlite").try_exists()?;
        ensure!(
            !root.join(".memory3").is_symlink(),
            "invalid engine directory"
        );
        // A large task journal already rules out a small import. Do not
        // iterate a directory of thousands of compressed sources at startup.
        let journal = root.join("capture/capture-tasks.jsonl");
        let full = !existing
            && !journal.metadata().is_ok_and(|m| m.len() > 2 * 1024 * 1024)
            && small_capture(&root)?;
        if existing
            || (!full && !root.join("global").exists() && !root.join("projects").exists())
            || root.join("settings.json").try_exists()?
                && policy::read(&fs::read(root.join("settings.json"))?).is_err()
            || root.join("knowledge").exists()
        {
            return Ok(Self {
                idle: None,
                reader: None,
                directory: Directory::default(),
                ready: Some(Engine::open(i)?),
                front: None,
                worker: None,
            });
        }
        let config = config::runtime(&i["config"]);
        let mut db = Connection::open_in_memory()?;
        db.execute_batch(include_str!("../migrations/001_core.sql"))?;
        insights::install(&db)?;
        let saved = root.join("settings.json");
        ensure!(!saved.is_symlink(), "settings symlink");
        let raw = if saved.try_exists()? {
            fs::read_to_string(&saved)?
        } else {
            "{}".into()
        };
        let raw = policy::import(raw.as_bytes())?.to_string();
        db.execute(
            "INSERT INTO meta VALUES('owner',?),('settings',?)",
            [owner, raw],
        )?;
        let mut directory = Directory::default();
        if !full
            && [
                "capture",
                "session-policy",
                "recovery-revocations.json",
                "obsidian-purged-ids.json",
                "local-rule-scopes.json",
            ]
            .iter()
            .any(|f| root.join(f).exists())
        {
            let (restrictions, access) = migration::preview_access(&db, &root)?;
            directory.access = Some(Arc::new(access));
            directory.restrictions = restrictions;
            ensure!(
                db.query_row("SELECT v FROM meta WHERE k='settings'", [], |r| r
                    .get::<_, String>(0))?
                    == policy::import(
                        if saved.try_exists()? {
                            fs::read(&saved)?
                        } else {
                            b"{}".to_vec()
                        }
                        .as_slice()
                    )?
                    .to_string(),
                "settings changed"
            );
        }
        if full {
            // temp_store changes during import drop the TEMP schema.
            migration::load(&mut db, &root)?;
            db.execute_batch("CREATE TEMP TABLE preview_origin(path TEXT NOT NULL)")?;
            db.execute(
                "INSERT INTO temp.preview_origin VALUES(?)",
                [root.to_str().context("root")?],
            )?;
            ensure!(
                provenance::root(&db).as_ref() == Some(&root),
                "missing preview origin"
            );
            let mut st = db.prepare("SELECT path,sha FROM legacy")?;
            directory.full = Some(
                st.query_map([], |r| {
                    Ok((
                        PathBuf::from(r.get::<_, String>(0)?),
                        r.get::<_, String>(1)?,
                    ))
                })?
                .collect::<rusqlite::Result<_>>()?,
            );
        }
        let settings = config::settings(&db, &config)?;
        let sealed = if full {
            Some((root.clone(), store::snapshot(&db)?))
        } else {
            None
        };
        let front = Engine {
            startup: Value::Null,
            db,
            root,
            config,
            settings,
            local: None,
            once: Default::default(),
            semantic: Default::default(),
            dispatch: None,
            version: 0,
            pending: HashMap::new(),
            reports: HashMap::new(),
            insights: Default::default(),
            fallbacks: 0,
            live: Default::default(),
        };
        let i = i.clone();
        let worker = spawn(move || {
            if let Some((root, snapshot)) = sealed {
                ensure!(config::root(&i)?.0 == root, "profile changed");
                store::publish_snapshot(&root, snapshot)?;
            }
            Engine::open(&i)
        });
        Ok(Self {
            idle: None,
            reader: None,
            directory,
            ready: None,
            worker: Some(worker),
            front: Some(front),
        })
    }
    pub fn importing(&self) -> bool {
        self.worker
            .as_ref()
            .is_some_and(|worker| !worker.is_finished())
    }
    pub fn requires_database(op: &str, i: &Value) -> bool {
        match op {
            "maintenance" => true,
            "panel" => {
                i["method"] != "stats" && !browse::interactive(i) && !browse::model_status(i)
            }
            _ => false,
        }
    }
    pub fn handle(&mut self, op: &str, i: &Value) -> Result<Value> {
        self.handle_before(op, i, i64::MAX)
    }
    pub fn handle_before(&mut self, op: &str, i: &Value, deadline: i64) -> Result<Value> {
        ensure!(deadline >= now(), "deadline");
        if matches!(
            op,
            "event" | "recall" | "save" | "rollback" | "restore" | "retrievalPlan"
        ) {
            self.idle = None;
        }
        if let Some(worker) = &self.worker {
            // Bound the number of sessions retained during a long import.
            // Rejoin rather than evicting a completed preview.
            if !worker.is_finished() && self.directory.completed.len() < 512 {
                let e = self.front.as_mut().context("no view")?;
                if matches!(op, "event" | "recall" | "panel") {
                    self.directory.check_access(&e.root)?;
                }
                match op {
                    "open" | "hello" => {
                        let mut h = e.handle(op, i)?;
                        h["migrating"] = json!(true);
                        return Ok(h);
                    }
                    "poll" => {
                        // Keep the first question independent of the importer.
                        // Only completed local receipts can be replayed on join.
                        // A fresh model request must have a live host consumer.
                        self.directory.deferred_receipts =
                            self.directory.deferred_receipts.saturating_add(1);
                        return Ok(Value::Null);
                    }
                    "event" if i["type"] == "turn/end" => {
                        let session = &i["session"];
                        let pair = (identity(session)?, s(session, "id").to_owned());
                        if e.reports.get(&pair).is_some_and(|r| {
                            i["seq"]
                                .as_i64()
                                .zip(r["seq"].as_i64())
                                .is_some_and(|(end, start)| end <= start)
                        }) {
                            return Ok(Value::Null);
                        }
                        if let Some(rows) = e.pending.get(&pair) {
                            if i["data"]["reason"]["kind"] == "completed"
                                && !rows.iter().any(Value::is_null)
                                && !rows.is_empty()
                            {
                                let content =
                                    json!({"key":pair.0,"sid":pair.1,"messages":rows}).to_string();
                                let dir = e.root.join(".memory3-queue");
                                ensure!(!dir.is_symlink(), "bad queue");
                                store::create_private_dir(&dir)?;
                                let file = dir.join(sha(&content));
                                let tmp = file.with_extension("part");
                                if !file.try_exists()? {
                                    use std::io::Write;
                                    let mut f = fs::File::create_new(&tmp)?;
                                    f.write_all(content.as_bytes())?;
                                    f.sync_all()?;
                                    fs::rename(tmp, file)?;
                                    store::sync_directory(dir)?;
                                }
                            }
                        }
                        e.pending.remove(&pair);
                        if let Some(r) = e.reports.get_mut(&pair) {
                            history::fields::finish(
                                r,
                                i["data"]["reason"]["kind"]
                                    .as_str()
                                    .is_some_and(|kind| kind != "completed"),
                            );
                            // A following question can replace the live preview before
                            // the importer finishes. Preserve the last completed turn.
                            if r["outcome"] == "completed"
                                && r["private"] == false
                                && r["routine"] != true
                            {
                                self.directory.completed.insert(pair, r.clone());
                            }
                        }
                        return Ok(json!({"queued":true}));
                    }
                    "panel" if i["method"] == "stats" && i["input"]["sessionOnly"] == true => {
                        return e.handle(op, i);
                    }
                    "panel" if browse::model_status(i) => {
                        return Ok(loading(e.handle(op, i)?));
                    }
                    "panel" if i["method"] == "stats" => {
                        if self.directory.full.is_none() {
                            return self.directory.overview(e, i);
                        }
                        let mut out = self.directory.browse(e, i)?;
                        out["migrating"] = json!(true);
                        out["semantic"] = loading(out["semantic"].take());
                        out["health"]["status"] = json!("migrating");
                        return Ok(out);
                    }
                    // Interactive library pages request usage. A plain list
                    // remains the durable handoff used by import/export clients.
                    "panel" if browse::interactive(i) => {
                        return self.directory.browse(e, i);
                    }
                    "recall" => {
                        if let Some(r) = preview(&mut self.directory, e, i)? {
                            return Ok(r);
                        }
                    }
                    "event"
                        if matches!(
                            s(i, "type"),
                            "turn/start" | "user/message" | "assistant/message"
                        ) =>
                    {
                        return e.handle(op, i);
                    }
                    _ => {}
                }
            }
            self.join_import()?;
            // Handoff can replay receipts and fsync the last preview turn.
            // Never start a mutation if the caller expired in the meantime.
            ensure!(deadline >= now(), "deadline");
        }
        self.ready
            .as_mut()
            .context("import unavailable")?
            .handle(op, i)
    }

    // End-of-input may be the first opportunity to persist a short session.
    // Do not wait for an unused import or dispatch another model request.
    pub fn finish(&mut self) -> Result<()> {
        self.idle = None;
        self.drain_reader()?;
        if self.worker.is_some() && !self.directory.completed.is_empty() {
            self.join_import()?;
        }
        Ok(())
    }

    fn join_import(&mut self) -> Result<()> {
        self.drain_reader()?;
        let mut engine = self
            .worker
            .take()
            .unwrap()
            .join()
            .map_err(|_| anyhow::anyhow!("import interrupted"))??;
        let deferred = self.directory.deferred_receipts;
        let completed = std::mem::take(&mut self.directory.completed);
        // A scoped preview can retain more than the full small import.
        // Release it after the importer thread has exited, not while the
        // foreground still owns its page table and the in-memory database.
        let held_preview = self.directory.full.is_some()
            || self.directory.scoped.is_some()
            || !self.directory.scopes.is_empty();
        self.directory = Directory::default();
        resume(&mut engine)?;
        for _ in 0..deferred {
            if engine.capture("replay_local", &Value::Null)? != true {
                break;
            }
        }
        let e = self.front.take().unwrap();
        engine.pending = e.pending;
        engine.reports = e.reports;
        engine.live = e.live;
        // Finish preview receipts only after the durable database is available.
        // Skip private turns and never replace a newer writer's receipt.
        for ((scope, sid), r) in completed.iter().chain(&engine.reports) {
            if r["outcome"] == "completed"
                && r["private"] == false
                && engine.settings["injectEnabled"] == true
                && dispatch::policy(&engine.db, scope, sid)?["write"] == true
                && recall::valid_report(&engine.db, scope, r)?
            {
                let changed = engine.db.execute("INSERT INTO reports VALUES(?,?,?) ON CONFLICT(scope,sid) DO UPDATE SET data=excluded.data WHERE json_extract(excluded.data,'$.at')>coalesce(json_extract(reports.data,'$.usageAt'),json_extract(reports.data,'$.at'))",params![scope,sid,r.to_string()])?;
                if changed == 1 {
                    let _ = reports::publish(&engine.db, sid, r);
                }
            }
        }
        engine.fallbacks += e.fallbacks;
        drop(e.db);
        if held_preview {
            store::release_staging_memory();
        }
        self.ready = Some(engine);
        Ok(())
    }
}
fn preview(dir: &mut Directory, e: &mut Engine, i: &Value) -> Result<Option<Value>> {
    // A real profile can have tens of thousands of unrelated source files.
    // Build a bounded-to-one-project, read-only view of every relevant grant,
    // source and revocation while the complete importer works independently.
    if let Some(access) = &dir.access {
        let key = identity(&i["session"])?;
        let files = migration::scoped_files(&e.root, &key)?;
        for (scope, relative) in [
            (store::GLOBAL, PathBuf::from("global/memories.jsonl")),
            (
                key.as_str(),
                PathBuf::from("projects").join(&key).join("memories.jsonl"),
            ),
        ] {
            let previous = dir.scoped.as_ref().and_then(|(_, old)| old.get(&relative));
            let prior = dir.scopes.get(scope).and_then(|page| match &page.proof {
                Fingerprint::Digest(value) => Some(value),
                Fingerprint::Exact(_) => None,
            });
            if let Some(digest) = previous.or(prior) {
                ensure!(files.get(&relative) == Some(digest), "legacy changed");
            }
        }
        ensure!(
            migration::access_matches(&e.root, access),
            "profile changed"
        );
        if dir
            .scoped
            .as_ref()
            .is_none_or(|(scope, old)| scope != &key || old != &files)
        {
            let owner: String =
                e.db.query_row("SELECT v FROM meta WHERE k='owner'", [], |r| r.get(0))?;
            let mut scoped = Connection::open_in_memory()?;
            scoped.execute_batch(include_str!("../migrations/001_core.sql"))?;
            scoped.execute(
                "INSERT INTO meta VALUES('owner',?),('settings','{}')",
                [owner],
            )?;
            migration::load_preview(&mut scoped, &e.root, &files)?;
            insights::install(&scoped)?;
            scoped.execute_batch("CREATE TEMP TABLE preview_origin(path TEXT NOT NULL)")?;
            scoped.execute(
                "INSERT INTO temp.preview_origin VALUES(?)",
                [e.root.to_str().context("root")?],
            )?;
            ensure!(
                config::settings(&scoped, &e.config)? == e.settings,
                "settings changed"
            );
            e.db = scoped;
            dir.scoped = Some((key.clone(), files.clone()));
        }
        let response = e.handle("recall", i)?;
        if !migration::scoped_files(&e.root, &key).is_ok_and(|current| current == files)
            || !migration::access_matches(&e.root, access)
        {
            e.reports.remove(&(key, s(&i["session"], "id").to_owned()));
            bail!("source changed during preview")
        }
        return Ok(Some(response));
    }
    if let Some(files) = &dir.full {
        // If the user revokes a grant while publication is underway, defer
        // to the durable reader. It verifies each source and grant separately.
        let stable = |root: &Path| migration::scan(root).is_ok_and(|s| &s == files);
        if !stable(&e.root) {
            return Ok(None);
        }
        let response = e.handle("recall", i)?;
        if !stable(&e.root) {
            e.reports
                .remove(&(identity(&i["session"])?, s(&i["session"], "id").to_owned()));
            return Ok(None);
        }
        return Ok(Some(response));
    }
    let key = identity(&i["session"])?;
    let q = i["messages"]
        .as_array()
        .context("messages")?
        .iter()
        .rev()
        .find(|m| {
            m["role"] == "user"
                && recall::native(m)
                && !recall::text(&m["content"]).trim().is_empty()
        })
        .map(|m| recall::text(&m["content"]))
        .unwrap_or_default();
    let q = history::planning::focus(&q);
    if history::saved::requested(q).is_some()
        || history::parameter::compact(q)
        || context::continuation(&q, &i["opening"]).is_some()
        || intent::compact(&q)
    {
        return Ok(None);
    }
    let coding = history::work::coding_anchors(&q);
    let names = if !coding.is_empty() {
        coding
    } else if recall::has_question(&q) {
        // Apply the same date stripping as the durable planner. The page
        // carries every head, including superseded and future intervals.
        let (target, _) = intent::time(q.to_owned())?;
        recall::anchors(&target)
    } else {
        vec![]
    };
    if names.is_empty() && recall::has_question(&q) {
        return Ok(None);
    }
    let tx = e.db.transaction()?;
    tx.execute_batch(
        "UPDATE revisions SET head=0 WHERE head=1; DELETE FROM refs; DELETE FROM revisions;",
    )?;
    let mut checks = vec![];
    // Reuse bytes already authenticated for this one answer. Above the
    // bounded window, fall back to streaming the authoritative digest.
    let mut window = 64usize * 1024 * 1024;
    if !names.is_empty() {
        for (scope, rel) in [
            (store::GLOBAL, PathBuf::from("global")),
            (key.as_str(), PathBuf::from("projects").join(&key)),
        ] {
            let file = e.root.join(rel).join("memories.jsonl");
            ensure!(!file.ancestors().any(|p| p.is_symlink()), "legacy link");
            if !file.try_exists()? {
                ensure!(!dir.scopes.contains_key(scope), "legacy disappeared");
                checks.push((file, None));
                continue;
            }
            let (bytes, page) = dir.page(&file, scope, true)?;
            let proof = if bytes.len() <= window {
                window -= bytes.len();
                Fingerprint::Exact(Arc::clone(&bytes))
            } else {
                page.proof.clone()
            };
            checks.push((file, Some(proof)));
            for span in &page.rows {
                let line = &bytes[span.clone()];
                if names.iter().any(|name| line.contains(name)) || line.contains("\\u") {
                    let row: Value = serde_json::from_str(line)?;
                    if !names.iter().any(|name| s(&row, "content").contains(name)) {
                        continue;
                    }
                    if row["sourceRefs"].as_array().is_some_and(|r| !r.is_empty()) {
                        return Ok(None);
                    }
                    store::append(&tx, &row)?;
                }
            }
        }
    }
    tx.commit()?;
    let result = e.handle("recall", i)?;
    let verified = (|| -> Result<()> {
        for (file, proof) in checks {
            if let Some(proof) = proof {
                proof.verify(&file)?;
            } else {
                ensure!(
                    !file.ancestors().any(Path::is_symlink) && !file.try_exists()?,
                    "legacy appeared"
                );
            }
        }
        dir.check_access(&e.root)?;
        recall::check_expiry(i["ipcDeadline"].as_i64())
    })();
    if let Err(error) = verified {
        e.reports.remove(&(key, s(&i["session"], "id").to_owned()));
        return Err(error);
    }
    Ok(Some(result))
}

pub fn resume(e: &mut Engine) -> Result<()> {
    let folder = e.root.join(".memory3-queue");
    if !folder.try_exists()? {
        return Ok(());
    }
    ensure!(!folder.is_symlink(), "bad queue");
    for f in fs::read_dir(&folder)? {
        let p = f?.path();
        ensure!(!p.is_symlink(), "symlink");
        if p.extension().is_some() {
            continue;
        }
        let raw = fs::read_to_string(&p)?;
        ensure!(
            p.file_name().unwrap().to_str() == Some(&sha(&raw)),
            "damaged queue"
        );
        let item = parse(raw)?;
        let key = s(&item, "key");
        let sid = s(&item, "sid");
        if !e.permission(key, sid, "write") || e.settings["captureEnabled"] != true {
            continue;
        }
        for m in item["messages"].as_array().context("invalid queue")? {
            let text = s(m, "text");
            if capture::private(text) {
                continue;
            }
            let min = e.config["capture"]["minTurnChars"].as_u64().unwrap_or(200) as usize;
            if text.chars().count() >= min || text.contains("请记住") || text.starts_with("记住")
            {
                capture::accept(
                    &mut e.db,
                    key,
                    sid,
                    m,
                    e.config["extraction"]["maxInputTokens"]
                        .as_u64()
                        .unwrap_or(12000)
                        .max(1) as usize,
                )?;
            }
        }
        fs::remove_file(p)?;
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    // A parked background importer must not own the IPC reader. Release it on
    // failure as well, so this test never relies on an actual large machine.
    fn hold(root: &Path) -> Result<(Runtime, std::sync::mpsc::Sender<()>)> {
        let mut rt = Runtime::start(
            &json!({"config":{"dataDir":root,"semantic":{"enabled":false},"capture":{"enabled":false}}}),
        )?;
        let original = rt.worker.take().context("need an import")?;
        let result = original.join().unwrap()?;
        let (send, gate) = std::sync::mpsc::channel();
        rt.worker = Some(spawn(move || {
            gate.recv_timeout(std::time::Duration::from_secs(20))?;
            Ok(result)
        }));
        Ok((rt, send))
    }

    #[test]
    fn browsing_excludes_revoked_and_purged_rows_and_detects_permission_changes() -> Result<()> {
        for revoked_before in [true, false] {
            let tmp = tempfile::tempdir()?;
            let root = tmp.path();
            fs::create_dir(root.join("global"))?;
            let file = root.join("global/memories.jsonl");
            let denied = root.join("obsidian-purged-ids.json");
            let records = ["revoked", "purged", "visible"]
                .map(|id| store::record(store::GLOBAL, id, "old fact").to_string())
                .join("\n")
                + "\n";
            fs::write(&file, records)?;
            if revoked_before {
                fs::write(&denied, r#"["purged"]"#)?;
                fs::write(root.join("recovery-revocations.json"),
                    json!({"version":1,"records":[{"id":"revoked","revision":1,"projectKey":null}],"deniedSources":[]}).to_string())?;
            }
            let (mut rt, gate) = hold(root)?;
            let list = json!({"method":"list","input":{"scope":"global","withUsage":true}});
            let trend = json!({"method":"activity","input":{"scope":"global","days":4}});
            let count = if revoked_before { 1 } else { 3 };
            let page = rt.handle("panel", &list)?;
            assert_eq!(page["total"], count);
            if revoked_before {
                assert_eq!(page["items"][0]["id"], "visible");
            }
            assert_eq!(rt.handle("panel", &trend)?["total"], count);
            for invalid in [
                json!({"method":"list","input":{"withUsage":true,"scope":"project","projectKey":"../global"}}),
                json!({"method":"list","input":{"withUsage":true,"scope":"global","limit":0}}),
                json!({"method":"activity","input":{"scope":"project","projectKey":"../global"}}),
                json!({"method":"activity","input":{"scope":"project","days":4000}}),
            ] {
                assert!(rt.handle("panel", &invalid).is_err());
            }
            fs::write(&denied, r#"["purged","visible"]"#)?;
            for request in [&list, &trend] {
                let message = rt.handle("panel", request).unwrap_err().to_string();
                assert!(message.contains("permissions changed"), "{message}");
            }
            gate.send(())?;
            rt.join_import()?;
        }
        Ok(())
    }

    #[test]
    fn semantic_status_during_import_does_not_wait_or_start_a_worker() -> Result<()> {
        let tmp = tempfile::tempdir()?;
        let root = tmp.path();
        fs::create_dir(root.join("global"))?;
        fs::write(root.join("global/memories.jsonl"), "")?;
        let (mut rt, gate) = hold(root)?;
        for enabled in [false, true] {
            rt.front.as_mut().unwrap().config["semantic"]["enabled"] = json!(enabled);
            for input in [json!({}), json!({"action":"status"})] {
                let status =
                    rt.handle("panel", &json!({"method":"semanticModel","input":input}))?;
                assert_eq!(status["migrating"], true);
                assert_eq!(
                    status["state"],
                    if enabled { "loading" } else { "disabled" }
                );
                assert_eq!(status["indexed"], 0);
                assert_eq!(
                    rt.front.as_ref().unwrap().semantic.status()["state"],
                    "idle"
                );
                assert!(rt.worker.is_some());
            }
        }
        gate.send(())?;
        rt.join_import()
    }

    #[test]
    fn browsing_never_returns_changed_files_during_an_import() -> Result<()> {
        let tmp = tempfile::tempdir()?;
        let root = tmp.path();
        fs::create_dir(root.join("global"))?;
        let file = root.join("global/memories.jsonl");
        let r = store::record(store::GLOBAL, "first", "one");
        fs::write(&file, format!("{r}\n"))?;
        let (mut rt, gate) = hold(root)?;
        let read = json!({"method":"list","input":{"scope":"global","withUsage":true}});
        assert_eq!(rt.handle("panel", &read)?["items"][0], r);
        fs::write(
            &file,
            format!("{r}\n{}\n", store::record(store::GLOBAL, "second", "two")),
        )?;
        assert!(rt.handle("panel", &read).is_err());
        fs::remove_file(&file)?;
        assert!(rt.handle("panel", &read).is_err());
        gate.send(())?;
        rt.join_import()?;
        Ok(())
    }
    #[test]
    fn streaming_checks_detect_size_and_same_size_edits_at_chunk_boundaries() -> Result<()> {
        let root = tempfile::tempdir()?;
        let file = root.path().join("legacy");
        for length in [0, 1, 65535, 65536, 65537, 131073] {
            let raw = Arc::new("X".repeat(length));
            for proof in [
                Fingerprint::Digest(sha(raw.as_bytes())),
                Fingerprint::Exact(raw.clone()),
            ] {
                fs::write(&file, raw.as_bytes())?;
                proof.verify(&file)?;
                fs::write(&file, format!("{raw}y"))?;
                assert!(proof.verify(&file).is_err());
                if length > 0 {
                    let mut altered = raw.as_bytes().to_vec();
                    altered[length - 1] = b'Z';
                    fs::write(&file, &altered)?;
                    assert!(proof.verify(&file).is_err());
                    fs::write(&file, &altered[..length - 1])?;
                    assert!(proof.verify(&file).is_err());
                }
            }
        }
        Ok(())
    }
    #[test]
    fn lost_scope_must_not_allow_a_different_global_answer() -> Result<()> {
        for with_policy in [false, true] {
            reject_lost_scope(with_policy)?;
        }
        Ok(())
    }
    fn reject_lost_scope(with_policy: bool) -> Result<()> {
        let tmp = tempfile::tempdir()?;
        let root = tmp.path();
        let session = json!({"id":"new","cwd":root});
        if with_policy {
            fs::create_dir(root.join("session-policy"))?;
        }
        let key = identity(&session)?;
        let project = root.join("projects").join(&key).join("memories.jsonl");
        for (scope, file, port) in [
            (store::GLOBAL, root.join("global/memories.jsonl"), "15930"),
            (&*key, project.clone(), "23678"),
        ] {
            fs::create_dir_all(file.parent().unwrap())?;
            let record = store::record(scope, "gateway", &format!("霁兰网关公网端口为 {port}。"));
            fs::write(file, format!("{record}\n"))?;
        }
        let (mut rt, gate) = hold(root)?;
        let stats = rt.handle(
            "panel",
            &json!({"method":"stats","input":{},"session":session}),
        )?;
        assert_eq!(stats["total"], 2);
        fs::remove_file(project)?;
        let q = json!({"session":session,"messages":[{"role":"user","content":"霁兰网关对外端口是多少？"}]});
        let response = rt.handle("recall", &q);
        gate.send(())?;
        assert!(
            response.is_err(),
            "missing scope admitted a response: {response:?}"
        );
        assert!(rt.front.as_ref().unwrap().reports.is_empty());
        rt.join_import()
    }
    #[test]
    fn browsing_while_importing_does_not_hold_up_the_first_question() -> Result<()> {
        use std::io::Write;
        let dir = tempfile::tempdir()?;
        let root = dir.path();
        let session = json!({"id":"fresh","cwd":root});
        let key = identity(&session)?;
        let clock = now() - 1000;
        for name in [store::GLOBAL, "unrelated", &key] {
            let folder = if name == store::GLOBAL {
                root.join("global")
            } else {
                root.join("projects").join(name)
            };
            fs::create_dir_all(&folder)?;
            let mut f = fs::File::create(folder.join("memories.jsonl"))?;
            for i in 0..66 {
                for rev in 1..=2 {
                    let content = if i == 0 && name == key && rev == 2 {
                        "霁兰网关公网端口为 23678。仅当前项目生效。"
                    } else {
                        "清单 交接文档 归档"
                    };
                    let mut row = store::record(name, &format!("row{i}"), content);
                    row["revision"] = json!(rev);
                    row["updatedAt"] = json!(clock - (i % 8) * 86400000);
                    row["kind"] =
                        json!(["fact", "decision", "preference", "episode"][i as usize % 4]);
                    row["topic"] = json!(["明细", "文件", "__none__"][i as usize % 3]);
                    if rev == 2 && i > 0 {
                        row["status"] = json!(
                            ["active", "candidate", "deleted", "superseded", "archived"]
                                [i as usize % 5]
                        );
                    }
                    writeln!(f, "{row}")?;
                }
            }
        }
        let (mut rt, gate) = hold(root)?;
        let first = rt.handle(
            "panel",
            &json!({"method":"stats","input":{"scope":"project"},"session":session}),
        )?;
        assert_eq!(first["migrating"], true);
        let mut queries = vec![];
        for scope in ["project", "global"] {
            for days in [1, 3, 371] {
                queries.push(json!({"method":"activity","input":{"scope":scope,"projectKey":key,"days":days},"session":session}));
            }
            for (offset, status, q, kind, topic) in [
                (0, "", "", "", ""),
                (7, "candidate", "", "", ""),
                (0, "deleted", "", "", ""),
                (2, "", "清单", "decision", "文件"),
                (20, "", "归档", "", "明细"),
            ] {
                queries.push(json!({"method":"list","input":{"withUsage":true,"scope":scope,"projectKey":key,"offset":offset,"limit":9,"status":status,"kind":kind,"topic":topic,"query":q},"session":session}));
            }
        }
        let mut observed = vec![];
        for input in &queries {
            observed.push(rt.handle("panel", input)?);
            assert!(rt.worker.is_some());
        }
        // Park the panel reply, queue a second page and let a history
        // request run first, just as in the multiplexed desktop protocol.
        let (release, held) = std::sync::mpsc::channel();
        let (send, received) = std::sync::mpsc::channel();
        let next = send.clone();
        assert!(rt.defer_panel(&queries[0], now() + 30000, move |response| {
            held.recv_timeout(std::time::Duration::from_secs(10))?;
            next.send(response?)?;
            Ok(())
        })?);
        assert!(rt.defer_panel(&queries[3], now() + 30000, move |response| {
            send.send(response?)?;
            Ok(())
        })?);
        assert!(!rt.defer_panel(
            &json!({"method":"list","input":{"scope":"global"}}),
            now() + 30000,
            |_| unreachable!()
        )?);
        let answer=rt.handle("recall",&json!({"session":session,"messages":[{"role":"user","content":"霁兰网关对外端口是多少？"}]}))?;
        assert!(s(&answer, "block").contains("23678"));
        assert!(rt.worker.is_some());
        assert_eq!(
            received.try_recv(),
            Err(std::sync::mpsc::TryRecvError::Empty)
        );
        release.send(())?;
        gate.send(())?;
        rt.join_import()?;
        assert!(rt.reader.is_none());
        assert_eq!(received.recv()?, observed[0]);
        assert_eq!(received.recv()?, observed[3]);
        for (input, old) in queries.iter().zip(observed) {
            assert_eq!(rt.handle("panel", input)?, old, "{input}");
        }
        Ok(())
    }
    #[test]
    fn preview_receipt_survives_close_and_following_pending_turn() -> Result<()> {
        for close in [true, false] {
            let dir = tempfile::tempdir()?;
            let root = dir.path();
            fs::create_dir(root.join("global"))?;
            fs::write(root.join("meta.json"), "{}")?;
            let mut runtime = Runtime::start(&json!({"config":{"dataDir":root}}))?;
            // Hold the importer at its handoff. Do not rely on CPU speed or sleeps.
            let worker = runtime.worker.take().unwrap();
            let (release, gate) = std::sync::mpsc::channel();
            runtime.worker = Some(spawn(move || {
                gate.recv()?;
                worker.join().unwrap()
            }));
            for (id, private, reason) in [
                ("normal", false, "completed"),
                ("hidden", true, "completed"),
                ("incomplete", false, "aborted"),
            ] {
                let session = json!({"id":id,"cwd":root});
                let key = identity(&session)?;
                let pair = (key.clone(), id.to_string());
                let report = json!({"projectKey":key,"at":1,"private":private,"questions":[],
                    "seq":1,"outcome":"pending","turnKey":"id:1","routine":false});
                runtime
                    .front
                    .as_mut()
                    .unwrap()
                    .reports
                    .insert(pair.clone(), report);
                let end = json!({"session":session,"type":"turn/end","seq":2,"data":{"reason":{"kind":reason}}});
                assert_eq!(runtime.handle("event", &end)?["queued"], true);
                let next = runtime
                    .front
                    .as_mut()
                    .unwrap()
                    .reports
                    .get_mut(&pair)
                    .unwrap();
                next["outcome"] = json!("pending");
                next["turnKey"] = json!("id:2");
            }
            assert_eq!(runtime.directory.completed.len(), 1);
            release.send(())?;
            if close {
                runtime.finish()?;
            } else {
                runtime.join_import()?;
            }
            runtime.finish()?;
            let engine = runtime.ready.as_ref().unwrap();
            let key = identity(&json!({"cwd":root,"id":"normal"}))?;
            for id in ["normal", "hidden", "incomplete"] {
                let file = root
                    .join("recall-reports")
                    .join(format!("{}.json", sha(id)));
                let stored = recall::checked_report(&engine.db, &key, id)?;
                if id == "normal" {
                    let mirror: Value = serde_json::from_slice(&fs::read(file)?)?;
                    assert_eq!(mirror["report"]["turnKey"], "id:1");
                    assert_eq!(mirror["report"]["outcome"], "completed");
                    assert_eq!(stored.unwrap()["turnKey"], "id:1");
                } else {
                    assert!(stored.is_none() && !file.exists());
                }
            }
        }
        Ok(())
    }
}

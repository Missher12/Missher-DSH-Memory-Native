//! Legacy quotes are admissible only if both the exact grant and the current
//! source still agree. Never join neighboring messages or infer permission.
use super::*;
use std::cell::RefCell;

// The two shared capture journals may be many MiB. A single lookup can
// inspect hundreds of grants; hashing the same journal for every grant is
// quadratic in practice. Reuse within one lookup only. No permission or
// source decision is carried across requests.
#[derive(PartialEq, Eq, Clone)]
struct Stamp {
    bytes: u64,
    modified: std::time::SystemTime,
    #[cfg(unix)]
    unix: (u64, u64, i64, i64),
}
fn stamp(path: &Path) -> Result<Stamp> {
    let m = path.symlink_metadata()?;
    ensure!(m.is_file(), "journal replaced");
    #[cfg(unix)]
    use std::os::unix::fs::MetadataExt;
    Ok(Stamp {
        bytes: m.len(),
        modified: m.modified()?,
        #[cfg(unix)]
        unix: (m.dev(), m.ino(), m.ctime(), m.ctime_nsec()),
    })
}
type Checked = HashMap<PathBuf, (Stamp, String)>;
thread_local! {static CHECKED:RefCell<Option<Checked>>=const {RefCell::new(None)};}
pub(crate) struct Verification(Option<Checked>);
impl Verification {
    pub fn begin() -> Self {
        Self(CHECKED.replace(Some(HashMap::new())))
    }
    pub fn validate(&self) -> Result<()> {
        CHECKED.with_borrow(|cache| {
            for (path, (old, digest)) in cache.iter().flatten() {
                ensure!(
                    !path.ancestors().any(Path::is_symlink)
                        && &stamp(path)? == old
                        && recovery::digest(path)? == *digest,
                    "journal changed during recall"
                );
            }
            Ok(())
        })
    }
}
impl Drop for Verification {
    fn drop(&mut self) {
        CHECKED.replace(self.0.take());
    }
}
fn journal_matches(path: &Path, expected: &str) -> Result<bool> {
    let st = stamp(path)?;
    if let Some(reuse) = CHECKED.with_borrow(|cache| {
        cache
            .as_ref()?
            .get(path)
            .map(|(old, digest)| &st == old && expected == digest)
    }) {
        return Ok(reuse);
    }
    let actual = recovery::digest(path)?;
    ensure!(stamp(path)? == st, "journal changed");
    let ok = actual == expected;
    CHECKED.with_borrow_mut(|cache| {
        if let Some(known) = cache {
            known.insert(path.into(), (st, actual));
        }
    });
    Ok(ok)
}

pub(crate) fn unchanged(db: &Connection, root: &Path, name: &str) -> Result<bool> {
    let Some(hash) = db
        .prepare_cached("SELECT sha FROM legacy WHERE path=?")?
        .query_row([name], |r| r.get::<_, String>(0))
        .optional()?
    else {
        return Ok(true);
    };
    let path = root.join(name);
    if path.ancestors().any(Path::is_symlink) || !path.is_file() {
        return Ok(false);
    }
    if matches!(
        name,
        "capture/capture-tasks.jsonl" | "capture/capture-turns.jsonl"
    ) {
        return journal_matches(&path, &hash);
    }
    Ok(recovery::digest(&path)? == hash)
}
pub(crate) fn root(db: &Connection) -> Option<PathBuf> {
    if let Some(dir) = db.path().and_then(|p| Path::new(p).parent()?.parent()) {
        return Some(dir.to_owned());
    }
    // Only the fully migrated read-only startup view creates this TEMP table.
    db.query_row("SELECT path FROM temp.preview_origin", [], |r| {
        r.get::<_, String>(0)
    })
    .ok()
    .map(PathBuf::from)
}
pub fn live(db: &Connection, id: &str) -> Result<bool> {
    if !valid(id) {
        return Ok(false);
    }
    let Some(dir) = root(db) else { return Ok(true) };
    let file = format!("capture/sources/{id}.json");
    let blocked = dir.join(format!("capture/sources/{id}.recall-blocked"));
    let purge = dir.join("obsidian-purged-ids.json");
    for f in [&blocked, &purge] {
        if f.ancestors().any(Path::is_symlink) {
            return Ok(false);
        }
    }
    if blocked.try_exists()? {
        return Ok(false);
    }
    if !db
        .prepare_cached("SELECT 1 FROM legacy WHERE path=?")?
        .exists([&file])?
    {
        return Ok(true);
    }
    // An explicitly restored SQLite archive is self-contained.
    if db
        .prepare_cached("SELECT 1 FROM meta WHERE k='portable'")?
        .exists([])?
    {
        return Ok(true);
    }
    if !unchanged(db, &dir, &file)? || !unchanged(db, &dir, &format!("{file}.gz"))? {
        return Ok(false);
    }
    for name in [
        "capture/capture-tasks.jsonl",
        "capture/capture-turns.jsonl",
        "obsidian-purged-ids.json",
        "recovery-revocations.json",
    ] {
        let path = dir.join(name);
        if path.try_exists()?
            && !db
                .prepare_cached("SELECT 1 FROM legacy WHERE path=?")?
                .exists([name])?
        {
            return Ok(false);
        }
        if !unchanged(db, &dir, name)? {
            return Ok(false);
        }
    }
    Ok(true)
}
pub fn allowed_report(root: &Path, v: &Value) -> Result<bool> {
    let file = root.join("recall-reports/invalidated-references.json");
    if file.ancestors().any(Path::is_symlink) {
        return Ok(false);
    }
    if !file.try_exists()? {
        return Ok(true);
    }
    let data = parse(fs::read_to_string(file)?)?;
    if !data["recordIds"].is_array() {
        return Ok(false);
    }
    for p in v["questions"].as_array().into_iter().flatten() {
        for h in p["injected"].as_array().into_iter().flatten() {
            if data["recordIds"].as_array().unwrap().contains(&h["id"]) {
                return Ok(false);
            }
            for k in ["recordRevisions", "recordThrough"] {
                for entry in data[k].as_array().into_iter().flatten() {
                    if h["id"] == entry["id"]
                        && (entry["revision"] == h["revision"]
                            || (k == "recordThrough"
                                && entry["revision"].as_i64() >= h["revision"].as_i64()
                                && entry["projectKey"] == h["projectKey"]))
                    {
                        return Ok(false);
                    }
                }
            }
            if let Some(ids) = data["sourceIds"].as_array() {
                if h["sourceRefs"]
                    .as_array()
                    .into_iter()
                    .flatten()
                    .any(|r| ids.contains(&r["sourceId"]))
                {
                    return Ok(false);
                }
            }
        }
    }
    Ok(true)
}
fn authorized(
    db: &Connection,
    key: &str,
    task: &str,
    source: &Value,
    grant: &Value,
) -> Result<Option<(Value, String)>> {
    let id = s(grant, "id");
    let Ok(row) = store::find(db, key, id) else {
        return Ok(None);
    };
    if row["revision"] != grant["revision"]
        || grant["hash"] != row["contentHash"]
        || row["status"] != "active"
        || row["captureTaskId"] != task
        || row["evidenceRole"] != "user"
        || row["quoted"] == true
        || !intent::valid_at(&row, None, false)
    {
        return Ok(None);
    }
    let Some(r) = row["sourceRefs"].as_array().and_then(|a| {
        a.iter().find(|r| {
            r["sourceId"] == source["id"]
                && r["from"] == grant["from"]
                && r["to"] == grant["to"]
                && r["sessionId"] == source["sessionId"]
                && r["messageId"] == source["messageId"]
                && r["role"] == "user"
                && r["sourceKind"] == "user"
        })
    }) else {
        return Ok(None);
    };
    let text = s(source, "text");
    let offset = |v: &Value| v.as_u64().and_then(|k| journal::offset(text, k));
    let Some((a, b)) = offset(&r["from"]).zip(offset(&r["to"])) else {
        return Ok(None);
    };
    let Some(quote) = text.get(a..b) else {
        return Ok(None);
    };
    if quote.is_empty() || capture::private(quote) || quote != r["excerpt"] {
        return Ok(None);
    }
    Ok(Some((row, quote.to_owned())))
}
pub fn original(db: &Connection, key: &str, q: &str) -> Result<Option<Value>> {
    let file = q.contains("文件") && q.contains("改") && q.contains("上次");
    let reason = q.contains("为什么") || q.contains("原因");
    if !file && !reason {
        return Ok(None);
    }
    let mut stmt=db.prepare_cached("SELECT id,sid,data FROM tasks WHERE scope=? AND state IN ('done','partial') AND json_array_length(data,'$.grants')>0")?;
    let mut items = stmt.query([key])?;
    let mut best = None;
    while let Some(r) = items.next()? {
        let task: String = r.get(0)?;
        let sid: String = r.get(1)?;
        let data = parse(r.get(2)?)?;
        for id in data["sourceIds"]
            .as_array()
            .into_iter()
            .flatten()
            .filter_map(Value::as_str)
        {
            if !live(db, id)? {
                continue;
            }
            let raw=db.prepare_cached("SELECT data FROM sources WHERE id=? AND scope=? AND sid=? AND NOT EXISTS(SELECT 1 FROM denied WHERE id=sources.id)")?.query_row([id,key,&sid],|r|r.get::<_,String>(0)).optional()?;
            let Some(raw) = raw else { continue };
            let source = parse(raw)?;
            if source["role"] != "user"
                || source["sourceKind"] != "user"
                || source["textHash"] != sha(s(&source, "text"))
                || capture::private(s(&source, "text"))
            {
                continue;
            }
            let mut grants = vec![];
            for g in data["grants"]
                .as_array()
                .into_iter()
                .flatten()
                .filter(|g| g["sourceId"] == id)
            {
                if let Some(proof) = authorized(db, key, &task, &source, g)? {
                    grants.push(proof)
                }
            }
            let subject = recall::subject(q);
            let words = search::grams(q);
            let related = |s: &str| {
                if !subject.is_empty() {
                    s.contains(&subject)
                } else {
                    search::grams(s)
                        .iter()
                        .filter(|g| {
                            words.contains(g)
                                && !["文件", "修改", "哪个", "为什么", "上次"].contains(&g.as_str())
                        })
                        .collect::<std::collections::HashSet<_>>()
                        .len()
                        >= 2
                }
            };
            if !grants.iter().any(|(_, quote)| related(quote)) {
                continue;
            }
            for (mut row, quote) in grants {
                if reason
                    && (!related(&quote)
                        || !["因为", "为了", "原因", "由于"]
                            .iter()
                            .any(|w| quote.contains(w)))
                {
                    continue;
                }
                if file
                    && (!quote.contains('/')
                        || !quote.contains('改')
                        || ["不要", "禁止", "不得", "不能", "别改", "不许", "不准"]
                            .iter()
                            .any(|w| quote.contains(w)))
                {
                    continue;
                }
                if best.as_ref().is_some_and(|v: &Value| v["content"] != quote) {
                    return Ok(None);
                }
                row["content"] = json!(quote);
                row["quoteOnly"] = json!(true);
                row["proofQuery"] = json!(q);
                best = Some(row)
            }
        }
    }
    Ok(best)
}

#[cfg(test)]
mod verification_tests {
    use super::*;

    #[test]
    fn a_changed_journal_invalidates_the_entire_read_even_with_same_size() -> Result<()> {
        let d = tempfile::tempdir()?;
        let path = d.path().join("tasks.jsonl");
        for width in [1, 31, 256, 8192, 1048576] {
            let initial = vec![b'a'; width];
            let expected = sha(&initial);
            fs::write(&path, &initial)?;
            let guard = Verification::begin();
            for _ in 0..128 {
                assert!(journal_matches(&path, &expected)?);
            }
            guard.validate()?;
            let mut changed = initial.clone();
            changed[width / 2] = b'b';
            fs::write(&path, &changed)?;
            assert!(guard.validate().is_err());
            drop(guard);
            let next = Verification::begin();
            assert!(!journal_matches(&path, &expected)?);
            assert!(journal_matches(&path, &sha(&changed))?);
            next.validate()?;
            fs::remove_file(&path)?;
            assert!(next.validate().is_err());
        }
        Ok(())
    }
}

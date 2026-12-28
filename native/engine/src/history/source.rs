//! Original passages have their own project-scoped authorization. An entry in
//! the extraction queue, or access to a source file alone, grants nothing.
use super::*;

pub(crate) fn source_id(id: &str) -> bool {
    id.len() == 28
        && id.starts_with("src_")
        && id[4..]
            .bytes()
            .all(|b| b.is_ascii_hexdigit() && !b.is_ascii_uppercase())
}
fn identity_matches(v: &Value) -> bool {
    let text = s(v, "text");
    let (kind, identity) = if !s(v, "messageId").is_empty() {
        ("message-id", s(v, "messageId").to_owned())
    } else if let Some(seq) = v["eventSeq"].as_i64() {
        ("event-seq", seq.to_string())
    } else if let Some(time) = v["eventTime"].as_i64() {
        ("event-time", time.to_string())
    } else {
        ("content-fallback", format!("user:{text}"))
    };
    let digest = sha([s(v, "sessionId"), "user", kind, &identity, text].join("\0"));
    s(v, "id")[4..] == digest[..24] && (v["identityKind"].is_null() || v["identityKind"] == kind)
}
fn read_regular(root: &Path, name: &str) -> Result<Vec<u8>> {
    let path = root.join(name);
    ensure!(
        !path.ancestors().any(Path::is_symlink) && path.is_file(),
        "non-regular source"
    );
    Ok(fs::read(path)?)
}
fn grant_path(key: &str, id: &str) -> String {
    format!("capture/recall-grants/{key}/{id}.json")
}
pub(super) fn read(db: &Connection, key: &str, id: &str, at: i64) -> Result<Option<Value>> {
    if !source_id(id)
        || !valid(key)
        || db
            .prepare_cached("SELECT 1 FROM denied WHERE id=?")?
            .exists([id])?
    {
        return Ok(None);
    }
    let Some(root) = provenance::root(db) else {
        return Ok(None);
    };
    let path = grant_path(key, id);
    let portable = db
        .prepare_cached("SELECT 1 FROM meta WHERE k='portable'")?
        .exists([])?;
    let native = db
        .prepare_cached("SELECT v FROM meta WHERE k=?")?
        .query_row([format!("local-grant:{key}:{id}")], |r| {
            r.get::<_, String>(0)
        })
        .optional()?;
    let local = native.is_some();
    let bytes = if let Some(grant) = native {
        grant.into_bytes()
    } else if portable {
        db.prepare_cached("SELECT content FROM legacy WHERE path=?")?
            .query_row([&path], |r| r.get::<_, Vec<u8>>(0))?
    } else {
        if !provenance::unchanged(db, &root, &path)? {
            return Ok(None);
        }
        read_regular(&root, &path)?
    };
    let grant: Value = serde_json::from_slice(&bytes)?;
    if grant["version"] != 1
        || grant["sourceId"] != id
        || grant["projectKey"] != key
        || !provenance::live(db, id)?
    {
        return Ok(None);
    }
    let cached = db
        .prepare_cached("SELECT data FROM sources WHERE id=? AND scope=?")?
        .query_row([id, key], |r| r.get::<_, String>(0))
        .optional()?;
    let mut v = if let Some(raw) = cached {
        parse(raw)?
    } else if !portable {
        // A grant and its matching source can arrive after the first migration.
        let name = format!("capture/sources/{id}.json");
        let mut meta: Value = serde_json::from_slice(&read_regular(&root, &name)?)?;
        if meta["compressed"] == true {
            let bin = read_regular(&root, &format!("{name}.gz"))?;
            let text = migration::source_text(&meta, &bin[..])?;
            meta["text"] = json!(text);
        }
        meta
    } else {
        return Ok(None);
    };
    let text = s(&v, "text");
    let event = v["eventTime"].as_i64().or(v["at"].as_i64()).unwrap_or(0);
    let sid = s(&v, "sessionId");
    if v["id"] != id
        || v["role"] != "user"
        || v["sourceKind"] != "user"
        || v["projectKey"] != key
        || sid.is_empty()
        || event <= 0
        || event > at
        || text.is_empty()
        || !passages::permitted(&v)
        || text.trim_start().starts_with(['>', '`'])
        || !identity_matches(&v)
    {
        return Ok(None);
    }
    let hash = sha(text);
    if grant["textHash"] != hash || (!v["textHash"].is_null() && v["textHash"] != hash) {
        return Ok(None);
    }
    let policy = dispatch::policy(db, key, sid)?;
    if policy["write"] != true
        || policy["writeFrom"]
            .as_i64()
            .is_some_and(|time| event <= time)
    {
        return Ok(None);
    }
    if !provenance::live(db, id)?
        || (!local && !portable && !provenance::unchanged(db, &root, &path)?)
    {
        return Ok(None);
    }
    v["textHash"] = json!(hash);
    v["remembered"] = json!(grant["remembered"] == true);
    Ok(Some(v))
}

pub(crate) fn verified_reference(db: &Connection, key: &str, r: &Value) -> bool {
    let Ok(Some(v)) = read(db, key, s(r, "sourceId"), now()) else {
        return false;
    };
    reference_matches(&v, r)
}
pub(super) fn reference_matches(v: &Value, r: &Value) -> bool {
    if v["id"] != r["sourceId"] {
        return false;
    }
    for k in ["sessionId", "messageId", "eventSeq"] {
        if !r[k].is_null() && r[k] != v[k] {
            return false;
        }
    }
    let (Some(start), Some(end)) = (r["from"].as_u64(), r["to"].as_u64()) else {
        return false;
    };
    let excerpt = s(r, "excerpt");
    !excerpt.is_empty()
        && end.checked_sub(start) == Some(excerpt.encode_utf16().count() as u64)
        && s(&v, "text")
            .encode_utf16()
            .skip(start as usize)
            .take((end - start) as usize)
            .eq(excerpt.encode_utf16())
}
pub(super) fn authorized(db: &Connection, key: &str, at: i64) -> Result<Vec<Value>> {
    if !valid(key) {
        return Ok(vec![]);
    }
    let Some(root) = provenance::root(db) else {
        return Ok(vec![]);
    };
    let prefix = format!("capture/recall-grants/{key}/");
    let local = format!("local-grant:{key}:");
    let mut ids = db
        .prepare_cached("SELECT k FROM meta WHERE k>=? AND k<? ORDER BY k")?
        .query_map([&local, &format!("{local}~")], |r| r.get::<_, String>(0))?
        .filter_map(|v| v.ok()?.strip_prefix(&local).map(str::to_owned))
        .collect::<Vec<_>>();
    if db
        .prepare_cached("SELECT 1 FROM meta WHERE k='portable'")?
        .exists([])?
    {
        let mut st =
            db.prepare_cached("SELECT path FROM legacy WHERE path>=? AND path<? ORDER BY path")?;
        for name in st.query_map([&prefix, &format!("{prefix}~")], |r| r.get::<_, String>(0))? {
            if let Some(id) = name?
                .strip_prefix(&prefix)
                .and_then(|v| v.strip_suffix(".json"))
            {
                ids.push(id.to_owned())
            }
        }
    } else {
        let dir = root.join(&prefix);
        if !dir.ancestors().any(Path::is_symlink) && dir.is_dir() {
            for entry in fs::read_dir(dir)? {
                if let Some(id) = entry?
                    .file_name()
                    .to_str()
                    .and_then(|n| n.strip_suffix(".json"))
                    .filter(|id| source_id(id))
                {
                    ids.push(id.to_owned())
                }
            }
        }
    }
    ids.sort();
    ids.dedup();
    let mut rows = Vec::new();
    for id in ids {
        if let Ok(Some(row)) = read(db, key, &id, at) {
            rows.push(row)
        }
    }
    Ok(rows)
}
pub(super) fn hit(v: &Value, from: usize, to: usize) -> Value {
    let text = s(v, "text");
    let excerpt = &text[from..to];
    let start = text[..from].encode_utf16().count();
    let end = start + excerpt.encode_utf16().count();
    let reference = json!({"sourceId":v["id"],"sessionId":v["sessionId"],"messageId":v["messageId"],"from":start,"to":end,"excerpt":excerpt,"role":"user","sourceKind":"user","eventTime":v["eventTime"],"at":v["at"],"timeZone":v["timeZone"]});
    json!({"id":format!("source:{}:{start}:{end}",s(v,"id")),"sourceHash":v["textHash"],"contentHash":sha(excerpt),
       "kind":"source","scope":"project","projectKey":v["projectKey"],"observedAt":v["at"],"revision":1,
       "sourceRefs":[reference],"verified":true,"selectedQuote":excerpt,"remembered":v["remembered"],
       "text":format!("- [原文] {}",excerpt.replace('<',"‹").replace('>',"›")),"provenance":"passage"})
}
pub(crate) fn current(db: &Connection, key: &str, h: &Value) -> bool {
    let r = &h["sourceRefs"][0];
    // The question's admission check used the DSH clock, possibly a
    // queued turn. Re-read the very same event under that admitted instant.
    // Host and worker wall clocks need not agree. Exact reference equality
    // below rejects changed dates, changed quotes and revoked grants.
    let Some(event) = r["eventTime"].as_i64().or_else(|| r["at"].as_i64()) else {
        return false;
    };
    let Ok(Some(v)) = read(db, key, s(r, "sourceId"), event) else {
        return false;
    };
    let raw = s(&v, "text");
    let offset = |n: &Value| {
        let mut left = n.as_u64()? as usize;
        for (i, c) in raw.char_indices() {
            if left == 0 {
                return Some(i);
            }
            left = left.checked_sub(c.len_utf16())?;
        }
        (left == 0).then_some(raw.len())
    };
    let (Some(lo), Some(hi)) = (offset(&r["from"]), offset(&r["to"])) else {
        return false;
    };
    if lo >= hi {
        return false;
    }
    let mut expected = hit(&v, lo, hi);
    if h["label"] == "observation-date" {
        let Some(projected) = super::interval::anchored::projection(expected, &v) else {
            return false;
        };
        expected = projected
    }
    if matches!(s(h, "label"), "bound" | "window" | "dependent-order") {
        let Some(rendered) = super::interval::order::projected(expected, &v, s(h, "label")) else {
            return false;
        };
        expected = rendered
    }
    if h["label"] == "original" {
        expected["text"] = json!(s(&expected, "text").replacen("- [原文] ", "- [Original] ", 1));
        expected["label"] = json!("original");
    }
    if h["verified"] == false {
        expected["verified"] = json!(false)
    }
    if h["verified"] == false
        && h["measure"] == "followers"
        && rx!(r"(?i)[\d,]+ followers\b").is_match(s(&expected, "selectedQuote"))
    {
        expected["measure"] = json!("followers")
    }
    if h["timeMeasureDisputed"] == true {
        expected["timeMeasureDisputed"] = json!(true)
    }
    if h["timeMeasureValues"].is_array() {
        let Some(values) = super::measure::verified_values(s(h, "selectedQuote")) else {
            return false;
        };
        expected["timeMeasureValues"] = values;
    }
    if let Some(second) = h.get("corroboration") {
        if second.get("corroboration").is_some()
            || second["sourceRefs"][0]["sessionId"] != r["sessionId"]
            || !current(db, key, second)
        {
            return false;
        }
        expected["sourceRefs"]
            .as_array_mut()
            .unwrap()
            .push(second["sourceRefs"][0].clone());
        expected["corroboration"] = second.clone()
    }
    &expected == h
}
/// The original source, not a transient sentence ID, is the unit of revocation.
/// Persist the barrier in the same transaction the regular remove API uses.
pub(crate) fn forget(db: &Connection, key: &str, request: &Value) -> Result<Value> {
    let id = s(request, "id");
    let mut pieces = id.split(':');
    ensure!(
        pieces.next() == Some("source")
            && s(request, "scope") == "project"
            && request["projectKey"] == key,
        "scope mismatch"
    );
    let sid = pieces.next().context("source id")?;
    let start = pieces.next().context("start")?.parse::<u64>()?;
    let end = pieces.next().context("end")?.parse::<u64>()?;
    ensure!(
        pieces.next().is_none()
            && start < end
            && (request["expectedRevision"].is_null() || request["expectedRevision"] == 1),
        "invalid passage revision"
    );
    let v = read(db, key, sid, now())?.context("revoked or missing source")?;
    let t = s(&v, "text");
    let a = journal::offset(t, start).context("start")?;
    let b = journal::offset(t, end).context("end")?;
    ensure!(hit(&v, a, b)["id"] == id, "invalid range");
    db.execute("INSERT INTO denied VALUES(?)", [sid])?;
    share::revoke_local(db, key, sid)?;
    // Reports with an invalidated excerpt must not reappear after a restart.
    db.execute(
        "DELETE FROM reports WHERE scope=? AND instr(data,?)>0",
        [key, sid],
    )?;
    Ok(json!({"ok":true,"id":id,"status":"deleted","scope":"project","projectKey":key}))
}
pub(crate) fn report_current(db: &Connection, key: &str, report: &Value) -> bool {
    report["questions"]
        .as_array()
        .into_iter()
        .flatten()
        .flat_map(|q| {
            q["injected"].as_array().into_iter().flatten().chain(
                q["hits"]
                    .as_array()
                    .into_iter()
                    .flatten()
                    .filter(|h| q["injected"].as_array().is_none_or(|a| !a.contains(h))),
            )
        })
        .all(|h| match s(h, "provenance") {
            "passage" => current(db, key, h),
            "original" => current(db, key, &h["original"]),
            "disputed-source" => read(db, key, s(&h["sourceRefs"][0], "sourceId"), i64::MAX)
                .ok()
                .flatten()
                .is_some_and(|v| v["textHash"] == h["sourceHash"]),
            _ => true,
        })
}

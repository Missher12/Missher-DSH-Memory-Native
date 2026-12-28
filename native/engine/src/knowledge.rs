use super::*;
pub(crate) mod graph;
pub(crate) mod interchange;
pub(crate) mod proof;
pub fn markdown(v: &Value) -> Result<String> {
    render_note(v, "")
}
fn render_note(v: &Value, raw: &str) -> Result<String> {
    let mut updates = json!({"dsh_knowledge":true});
    for key in [
        "memoryId",
        "memoryScope",
        "memoryProjectKey",
        "scope",
        "projectKey",
        "topic",
        "tags",
        "aliases",
        "quoted",
        "status",
        "validFrom",
        "validTo",
        "createdAt",
    ] {
        if let Some(value) = v.get(key) {
            updates[key] = value.clone()
        }
    }
    interchange::render(raw, &updates, s(v, "title"), s(v, "body"))
}
pub fn import(tx: &Connection) -> Result<()> {
    let mut stmt =
        tx.prepare("SELECT substr(path,11),content FROM legacy WHERE path GLOB 'knowledge/*.md'")?;
    let mut rows = stmt.query([])?;
    while let Some(r) = rows.next()? {
        let file: String = r.get(0)?;
        if file.contains(['/', '\\']) {
            continue;
        }
        let raw = std::str::from_utf8(r.get_ref(1)?.as_blob()?)?;
        let text = raw.replace("\r\n", "\n");
        let Some(mut note) = decode(tx, &file, &text)? else {
            continue;
        };
        // Follow external changes even when the mtime is restored. An
        // explicit panel edit detaches from a read-only V2 original.
        // This also runs in the temporary cold-start connection before
        // preview_origin is set. The same note must have the same authority.
        note["localMarkdownDigest"] = json!(sha(raw));
        let data = note.to_string();
        tx.execute(
            "INSERT INTO sync VALUES(?,?,?)",
            params![format!("knowledge:{file}"), sha(&data), data],
        )?;
    }
    Ok(())
}
fn header(text: &str) -> Option<(Value, &str)> {
    let Some((meta, body)) = text
        .strip_prefix("---\n")
        .and_then(|t| t.split_once("\n---\n"))
    else {
        return None;
    };
    Some((interchange::metadata(meta)?, body))
}
pub(crate) fn linked_project(text: &str) -> Option<String> {
    let (v, _) = header(text)?;
    if v["dsh_knowledge"] != true || v["scope"] != "project" || !valid(s(&v, "memoryId")) {
        return None;
    }
    let key = store::scope(&v).ok()?;
    valid(key).then(|| key.to_owned())
}
pub fn decode(tx: &Connection, file: &str, text: &str) -> Result<Option<Value>> {
    let Some((mut note, body)) = header(text) else {
        return Ok(None);
    };
    note.as_object_mut().unwrap().remove("localMarkdownDigest");
    if note["dsh_knowledge"] != true {
        return Ok(None);
    }
    let Ok(key) = store::scope(&note).map(str::to_owned) else {
        return Ok(None);
    };
    let standalone = note["memoryId"].is_null()
        && note["memoryScope"].is_null()
        && note["memoryProjectKey"].is_null();
    if !standalone {
        // Early notes supplied memoryId alone. Resolve that ID inside the
        // enclosing scope and derive the parent keys from the matched row.
        if !s(&note, "memoryId").is_empty()
            && note.get("memoryScope").is_none()
            && note.get("memoryProjectKey").is_none()
        {
            note["memoryScope"] = note["scope"].clone();
            note["memoryProjectKey"] = note["projectKey"].clone();
        }
        if note["memoryScope"] != note["scope"] || note["memoryProjectKey"] != note["projectKey"] {
            return Ok(None);
        }
        let Ok(row) = store::find(tx, &key, s(&note, "memoryId")) else {
            return Ok(None);
        };
        note["parentRevision"] = row["revision"].clone();
    } else {
        note["parentRevision"] = Value::Null
    }
    let (title, rest) = body.trim().split_once('\n').unwrap_or((body.trim(), ""));
    note["file"] = json!(file);

    note["mtimeMs"] = json!(now());
    note["updatedAt"] = note["mtimeMs"].clone();
    note["title"] = json!(title.trim());
    note["body"] = json!(rest.trim());
    if let Some(raw) = note["aliases"]
        .as_str()
        .and_then(|v| v.strip_prefix('['))
        .and_then(|v| v.strip_suffix(']'))
    {
        note["aliases"] = json!(
            raw.split(',')
                .map(str::trim)
                .filter(|v| !v.is_empty()
                    && v.len() <= 120
                    && !v.contains(['[', ']', '#', '{', '}']))
                .collect::<Vec<_>>()
        )
    }
    if !note["aliases"].is_array() {
        note["aliases"] = json!([])
    }
    Ok(Some(note))
}
pub fn visible(db: &Connection, v: &Value) -> Result<bool> {
    visible_at(db, v, None)
}
fn visible_at(db: &Connection, v: &Value, when: Option<i64>) -> Result<bool> {
    if when.is_none() && v["status"] == "superseded" {
        return Ok(false);
    }
    if !intent::valid_at(v, when, false) || !authorized(db, v)? {
        return Ok(false);
    }
    if let Some(id) = v["memoryId"].as_str() {
        let parent = store::find(db, store::scope(v)?, id)?;
        if parent["validFrom"].is_i64() || parent["validTo"].is_i64() {
            return Ok(intent::valid_at(&parent, when, false));
        }
    }
    Ok(true)
}
pub fn authorized(db: &Connection, v: &Value) -> Result<bool> {
    let key = store::scope(v)?;
    let id = s(v, "memoryId");
    let archived = v["status"] == "superseded"
        && matches!((v["validFrom"].as_i64(),v["validTo"].as_i64()),(Some(a),Some(b)) if a<b);
    if v["quoted"] == true
        || (!v["status"].is_null() && v["status"] != "active" && !archived)
        || ["validFrom", "validTo"]
            .iter()
            .any(|k| !v[*k].is_null() && !v[*k].is_i64())
    {
        return Ok(false);
    }
    if v["memoryId"].is_null() {
        return Ok(v["memoryScope"].is_null()
            && v["memoryProjectKey"].is_null()
            && v["dsh_knowledge"] == true);
    }
    if !db
        .prepare_cached(
            "SELECT 1 FROM revisions WHERE scope=? AND id=? AND head=1 AND status='active'",
        )?
        .exists([key, id])?
    {
        return Ok(false);
    }
    let parent = store::find(db, key, id)?;
    Ok(v["parentRevision"] == parent["revision"] && recall::evidence(db, &parent)?)
}
pub fn notes(db: &Connection) -> Result<Vec<Value>> {
    notes_at(db, None)
}
fn markdown_path(db: &Connection, v: &Value) -> Result<PathBuf> {
    let file = s(v, "file");
    ensure!(
        file.ends_with(".md") && !file.contains(['/', '\\']) && file.chars().count() <= 123,
        "invalid note path"
    );
    Ok(provenance::root(db)
        .context("missing library")?
        .join("knowledge")
        .join(file))
}
// The DB is authoritative for identity, scope and linkage. An edited
// Markdown body is re-read, and a changed parent, scope, symlink or
// withdrawn file invalidates the existing proof immediately.
fn refreshed(db: &Connection, v: Value) -> Result<Option<Value>> {
    if !v["localMarkdownDigest"].is_string() {
        return Ok(Some(v));
    }
    let path = markdown_path(db, &v)?;
    edited(db, v, path)
}
// Materialize Markdown in the disposable snapshot only. The backup,
// portable restore and legacy rollback must all see the same note body.
pub(crate) fn freeze_notes(source: &Connection, copy: &Connection) -> Result<()> {
    // A pending "remember my previous message" is transient client state,
    // not a user-authorized memory to expose after restoring a snapshot.
    copy.pragma_update(None, "secure_delete", true)?;
    let tx = copy.unchecked_transaction()?;
    tx.execute("DELETE FROM meta WHERE k GLOB 'hook-previous:*'", [])?;
    let mut changes = Vec::new();
    {
        let mut stmt=tx.prepare("SELECT path,data FROM sync WHERE path LIKE 'knowledge:%' AND json_extract(data,'$.localMarkdownDigest') IS NOT NULL")?;
        let mut rows = stmt.query([])?;
        while let Some(row) = rows.next()? {
            let key: String = row.get(0)?;
            let v = parse(row.get(1)?)?;
            // A locally revoked/deleted parent must not block restoring
            // unrelated notes. Preserve the identity as a tombstone only.
            if !s(&v, "memoryId").is_empty() {
                let parent = store::find(&tx, store::scope(&v)?, s(&v, "memoryId"));
                let withdrawn = match parent {
                    Ok(parent) => parent["status"] == "deleted" || !recall::evidence(&tx, &parent)?,
                    Err(_) => tx
                        .prepare_cached("SELECT 1 FROM meta WHERE k=?")?
                        .exists([format!("purge:{}", s(&v, "memoryId"))])?,
                };
                if withdrawn {
                    let mut tombstone = json!({"status":"deleted","dsh_knowledge":true});
                    for k in [
                        "file",
                        "scope",
                        "projectKey",
                        "memoryId",
                        "memoryScope",
                        "memoryProjectKey",
                        "parentRevision",
                    ] {
                        tombstone[k] = v[k].clone()
                    }
                    changes.push((key, tombstone.to_string()));
                    continue;
                }
            }
            let file = markdown_path(source, &v)?;
            let mut snapshot =
                edited(&tx, v, file)?.context("本地笔记已撤回或链接变更，未生成旧版副本")?;
            snapshot
                .as_object_mut()
                .context("invalid note")?
                .remove("localMarkdownDigest");
            changes.push((key, snapshot.to_string()));
        }
    }
    for mut v in untracked(source)? {
        let key = format!("knowledge:{}", s(&v, "file"));
        v.as_object_mut()
            .context("note")?
            .remove("localMarkdownDigest");
        let value = v.to_string();
        tx.execute(
            "INSERT INTO sync VALUES(?,?,?)",
            params![key, sha(&value), value],
        )?;
    }
    for (key, value) in changes {
        tx.execute(
            "UPDATE sync SET data=?,digest=? WHERE path=?",
            params![value, sha(&value), key],
        )?;
    }
    tx.commit()?;
    Ok(())
}
pub(super) fn same_binding(a: &Value, b: &Value) -> bool {
    [
        "scope",
        "projectKey",
        "memoryId",
        "memoryProjectKey",
        "memoryScope",
        "parentRevision",
        "validFrom",
        "validTo",
        "status",
        "quoted",
    ]
    .iter()
    .all(|k| a[*k] == b[*k])
}
fn edited(db: &Connection, v: Value, path: PathBuf) -> Result<Option<Value>> {
    let Ok(Some(raw)) = vault::read(&path) else {
        return Ok(None);
    };
    let digest = sha(&raw);
    if digest == v["localMarkdownDigest"] {
        return Ok(Some(v));
    }
    let Some(mut note) = decode(db, s(&v, "file"), &raw.replace("\r\n", "\n"))? else {
        return Ok(None);
    };
    if !same_binding(&v, &note) {
        return Ok(None);
    }
    if capture::private(s(&note, "title")) || capture::private(s(&note, "body")) {
        return Ok(None);
    }
    let modified = fs::metadata(&path)?
        .modified()?
        .duration_since(std::time::UNIX_EPOCH)?
        .as_millis() as u64;
    note["mtimeMs"] =
        json!(modified.max(v["mtimeMs"].as_u64().unwrap_or_default().saturating_add(1)));
    note["updatedAt"] = note["mtimeMs"].clone();
    note["localMarkdownDigest"] = json!(digest);
    Ok(Some(note))
}
// Import-style user files remain byte-for-byte unchanged when a note
// hasn't been edited by the panel. Never treat a changed scope as an edit.
pub(crate) fn export_markdown(db: &Connection, v: &Value) -> Result<String> {
    if v["localMarkdownDigest"].is_string() {
        let text = vault::read(&markdown_path(db, v)?)?.context("note removed")?;
        ensure!(
            sha(&text) == v["localMarkdownDigest"],
            "note changed during synchronization"
        );
        return Ok(text);
    }
    markdown(v)
}
pub(crate) fn any(db: &Connection) -> Result<bool> {
    if db
        .prepare_cached("SELECT 1 FROM sync WHERE path GLOB 'knowledge:*' LIMIT 1")?
        .exists([])?
    {
        return Ok(true);
    }
    Ok(provenance::root(db).is_some_and(|p| p.join("knowledge").is_dir()))
}
fn untracked(db: &Connection) -> Result<Vec<Value>> {
    let Some(root) = provenance::root(db) else {
        return Ok(vec![]);
    };
    let dir = root.join("knowledge");
    if !dir.is_dir() || dir.ancestors().any(Path::is_symlink) {
        return Ok(vec![]);
    }
    let mut stmt = db.prepare_cached("SELECT 1 FROM sync WHERE path=?")?;
    let mut extra = vec![];
    for entry in fs::read_dir(dir)? {
        let f = entry?;
        let Some(file) = f.file_name().to_str().map(str::to_string) else {
            continue;
        };
        if !file.ends_with(".md")
            || file.starts_with('.')
            || file.contains('\\')
            || file.chars().count() > 123
            || !f.file_type()?.is_file()
            || stmt.exists([format!("knowledge:{file}")])?
        {
            continue;
        }
        let Some(raw) = vault::read(&f.path())? else {
            continue;
        };
        let Some(mut note) = decode(db, &file, &raw.replace("\r\n", "\n"))? else {
            continue;
        };
        // Never discover new links implicitly. They need an explicit
        // sync with a matching active parent and its original scope.
        if !note["memoryId"].is_null()
            || capture::private(s(&note, "title"))
            || capture::private(s(&note, "body"))
            || !authorized(db, &note)?
        {
            continue;
        }
        note["localMarkdownDigest"] = json!(sha(&raw));
        note["mtimeMs"] = json!(
            f.metadata()?
                .modified()?
                .duration_since(std::time::UNIX_EPOCH)?
                .as_millis() as u64
        );
        note["updatedAt"] = note["mtimeMs"].clone();
        extra.push(note)
    }
    Ok(extra)
}
pub fn notes_at(db: &Connection, when: Option<i64>) -> Result<Vec<Value>> {
    let mut stmt =
        db.prepare("SELECT data FROM sync WHERE path LIKE 'knowledge:%' ORDER BY path")?;
    let mut rows = stmt.query([])?;
    let mut out = vec![];
    while let Some(r) = rows.next()? {
        let Some(v) = refreshed(db, parse(r.get(0)?)?)? else {
            continue;
        };
        if visible_at(db, &v, when)? {
            out.push(v)
        }
    }
    for note in untracked(db)? {
        if visible_at(db, &note, when)? {
            out.push(note)
        }
    }
    Ok(out)
}
pub fn record(v: &Value) -> Value {
    let mut note = v.clone();
    note["id"] = json!(format!("note:{}", s(v, "file")));
    note["revision"] = json!(sha(v.to_string()));
    note["kind"] = json!("knowledge");
    note["content"] = json!(format!("{}\n{}", s(v, "title"), s(v, "body")).trim());
    note
}
pub fn current(db: &Connection, v: &Value) -> Result<bool> {
    let Some(file) = s(v, "id").strip_prefix("note:") else {
        return Ok(false);
    };
    let raw = db
        .query_row(
            "SELECT data FROM sync WHERE path=?",
            [format!("knowledge:{file}")],
            |r| r.get::<_, String>(0),
        )
        .optional()?;
    let Some(raw) = raw else {
        return Ok(untracked(db)?.iter().any(|note| {
            note["file"] == file
                && sha(note.to_string()) == v["revision"]
                && store::scope(note).ok() == store::scope(v).ok()
                && visible_at(db, note, v["asOf"].as_i64()).unwrap_or(false)
        }));
    };
    let Some(note) = refreshed(db, parse(raw)?)? else {
        return Ok(false);
    };
    Ok(sha(note.to_string()) == v["revision"]
        && store::scope(&note)? == store::scope(v)?
        && visible_at(db, &note, v["asOf"].as_i64())?)
}
pub fn handle(
    db: &mut Connection,
    settings: &Value,
    m: &str,
    i: &Value,
    key: &str,
) -> Result<Value> {
    if m == "knowledgeList" {
        let items = notes(db)?;
        return Ok(
            json!({"notes":items,"total":items.len(),"folder":settings["obsidianFolder"],"vaultPath":settings["obsidianVaultPath"]}),
        );
    }
    if m == "knowledgeGraph" {
        return graph(db, i, key);
    }
    let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
    let id = s(i, "id");
    let file = if m == "knowledgePromote" {
        format!("{}.md", id)
    } else {
        s(i, "file").to_owned()
    };
    ensure!(
        file.ends_with(".md") && !file.contains(['/', '\\']) && file.len() < 480,
        "invalid file"
    );
    let path = format!("knowledge:{file}");
    if m == "knowledgePromote" {
        let row = store::find(&tx, key, id)?;
        ensure!(
            row["status"] == "active" && recall::evidence(&tx, &row)?,
            "关联记忆已撤权或无法核实"
        );
        let topic = row["topic"]
            .as_str()
            .filter(|s| !s.is_empty())
            .unwrap_or("未分类");
        let mut note = json!({"quoted":row["quoted"]==true,"status":"active","validFrom":row["validFrom"],"validTo":row["validTo"],"file":file,"memoryId":id,"memoryScope":row["scope"],"memoryProjectKey":row["projectKey"],"parentRevision":row["revision"],"scope":row["scope"],"projectKey":row["projectKey"],"title":row["content"],"topic":topic,"tags":row["tags"],"body":format!("## 关联\n\n- [[{topic}]]"),"mtimeMs":now(),"updatedAt":now(),"aliases":[]});
        let (title, rest) = interchange::split(s(&row, "content"));
        note["title"] = json!(title);
        if !rest.is_empty() {
            note["body"] = json!(format!("{rest}\n\n{}", s(&note, "body")))
        }
        let dest = markdown_path(&tx, &note)?;
        let dir = dest.parent().context("local notes")?;
        ensure!(
            !dir.ancestors().any(Path::is_symlink),
            "invalid local knowledge directory"
        );
        fs::create_dir_all(dir)?;
        let raw = markdown(&note)?;
        ensure!(
            !tx.prepare_cached("SELECT 1 FROM sync WHERE path=?")?
                .exists([&path])?,
            "note exists"
        );
        vault::replace(&dest, None, &raw)?;
        note["localMarkdownDigest"] = json!(sha(&raw));
        let data = note.to_string();
        tx.execute(
            "INSERT INTO sync VALUES(?,?,?)",
            params![path, sha(&data), data],
        )?;
        tx.commit()?;
        return Ok(json!({"ok":true,"id":id,"path":dest}));
    }
    let mut v = refreshed(
        &tx,
        parse(tx.query_row("SELECT data FROM sync WHERE path=?", [&path], |r| r.get(0))?)?,
    )?
    .context("knowledge changed")?;
    ensure!(visible(&tx, &v)?, "access denied");
    if m == "knowledgeNote" {
        return Ok(v);
    }
    if v["mtimeMs"] != i["expectedMtimeMs"] {
        return Ok(json!({"saved":false,"reason":"conflict","current":v}));
    }
    for key in ["scope", "projectKey"] {
        ensure!(
            i.get(key).is_none_or(|value| value == &v[key]),
            "scope mismatch"
        )
    }
    let old_topic = s(&v, "topic").to_owned();
    for key in ["title", "body", "topic", "tags", "aliases"] {
        if let Some(x) = i.get(key) {
            ensure!(
                if matches!(key, "tags" | "aliases") {
                    x.as_array().is_some_and(|a| a.iter().all(Value::is_string))
                } else {
                    x.is_string()
                },
                "invalid note"
            );
            v[key] = x.clone()
        }
    }
    if i.get("tags").is_some() {
        v["tags"] = json!(interchange::tags(&v["tags"]))
    }
    if i.get("topic").is_some() {
        v["body"] = json!(interchange::relink(
            s(&v, "body"),
            &old_topic,
            s(&v, "topic")
        ))
    }
    v["mtimeMs"] = json!(now().max(v["mtimeMs"].as_i64().context("invalid timestamp")? + 1));
    v["updatedAt"] = v["mtimeMs"].clone();
    if v["localMarkdownDigest"].is_string() {
        let file = markdown_path(&tx, &v)?;
        let current = vault::read(&file)?.context("note withdrawn")?;
        ensure!(sha(&current) == v["localMarkdownDigest"], "note changed");
        let updated = render_note(&v, &current.replace("\r\n", "\n"))?;
        if tx
            .prepare_cached("SELECT 1 FROM legacy WHERE path=?")?
            .exists([format!("knowledge:{}", s(&v, "file"))])?
        {
            v.as_object_mut().unwrap().remove("localMarkdownDigest");
        } else {
            vault::replace(&file, Some(&current), &updated)?;
            v["localMarkdownDigest"] = json!(sha(&updated));
        }
    }
    let data = v.to_string();
    tx.execute(
        "UPDATE sync SET digest=?,data=? WHERE path=?",
        params![sha(&data), data, path],
    )?;
    tx.commit()?;
    v["saved"] = json!(true);
    Ok(v)
}
pub(crate) fn graph(db: &Connection, i: &Value, key: &str) -> Result<Value> {
    let mut rows = vec![];
    for row in manage::records(db, key)? {
        if row["status"] == "active" && recall::evidence(db, &row)? {
            rows.push(row)
        }
    }
    let mut visible = vec![];
    for note in notes(db)? {
        if key.is_empty() || store::scope(&note)? == key {
            visible.push(note)
        }
    }
    let view = profile::derive(&rows, &json!({}));
    Ok(graph::build(
        &rows,
        &visible,
        view["traits"].as_array().map_or(&[], Vec::as_slice),
        i,
    ))
}

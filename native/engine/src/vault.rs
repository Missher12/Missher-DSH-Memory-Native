use super::*;
use std::io::Write;
pub(crate) fn directory(root: &Path, settings: &Value, i: &Value) -> Result<PathBuf> {
    let folder = i["folder"]
        .as_str()
        .unwrap_or_else(|| s(settings, "obsidianFolder"));
    config::validate("obsidianFolder", &json!(folder))?;
    let raw = i["vaultPath"]
        .as_str()
        .unwrap_or_else(|| s(settings, "obsidianVaultPath"));
    let vault = PathBuf::from(raw);
    ensure!(
        vault.is_absolute()
            && vault.is_dir()
            && vault.parent().is_some()
            && config::canonical(&vault)? == vault
            && (!vault.starts_with(root)
                || (vault.parent() == Some(root)
                    && matches!(
                        vault.file_name().and_then(|n| n.to_str()),
                        Some("vault" | "obsidian-vault")
                    )
                    && !vault.join(".memory3").try_exists()?
                    && !vault.join("meta.json").try_exists()?))
            && !root.starts_with(&vault),
        "请选择独立的笔记目录"
    );
    let dir = vault.join(folder);
    ensure!(
        !dir.ancestors().any(|p| p.is_symlink())
            && !dir
                .components()
                .any(|c| matches!(c, std::path::Component::ParentDir)),
        "invalid vault"
    );
    Ok(dir)
}
pub(crate) fn read(p: &Path) -> Result<Option<String>> {
    ensure!(
        !p.ancestors().any(|p| p.is_symlink()),
        "symbolic link denied"
    );
    if !p.try_exists()? {
        return Ok(None);
    }
    ensure!(p.is_file(), "non-file");
    Ok(Some(fs::read_to_string(p)?))
}
pub(crate) fn replace(path: &Path, expected: Option<&str>, text: &str) -> Result<()> {
    let folder = path.parent().context("vault")?;
    ensure!(
        !path.ancestors().any(Path::is_symlink),
        "symbolic link denied"
    );
    fs::create_dir_all(folder)?;
    let tmp = folder.join(format!(".{}.{}.tmp", std::process::id(), sha(text)));
    let mut f = fs::File::create_new(&tmp)?;
    let result = (|| -> Result<()> {
        f.write_all(text.as_bytes())?;
        f.sync_all()?;
        ensure!(read(path)?.as_deref() == expected, "笔记已变化，请重新检查");
        if expected.is_none() {
            fs::hard_link(&tmp, path)?;
        } else {
            fs::rename(&tmp, path)?;
        }
        store::sync_directory(folder)?;
        Ok(())
    })();
    if tmp.exists() {
        let _ = fs::remove_file(tmp);
    }
    result
}
pub(crate) mod exchange;
mod reading;
use exchange::markdown;
fn extract(text: &str) -> Result<(Value, &str)> {
    let input = text.strip_prefix('\u{feff}').unwrap_or(text);
    let raw = input
        .strip_prefix("---\n")
        .or_else(|| input.strip_prefix("---\r\n"))
        .context("not a memory note")?;
    let marker = history::rx!(r"(?m)^---\r?$")
        .find(raw)
        .context("invalid frontmatter")?;
    let body = &raw[marker.end()..];
    let out = knowledge::interchange::metadata(&raw[..marker.start()]).context("invalid note")?;
    ensure!(
        out["dsh_memory"] == true && valid(s(&out, "id")),
        "not a memory note"
    );
    Ok((out, body.trim()))
}
fn conflict(path: &Path, raw: &str, r: &Value) -> Value {
    let key = sha(path.to_string_lossy().as_bytes());
    let token = sha(format!("{key}:{raw}:{}", r["revision"]));
    json!({"key":key,"token":token,"id":r["id"],"projectKey":r["projectKey"],"file":path.file_name().unwrap().to_string_lossy(),"memory":r["content"],"vault":raw})
}
fn prior(db: &Connection, path: &str) -> Result<Option<(String, String)>> {
    Ok(db
        .query_row("SELECT digest,data FROM sync WHERE path=?", [path], |r| {
            Ok((r.get(0)?, r.get(1)?))
        })
        .optional()?)
}
fn track(db: &Connection, path: &str, content: &str, version: &str) -> Result<()> {
    db.execute(
        "INSERT OR REPLACE INTO sync VALUES(?,?,?)",
        params![path, sha(content), version],
    )?;
    Ok(())
}
fn apply_note(db: &Connection, row: &Value, previous: &str) -> Result<()> {
    let (header, body) = extract(previous)?;
    ensure!(
        header["id"] == row["id"]
            && store::scope(&header)? == store::scope(row)?
            && header["revision"] == row["revision"],
        "note identity conflict"
    );
    ensure!(
        !body.is_empty() && !capture::private(body),
        "invalid content"
    );
    let patch = json!({"content":norm(body),"topic":header["topic"],"tags":header["tags"],"status":"candidate"});
    operations::mutate(
        db,
        "update",
        store::scope(row)?,
        &json!({"id":row["id"],"expectedRevision":row["revision"],"patch":patch}),
    )?;
    Ok(())
}
impl Engine {
    pub fn vault(&mut self, m: &str, i: &Value) -> Result<Value> {
        let last = self
            .db
            .query_row("SELECT v FROM meta WHERE k='vault'", [], |r| {
                r.get::<_, String>(0)
            })
            .optional()?
            .map(parse)
            .transpose()?
            .unwrap_or(Value::Null);
        if m == "obsidianStatus" {
            return Ok(
                json!({"folder":self.settings["obsidianFolder"],"vaultPath":self.settings["obsidianVaultPath"],"lastSync":last,"automatic":{"enabled":self.settings["obsidianAutoSync"],"running":false,"watchersReady":false,"conflicts":last["conflicts"].as_array().cloned().unwrap_or_default()}}),
            );
        }
        let dir = directory(&self.root, &self.settings, i)?;
        let dry = i["dryRun"] == true;
        let resolve = m == "obsidianResolve";
        if resolve {
            ensure!(
                !s(i, "key").is_empty()
                    && !s(i, "token").is_empty()
                    && matches!(s(i, "side"), "memory" | "vault"),
                "无效的冲突处理请求"
            )
        }
        let mut conflicts = vec![];
        let (mut written, mut imported, mut skipped) = (0, 0, 0);
        let mut resolved = false;
        let mut preview = vec![];
        if m == "knowledgeSync" {
            let direction = s(i, "direction");
            ensure!(matches!(direction, "import" | "export"), "direction");
            let notes = knowledge::notes(&self.db)?;
            let folder = dir.join("knowledge");
            let mut total = notes.len();
            // The second pass handles edits to existing notes, including
            // authors' standalone files discovered outside the sync table.
            let local_files: std::collections::HashSet<_> =
                notes.iter().map(|note| s(note, "file")).collect();
            if direction == "import" && folder.try_exists()? {
                ensure!(
                    !folder.is_symlink() && folder.is_dir(),
                    "invalid knowledge directory"
                );
                for f in fs::read_dir(&folder)? {
                    let f = f?;
                    let file = f
                        .file_name()
                        .into_string()
                        .map_err(|_| anyhow::anyhow!("note path"))?;
                    if local_files.contains(file.as_str())
                        || !file.ends_with(".md")
                        || file.contains(['/', '\\'])
                        || file.chars().count() > 123
                    {
                        continue;
                    }
                    ensure!(f.file_type()?.is_file(), "not regular knowledge file");
                    let key = format!("knowledge:{file}");
                    let prior: Option<String> = self
                        .db
                        .query_row("SELECT data FROM sync WHERE path=?", [&key], |r| r.get(0))
                        .optional()?;
                    let previous = prior.as_ref().map(|t| parse(t.clone())).transpose()?;
                    if previous
                        .as_ref()
                        .is_some_and(|n| !n["localMarkdownDigest"].is_string())
                        || previous.is_some()
                            && self.root.join("knowledge").join(&file).try_exists()?
                    {
                        continue;
                    }
                    total += 1;
                    let file_path = f.path();
                    let text = read(&file_path)?
                        .context("missing note")?
                        .replace("\r\n", "\n");
                    if !dry
                        && let Some(project) = knowledge::linked_project(&text)
                        && self.permission(&project, "", "write")
                    {
                        migration::discover_appends(&mut self.db, &self.root, &project)?;
                    }
                    let tx = self
                        .db
                        .transaction_with_behavior(TransactionBehavior::Immediate)?;
                    let Some(mut note) = knowledge::decode(&tx, &file, &text)? else {
                        skipped += 1;
                        continue;
                    };
                    if let Some(old) = previous.as_ref() {
                        if !knowledge::same_binding(old, &note) || !knowledge::authorized(&tx, old)?
                        {
                            skipped += 1;
                            continue;
                        }
                        ensure!(
                            tx.query_row("SELECT data FROM sync WHERE path=?", [&key], |r| r
                                .get::<_, String>(
                                0
                            ))? == *prior.as_ref().unwrap(),
                            "concurrent note change"
                        );
                    }
                    if !knowledge::authorized(&tx, &note)?
                        || capture::private(s(&note, "title"))
                        || capture::private(s(&note, "body"))
                    {
                        skipped += 1;
                        continue;
                    }
                    if !dry {
                        // Only a brand new explicit note import may create a
                        // local companion. Never replace an existing legacy file.
                        let local = self.root.join("knowledge");
                        ensure!(
                            !local.ancestors().any(Path::is_symlink),
                            "invalid local notes"
                        );
                        fs::create_dir_all(&local)?;
                        let dest = local.join(&file);
                        if let Some(existing) = read(&dest)? {
                            if existing != text {
                                skipped += 1;
                                continue;
                            }
                        } else {
                            replace(&dest, None, &text)?;
                        }
                        note["localMarkdownDigest"] = json!(sha(&text));
                        let data = note.to_string();
                        if previous.is_some() {
                            tx.execute(
                                "UPDATE sync SET digest=?,data=? WHERE path=?",
                                params![sha(&data), data, key],
                            )?;
                        } else {
                            tx.execute(
                                "INSERT INTO sync VALUES(?,?,?)",
                                params![key, sha(&data), data],
                            )?;
                        }
                        track(
                            &tx,
                            file_path.to_str().context("path")?,
                            &text,
                            &note["mtimeMs"].to_string(),
                        )?;
                        tx.commit()?;
                    }
                    imported += 1;
                }
            }
            for v in notes {
                let target = folder.join(s(&v, "file"));
                let p = target.to_str().context("path")?;
                let raw = read(&target)?;
                if direction == "import" && raw.is_none() {
                    continue;
                }
                let before = prior(&self.db, p)?;
                let rendered = knowledge::export_markdown(&self.db, &v)?;
                if raw.as_ref() == Some(&rendered) {
                    skipped += 1;
                    continue;
                }
                let version = v["mtimeMs"].to_string();
                if direction == "export"
                    && raw
                        .as_ref()
                        .is_none_or(|r| before.as_ref().is_some_and(|b| b.0 == sha(r)))
                {
                    if !dry {
                        replace(&target, raw.as_deref(), &rendered)?;
                        track(&self.db, p, &rendered, &version)?
                    }
                    written += 1
                } else if direction == "import"
                    && !self
                        .db
                        .prepare_cached("SELECT 1 FROM legacy WHERE path=?")?
                        .exists([format!("knowledge/{}", s(&v, "file"))])?
                    && before.as_ref().is_some_and(|b| b.1 == version)
                    && raw.is_some()
                {
                    let text = raw.unwrap();
                    let (_, body) = text.split_once("\n---\n").context("invalid note")?;
                    let (title, body) = body.trim().split_once('\n').unwrap_or((body.trim(), ""));
                    if !dry {
                        let result = knowledge::handle(
                            &mut self.db,
                            &self.settings,
                            "knowledgeSave",
                            &json!({"title":title,"body":body.trim(),"file":v["file"],"expectedMtimeMs":v["mtimeMs"]}),
                            "",
                        )?;
                        ensure!(result["saved"] == true, "conflict");
                        track(&self.db, p, &text, &result["mtimeMs"].to_string())?
                    }
                    imported += 1;
                } else {
                    conflicts.push(json!({"file":v["file"]}))
                }
            }
            return Ok(
                json!({"dir":folder,"total":total,"direction":direction,"written":written,"imported":imported,"skipped":skipped,"conflicts":conflicts.len()}),
            );
        }
        let folder = dir.join("原始记录");
        let mut scanned = 0;
        for row in manage::records(&self.db, "")? {
            if !matches!(s(&row, "status"), "active" | "candidate")
                || !recall::evidence(&self.db, &row)?
            {
                continue;
            }
            scanned += 1;
            let file = folder.join(format!("{}.md", s(&row, "id")));
            let path = file.to_str().context("path")?;
            let existing = read(&file)?;
            let prior = prior(&self.db, path)?;
            let rendered = markdown(&row);
            let version = row["revision"].to_string();
            if existing.as_ref() == Some(&rendered) {
                skipped += 1;
                continue;
            }
            let edited = existing
                .as_ref()
                .is_some_and(|v| prior.as_ref().is_none_or(|p| sha(v) != p.0));
            let changed = prior.as_ref().is_none_or(|p| p.1 != version);
            let c = conflict(&file, existing.as_deref().unwrap_or(""), &row);
            let pick = if resolve && c["key"] == i["key"] {
                ensure!(
                    i["token"] == c["token"] && matches!(s(i, "side"), "memory" | "vault"),
                    "stale conflict"
                );
                resolved = true;
                s(i, "side")
            } else {
                ""
            };
            if resolve && pick.is_empty() {
                if edited && changed {
                    conflicts.push(c)
                }
                continue;
            }
            if edited && (changed || m == "obsidianExport") && pick.is_empty() {
                conflicts.push(c);
                continue;
            }
            if pick == "vault" || edited && pick.is_empty() && m != "obsidianExport" {
                let raw = existing.as_deref().context("missing note")?;
                let tx = self
                    .db
                    .transaction_with_behavior(TransactionBehavior::Immediate)?;
                if apply_note(&tx, &row, raw).is_err() {
                    conflicts.push(c);
                    continue;
                }
                if dry {
                    tx.rollback()?
                } else {
                    let updated = store::find(&tx, store::scope(&row)?, s(&row, "id"))?;
                    track(&tx, path, raw, &updated["revision"].to_string())?;
                    tx.commit()?;
                }
                preview.push(row["id"].clone());
                imported += 1;
            } else if (changed || pick == "memory") && m != "obsidianImport" {
                if !dry {
                    let tx = self
                        .db
                        .transaction_with_behavior(TransactionBehavior::Immediate)?;
                    ensure!(
                        store::find(&tx, store::scope(&row)?, s(&row, "id"))?["revision"]
                            == row["revision"],
                        "revision changed"
                    );
                    replace(&file, existing.as_deref(), &rendered)?;
                    track(&tx, path, &rendered, &version)?;
                    tx.commit()?;
                }
                written += 1;
            } else {
                skipped += 1
            }
        }
        ensure!(!resolve || resolved, "conflict no longer exists");
        let (reading_written, errors) = if !dry && m != "obsidianImport" {
            let name = i["folder"]
                .as_str()
                .unwrap_or_else(|| s(&self.settings, "obsidianFolder"));
            reading::sync(&mut self.db, &dir, name)?
        } else {
            (0, vec![])
        };
        let result = json!({"dir":dir,"mode":"full","readingWritten":reading_written,"purgedCopies":0,"movedSourceNotes":0,"errors":errors,"total":scanned,"scanned":scanned,"at":now(),"folder":dir,"written":written,"exported":written,"imported":imported,"updated":imported,"skipped":skipped,"conflicts":conflicts,"preview":preview,"dryRun":dry});
        if !dry {
            self.db.execute(
                "INSERT OR REPLACE INTO meta VALUES('vault',?)",
                [result.to_string()],
            )?;
        }
        Ok(result)
    }
}

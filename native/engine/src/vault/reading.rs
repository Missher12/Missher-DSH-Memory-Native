//! Generated reading pages are projections, never input to memory extraction.
//! Replace only the signed-off managed region. User content outside it
//! survives reorganization, edits inside it get an independently named copy.
use super::*;
use exchange::{decision, filename, iso, label, normal, page, project, topic};
use std::collections::{BTreeMap, BTreeSet};
const START: &str = "<!-- dsh-memory:reading:start -->";
const END: &str = "<!-- dsh-memory:reading:end -->";
const SUPPLEMENT: &str = "\n\n## 我的补充\n\n此处可自由记录。上方内容随同步整理；在上方直接修改的内容会另存为手动版本。\n";
const HOME: &str = "阅读/首页.md";
const ALL: &str = "阅读/全部项目.md";
const TYPES: &str = "阅读/按类型查看.md";
fn safe(t: &str) -> String {
    t.replace(START, "&lt;!-- dsh-memory:reading:start -->")
        .replace(END, "&lt;!-- dsh-memory:reading:end -->")
}
fn group(row: &Value, at: i64) -> &'static str {
    match s(row, "status") {
        "candidate" => "待确认",
        "archived" | "superseded" => "历史记录",
        "active" if row["quoted"] == true => "引用资料",
        "active" if row["validFrom"].as_i64().is_some_and(|t| t > at) => "尚未生效",
        "active" if row["validTo"].as_i64().is_some_and(|t| t <= at) => "历史记录",
        "active" if row["kind"] == "decision" => "决定与原因",
        "active" if row["kind"] == "episode" => "相关经历",
        "active" => "当前事实与偏好",
        _ => "历史记录",
    }
}
fn current(v: &Value, at: i64) -> bool {
    matches!(group(v, at), "决定与原因" | "相关经历" | "当前事实与偏好")
}
fn wiki(folder: &str, file: &str, title: &str) -> String {
    let target = file.strip_suffix(".md").unwrap_or(file);
    let title = safe(title).replace(['[', ']', '|', '#', '\n', '\r'], " ");
    format!("[[{folder}/{target}|{}]]", title.trim())
}
fn topic_path(scope: &str, name: &str) -> String {
    format!(
        "阅读/主题/{}",
        filename(name, &json!([scope, name]).to_string())
    )
}
fn aliases(rows: &[&Value], at: i64) -> BTreeMap<String, (String, String)> {
    let mut names: BTreeMap<String, usize> = BTreeMap::new();
    for r in rows {
        *names.entry(topic(s(r, "topic")).into()).or_default() += 1
    }
    let mut by_name = BTreeMap::new();
    for (name, n) in &names {
        let entry = by_name.entry(normal(name)).or_insert((name, n));
        if n > entry.1 || n == entry.1 && name.chars().count() < entry.0.chars().count() {
            *entry = (name, n)
        }
    }
    let mut claims: BTreeMap<String, BTreeMap<String, String>> = BTreeMap::new();
    for r in rows {
        if !current(r, at) {
            continue;
        }
        let text = s(r, "content");
        if !history::rx!(r"简称|又称|亦称|也称|别名|别称|英文名|原名|全称").is_match(text)
        {
            continue;
        }
        let name = topic(s(r, "topic"));
        if !text.contains(name) {
            continue;
        }
        for other in names.keys().filter(|x| text.contains(x.as_str())) {
            if let Some(v) = exchange::alias(text, name, other) {
                claims
                    .entry(s(&v, "alias").into())
                    .or_default()
                    .insert(s(&v, "canonical").into(), s(&v, "quote").into());
            }
        }
    }
    let mut merge = BTreeMap::new();
    for name in names.keys() {
        if let Some(targets) = claims.get(name) {
            if targets.len() == 1
                && let Some((target, quote)) = targets.first_key_value()
                && !claims.contains_key(target)
            {
                merge.insert(
                    name.clone(),
                    (
                        target.clone(),
                        format!("原文明确标注别名，“{}”", safe(quote)),
                    ),
                );
            }
        } else {
            let target = by_name[&normal(name)].0;
            if name != target && !claims.contains_key(target) {
                merge.insert(
                    name.clone(),
                    (
                        target.clone(),
                        "统一全半角、空白与英文大小写后名称相同".into(),
                    ),
                );
            }
        }
    }
    merge
}
fn build(folder: &str, rows: &[Value], notes: &[Value], at: i64) -> BTreeMap<String, String> {
    let mut pages = BTreeMap::new();
    let mut scopes: BTreeMap<&str, Vec<&Value>> = BTreeMap::new();
    for r in rows {
        let scope = if r["scope"] == "global" {
            "global"
        } else {
            s(r, "projectKey")
        };
        scopes.entry(scope).or_default().push(r);
    }
    for n in notes {
        scopes
            .entry(if n["scope"] == "global" {
                "global"
            } else {
                s(n, "projectKey")
            })
            .or_default();
    }
    let home = wiki(folder, HOME, "记忆首页");
    let mut all = format!("# 全部项目\n\n{home}\n");
    let mut types = format!("# 按类型查看\n\n{home}\n");
    let mut unnamed = String::new();
    let mut recent = vec![];
    for (scope, records) in scopes {
        let name = label(scope);
        let base = filename(&project(scope), scope);
        let project_file = format!("阅读/项目/{base}");
        let here = wiki(folder, &project_file, &name);
        let key = |r: &Value| r["updatedAt"].as_i64().unwrap_or_default();
        let last = records.iter().map(|v| key(v)).max().unwrap_or_default();
        let redirects = aliases(&records, at);
        let mut topics: BTreeMap<String, Vec<&Value>> = BTreeMap::new();
        let mut collections: BTreeMap<(&str, &str), Vec<String>> = BTreeMap::new();
        let mut files = BTreeMap::<String, Vec<&Value>>::new();
        let canonical = |t: &str| {
            redirects
                .get(topic(t))
                .map_or_else(|| topic(t).to_string(), |x| x.0.clone())
        };
        for r in &records {
            topics.entry(canonical(s(r, "topic"))).or_default().push(*r)
        }
        for n in notes {
            let source = if n["scope"] == "global" {
                "global"
            } else {
                s(n, "projectKey")
            };
            if source != scope {
                continue;
            }
            let t = canonical(s(n, "topic"));
            topics.entry(t.clone()).or_default();
            files.entry(t).or_default().push(n);
        }
        let mut links = vec![];
        let mut names = BTreeSet::new();
        for (title, items) in &topics {
            let path = topic_path(scope, title);
            let mut body = format!("# {}\n\n{home} · {here}\n\n", safe(title));
            for (alias, (target, reason)) in redirects.iter().filter(|(_, v)| &v.0 == title) {
                let link = wiki(folder, &path, target);
                body.push_str(&format!("原主题“{}”已合并。{reason}\n\n", safe(alias)));
                pages.insert(
                    topic_path(scope, alias),
                    format!("# {}\n\n已归并至 {link}。\n\n{reason}\n", safe(alias)),
                );
            }
            let mut groups = BTreeMap::<&str, Vec<String>>::new();
            for &row in items {
                let state = group(row, at);
                let file = format!("原始记录/{}.md", s(row, "id"));
                let line = format!(
                    "{}\n\n{} · {}\n\n",
                    safe(s(row, "content")),
                    wiki(folder, &file, "原记录"),
                    &iso(key(row))[..10]
                );
                groups.entry(state).or_default().push(line.clone());
                let category = match s(row, "kind") {
                    "decision" => "决策",
                    "preference" => "偏好",
                    "episode" => "经历",
                    _ => "知识库",
                };
                let section = if !current(row, at) {
                    state
                } else if category == "决策" {
                    decision(row)
                } else {
                    title
                };
                collections
                    .entry((category, section))
                    .or_default()
                    .push(line);
                names.insert(category);
            }
            for group in [
                "当前事实与偏好",
                "决定与原因",
                "相关经历",
                "尚未生效",
                "引用资料",
                "待确认",
                "历史记录",
            ] {
                if let Some(items) = groups.get(group) {
                    body.push_str(&format!("## {group}\n\n{}", items.concat()));
                }
            }
            if let Some(list) = files.get(title) {
                body.push_str("## 完整笔记\n\n");
                for n in list {
                    let link = wiki(
                        folder,
                        &format!("knowledge/{}", s(n, "file")),
                        s(n, "title"),
                    );
                    body.push_str(&format!("- {link}\n"));
                }
            }
            links.push(format!("- {}", wiki(folder, &path, title)));
            pages.insert(path, body);
        }
        let mut project_text = format!("# {name}\n\n{home}\n\n");
        for category in names {
            let path = format!("阅读/{category}/{base}");
            let mut body = format!("# {name} · {category}\n\n{home} · {here}\n\n");
            for ((_, subtitle), lines) in collections.iter().filter(|((c, _), _)| *c == category) {
                body.push_str(&format!("## {}\n\n{}", safe(subtitle), lines.concat()))
            }
            let link = wiki(folder, &path, category);
            types.push_str(&format!("\n- {name} · {link}"));
            project_text.push_str(&format!("{link} "));
            pages.insert(path, body);
        }
        project_text.push_str(&format!("\n\n## 主题\n\n{}\n", links.join("\n")));
        pages.insert(project_file, project_text);
        let reference = format!("\n- {here} · {} 个主题", topics.len());
        if name.starts_with("未命名工作区") {
            unnamed.push_str(&reference)
        } else {
            all.push_str(&reference);
            recent.push((std::cmp::Reverse(last), reference))
        }
    }
    if !unnamed.is_empty() {
        all.push_str(&format!("\n\n## 未命名工作区\n{unnamed}"))
    }
    recent.sort();
    let home = format!(
        "{} · {}\n\n## 近期项目\n{}",
        wiki(folder, ALL, "全部项目"),
        wiki(folder, TYPES, "按类型查看"),
        recent.into_iter().take(6).map(|v| v.1).collect::<String>()
    );
    pages.insert(HOME.into(), home);
    pages.insert(ALL.into(), all);
    pages.insert(TYPES.into(), types);
    pages
}
fn edit(
    folder: &str,
    path: &str,
    before: Option<&str>,
    generated: &str,
    digest: Option<&str>,
) -> Result<(String, Option<String>)> {
    let Some(before) = before else {
        return Ok((format!("{generated}{SUPPLEMENT}"), None));
    };
    let (a, b) = (
        before.find(START).context("同名个人笔记已保留")?,
        before.rfind(END).context("缺少整理区结尾")? + END.len(),
    );
    ensure!(
        a < b && before.matches(START).count() == 1 && before.matches(END).count() == 1,
        "整理区标记不完整"
    );
    let old = &before[a..b];
    if old == generated {
        return Ok((before.into(), None));
    }
    let prior = digest.context("已有同名个人笔记，已保留原文件")?;
    let mut after = format!("{}{}{}", &before[..a], generated, &before[b..]);
    if sha(old) == prior {
        return Ok((after, None));
    }
    let name = Path::new(path)
        .file_stem()
        .and_then(|v| v.to_str())
        .context("reading filename")?;
    let copy = format!("阅读/手动修改/{}", filename(name, before));
    after.push_str(&format!(
        "\n\n> 整理区的手动修改已保留。{}\n",
        wiki(folder, &copy, "查看手动版本")
    ));
    Ok((after, Some(copy)))
}
pub(super) fn sync(db: &mut Connection, dir: &Path, folder: &str) -> Result<(usize, Vec<Value>)> {
    let snapshot = db.transaction()?;
    let at = now();
    let mut rows = vec![];
    for r in manage::records(&snapshot, "")? {
        if !capture::private(s(&r, "content"))
            && recall::evidence(&snapshot, &r)?
            && valid(s(&r, "id"))
        {
            rows.push(r)
        }
    }
    let notes = knowledge::notes(&snapshot)?
        .into_iter()
        .filter(|n| dir.join("knowledge").join(s(n, "file")).is_file())
        .collect::<Vec<_>>();
    let mut pages = build(folder, &rows, &notes, at);
    let prefix = format!("reading:{}:", sha(dir.as_os_str().as_encoded_bytes()));
    let tracked = snapshot
        .prepare("SELECT path,digest FROM sync WHERE path>=? AND path<?")?
        .query_map(
            [&prefix, &format!("{};", prefix.trim_end_matches(':'))],
            |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?)),
        )?
        .collect::<rusqlite::Result<BTreeMap<_, _>>>()?;
    for k in tracked.keys() {
        let name = k.strip_prefix(&prefix).context("page outside workspace")?;
        ensure!(page(name), "invalid reading path");
        pages
            .entry(name.into())
            .or_insert_with(|| "# 已无可用来源\n\n该主题的来源已移除或重新归类。\n".into());
    }
    let generation: i64 = snapshot.query_row("PRAGMA data_version", [], |r| r.get(0))?;
    snapshot.commit()?;
    let mut written = 0;
    let mut errors = vec![];
    for (file, body) in pages {
        ensure!(page(&file), "invalid reading target");
        let path = dir.join(&file);
        let k = format!("{prefix}{file}");
        let generated = format!("{START}\n{body}\n{END}");
        let digest = sha(&generated);
        let result = (|| -> Result<()> {
            let prior = tracked.get(&k).map(String::as_str);
            let before = read(&path)?;
            let (after, copy) = edit(folder, &file, before.as_deref(), &generated, prior)?;
            if before.as_ref() == Some(&after) && prior == Some(&digest) {
                return Ok(());
            }
            let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
            let current: i64 = tx.query_row("PRAGMA data_version", [], |r| r.get(0))?;
            ensure!(current == generation, "整理期间记忆已变化，请重试");
            if let Some(name) = copy {
                let copy = dir.join(name);
                match read(&copy)? {
                    None => replace(&copy, None, before.as_deref().context("missing original")?)?,
                    Some(old) => ensure!(Some(old) == before, "手动版本文件冲突"),
                }
            }
            if before.as_ref() != Some(&after) {
                replace(&path, before.as_deref(), &after)?;
                written += 1
            }
            tx.execute(
                "INSERT OR REPLACE INTO sync VALUES(?,?,?)",
                params![k, digest, "reading"],
            )?;
            tx.commit()?;
            Ok(())
        })();
        if let Err(e) = result {
            errors.push(json!({"file":file,"message":e.to_string()}));
            if e.to_string().contains("整理期间") {
                break;
            }
        }
    }
    Ok((written, errors))
}

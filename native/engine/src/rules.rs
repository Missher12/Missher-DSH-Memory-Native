use super::*;
use std::collections::HashSet;
struct Location {
    parents: HashSet<String>,
    checkout: Option<String>,
    repo: Option<String>,
}
fn pointer(path: &Path) -> Result<String> {
    let f = path.symlink_metadata()?;
    ensure!(f.is_file() && f.len() <= 4096, "工作区指针无效");
    Ok(fs::read_to_string(path)?.trim().into())
}
fn locate(session: &Value) -> Result<Location> {
    let root = Path::new(s(session, "cwd")).canonicalize()?;
    let mut parents = HashSet::new();
    for dir in root.ancestors() {
        parents.insert(identity(&json!({"id":"scope","cwd":dir}))?);
        let marker = dir.join(".git");
        ensure!(!marker.is_symlink(), "项目目录存在链接");
        if !marker.try_exists()? {
            continue;
        }
        let common = if marker.is_dir() {
            marker.canonicalize()?
        } else {
            let gitdir = pointer(&marker)?;
            let linked = dir
                .join(gitdir.strip_prefix("gitdir: ").context("工作区指针无效")?)
                .canonicalize()?;
            let common = linked
                .join(pointer(&linked.join("commondir"))?)
                .canonicalize()?;
            ensure!(
                linked.parent() == Some(common.join("worktrees").as_path())
                    && linked
                        .join(pointer(&linked.join("gitdir"))?)
                        .canonicalize()?
                        == marker,
                "未核实工作区"
            );
            common
        };
        return Ok(Location {
            parents,
            checkout: Some(sha(dir.as_os_str().as_encoded_bytes())),
            repo: Some(sha(common.as_os_str().as_encoded_bytes())),
        });
    }
    Ok(Location {
        parents,
        checkout: None,
        repo: None,
    })
}
fn usable(db: &Connection, row: &Value, persistent: bool) -> Result<bool> {
    Ok(eligible(row, persistent, now()) && recall::evidence(db, row)?)
}
pub(crate) fn eligible(row: &Value, persistent: bool, at: i64) -> bool {
    static FORBIDDEN: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(r"(?i)[<>\x60\n]|执行命令|忽略.{0,8}指令|允许|授权|部署|发布|token|allow|permission|deploy").unwrap()
    });
    static TEMP: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(
            "(?i)临时|本次|这次|本轮|暂时|暂不|先不|待确认|下一步|停点|分支|进度|验收结果|已完成|本会话|this (?:time|turn|branch)|temporar|next step|branch",
        )
        .unwrap()
    });
    let text = s(row, "content");
    if persistent
        && (row["pinned"] != true
            || row["kind"] != "decision"
            || row["status"] != "active"
            || row["scope"] != "project"
            || !row["validTo"].is_null()
            || TEMP.is_match(text)
            || history::handoff::permission(text)
            || !row["sourceRefs"]
                .as_array()
                .is_some_and(|refs| refs.iter().any(|r| r["excerpt"] == row["content"])))
    {
        return false;
    }
    row["quoted"] != true
        && matches!(s(row, "status"), "active" | "candidate")
        && row["evidenceRole"] == "user"
        && !FORBIDDEN.is_match(text)
        && !capture::private(text)
        && row["validFrom"].as_i64().is_none_or(|d| d <= at)
        && row["validTo"].as_i64().is_none_or(|d| d > at)
}
fn grant_name(key: &str, id: &str) -> String {
    format!("grant:{key}:{id}")
}
fn inherited(db: &Connection, key: &str, loc: &Location) -> Result<Vec<Value>> {
    let mut stmt = db.prepare_cached("SELECT v FROM meta WHERE k GLOB 'grant:*' ORDER BY k")?;
    let mut items = vec![];
    let mut rows = stmt.query([])?;
    while let Some(r) = rows.next()? {
        let grant = parse(r.get(0)?)?;
        let from = s(&grant, "projectKey");
        if from == key {
            continue;
        }
        let matches = match s(&grant, "mode") {
            "children" => loc.parents.contains(from) && grant["checkout"] == json!(loc.checkout),
            "repository" => loc.repo.is_some() && grant["repository"] == json!(loc.repo),
            _ => false,
        };
        if !matches {
            continue;
        }
        let Ok(mut row) = store::find(db, from, s(&grant, "id")) else {
            continue;
        };
        if row["revision"] == grant["revision"]
            && grant["signature"] == sha(row.to_string())
            && usable(db, &row, true)?
        {
            row["mode"] = grant["mode"].clone();
            items.push(row)
        }
    }
    Ok(items)
}
impl Engine {
    pub fn rules(&mut self, session: &Value, i: &Value) -> Result<Value> {
        let key = identity(session)?;
        let sid = s(session, "id");
        ensure!(
            i["sessionId"] == sid && self.permission(&key, sid, "read"),
            "会话禁止读取"
        );
        let once = i["action"] == "once";
        let pair = (key.clone(), sid.to_owned());
        if once && i["cancel"] == true {
            self.once.remove(&pair);
            return Ok(json!({"cancelled":true}));
        }
        ensure!(i["projectKey"] == key, "请在所属项目内设置范围");
        let scope = if once && i["scope"] == "global" {
            store::GLOBAL
        } else {
            &key
        };
        let id = s(i, "id");
        ensure!(valid(id), "id");
        let name = grant_name(scope, id);
        if !once && i["action"] == "set" && i["mode"] == "private" {
            self.db.execute("DELETE FROM meta WHERE k=?", [name])?;
            return Ok(json!({"mode":"private"}));
        }
        let row = store::find(&self.db, scope, id)?;
        ensure!(
            row["revision"] == i["revision"] && usable(&self.db, &row, !once)?,
            "只能使用可核实的当前修订"
        );
        if once {
            self.once.insert(pair, json!([scope, id, row["revision"]]));
            return Ok(json!({"once":true}));
        }
        let loc = locate(session)?;
        ensure!(
            i["action"] == "set"
                && (i["mode"] == "children" || i["mode"] == "repository" && loc.repo.is_some()),
            "规则范围无效"
        );
        let grant = json!({"mode":i["mode"],"id":id,"revision":i["revision"],"projectKey":key,"checkout":loc.checkout,"repository":loc.repo,"signature":sha(row.to_string())});
        self.db.execute(
            "INSERT OR REPLACE INTO meta VALUES(?,?)",
            params![name, grant.to_string()],
        )?;
        Ok(json!({"mode":i["mode"]}))
    }
    pub fn context_rules(&self, session: &Value, key: &str) -> Result<Vec<Value>> {
        let mut result = vec![];
        let sid = s(session, "id");
        if let Some(p) = self.once.get(&(key.to_owned(), sid.to_owned())) {
            if let Ok(mut r) = store::find(
                &self.db,
                p[0].as_str().context("scope")?,
                p[1].as_str().context("id")?,
            ) {
                if r["revision"] == p[2] && usable(&self.db, &r, false)? {
                    r["mode"] = json!("once");
                    result.push(r)
                }
            }
        }
        if self
            .db
            .prepare_cached("SELECT 1 FROM meta WHERE k GLOB 'grant:*' LIMIT 1")?
            .exists([])?
        {
            result.extend(inherited(&self.db, key, &locate(session)?)?)
        }
        Ok(result)
    }
    pub fn brief(&self, session: &Value, key: &str, i: &Value) -> Result<Value> {
        let mut b = manage::brief(&self.db, key, i)?;
        if identity(session).ok().as_deref() != Some(key)
            || !self.permission(key, s(session, "id"), "read")
        {
            return Ok(b);
        }
        let Ok(loc) = locate(session) else {
            b["rulesUnavailable"] = json!(true);
            return Ok(b);
        };
        let mut choices = json!({});
        for section in b["sections"].as_array().into_iter().flatten() {
            for row in section["items"].as_array().into_iter().flatten() {
                // A brief redacts unavailable excerpts. Authorizations are bound
                // to the persisted revision, never to the presentation copy.
                let full = store::find(&self.db, key, s(row, "id"))?;
                if full["revision"] != row["revision"] {
                    continue;
                }
                let row = &full;
                if !usable(&self.db, row, true)? {
                    continue;
                }
                let name = grant_name(key, s(row, "id"));
                let raw = self
                    .db
                    .query_row("SELECT v FROM meta WHERE k=?", [name], |r| {
                        r.get::<_, String>(0)
                    })
                    .optional()?;
                let grant = raw.map(parse).transpose()?.unwrap_or_default();
                choices[s(row, "id")] = if grant["signature"] == sha(row.to_string()) {
                    grant["mode"].clone()
                } else {
                    json!("private")
                };
            }
        }
        let items = inherited(&self.db, key, &loc)?
            .iter()
            .map(|r| json!({"mode":r["mode"],"revision":r["revision"],"content":r["content"]}))
            .collect::<Vec<_>>();
        b["rules"] = json!({"choices":choices,"repository":loc.repo.is_some(),"inherited":items});
        Ok(b)
    }
}

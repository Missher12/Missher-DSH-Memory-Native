//! V2 Obsidian exchange. Paths inside the state file are always POSIX,
//! even when the client's workspace path uses Windows separators.
use super::*;
use history::rx;
use unicode_normalization::UnicodeNormalization;
pub(super) fn page(t: &str) -> bool {
    rx!(r"^阅读/(?:(?:首页|全部项目|按类型查看)\.md|(?:主题|项目|决策|知识库|偏好|经历)/[^/\\]+\.md)$").is_match(t)
}
pub(super) fn filename(name: &str, key: &str) -> String {
    let label = rx!(r"[\[\]|#\r\n]").replace_all(name, " ");
    let mut units = 0;
    let title = label
        .trim()
        .chars()
        .take_while(|c| {
            units += c.len_utf16();
            units <= 72
        })
        .collect::<String>();
    let title = if title.is_empty() {
        "未命名"
    } else {
        &title
    };
    format!(
        "{}-{}.md",
        rx!(r#"[<>:"/\\?*\x00-\x1f]"#).replace_all(title, "-"),
        &sha(key)[..8]
    )
}
pub(super) fn project(key: &str) -> String {
    match key {
        "global" => "全局".into(),
        "unbound" => "未指定范围".into(),
        _ => rx!(r"(?i)-[a-f0-9]{10,16}$").replace(key, "").to_string(),
    }
}
pub(super) fn label(key: &str) -> String {
    if rx!(r"(?i)^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}(?:-[a-f0-9]{10,16})?$").is_match(key)
    {
        return format!("未命名工作区 · {}", &sha(key)[..6]);
    }
    project(key)
}
pub(super) fn topic(t: &str) -> &str {
    if t.trim().is_empty() {
        "未分类"
    } else {
        t.trim()
    }
}
pub(super) fn normal(t: &str) -> String {
    topic(t)
        .nfkc()
        .filter(|c| !c.is_whitespace())
        .flat_map(char::to_lowercase)
        .collect()
}
pub(super) fn decision(row: &Value) -> &'static str {
    let tags = row["tags"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(Value::as_str)
        .collect::<Vec<_>>()
        .join(" ");
    for text in [s(row, "topic"), &tags, s(row, "content")] {
        for (name, pattern) in [
            (
                "版本与发布",
                rx!(r"(?i)发布|发版|版本(?:号|规划|管理)|release|changelog|上\s*git|上线节奏"),
            ),
            (
                "部署与运维",
                rx!(r"(?i)部署|运维|容器|服务器|备份|恢复|监控|服务启动|docker|nginx|kubernetes"),
            ),
            (
                "数据与安全",
                rx!(
                    r"(?i)隐私|权限|脱敏|数据(?:保留|隔离|格式|迁移|清理)|迁移数据|凭据|认证|加密|安全|schema"
                ),
            ),
            (
                "产品与体验",
                rx!(r"(?i)界面|交互|排版|设置页|易用|导航|文案|显示|用户体验|ui\b|ux\b"),
            ),
            (
                "架构与实现",
                rx!(r"(?i)架构|性能|并发|实现|接口|索引|缓存|重构|依赖|算法|模块|api\b"),
            ),
            (
                "协作与流程",
                rx!(r"协作|分工|验收|审查|流程|沟通|排期|责任|自动化|合并规则"),
            ),
        ] {
            if pattern.is_match(text) {
                return name;
            }
        }
    }
    "其他决策"
}
pub(super) fn alias(t: &str, left: &str, right: &str) -> Option<Value> {
    if left == right || topic(left) == "未分类" || topic(right) == "未分类" {
        return None;
    }
    let marker = "(以下简称|简称|又称|亦称|也称|别名|别称|英文名|原名|全称)";
    let adjacent = |c: char| c.is_alphanumeric() || c == '_';
    for style in 0..3 {
        for (l, r) in [(left, right), (right, left)] {
            let a = regex::escape(l);
            let b = regex::escape(r);
            let p = match style {
                0 => format!(r"{a}\s*[（(]\s*{marker}\s*[:：]?\s*{b}\s*[）)]"),
                1 => format!(r"{a}\s*{marker}\s*[:：]?\s*{b}"),
                _ => format!(r"{a}\s*是\s*{b}\s*的\s*(?:简称|别名|英文名)"),
            };
            for m in Regex::new(&p).ok()?.captures_iter(t) {
                let range = m.get(0)?;
                if t[..range.start()].chars().next_back().is_some_and(adjacent)
                    || style == 1 && t[range.end()..].chars().next().is_some_and(adjacent)
                {
                    continue;
                }
                let (canonical, alias) =
                    if style == 2 || m.get(1).is_some_and(|v| v.as_str() == "全称") {
                        (r, l)
                    } else {
                        (l, r)
                    };
                return Some(
                    json!({"alias":alias,"canonical":canonical,"quote":norm(range.as_str()).chars().take(180).collect::<String>()}),
                );
            }
        }
    }
    None
}
pub(super) fn iso(stamp: i64) -> String {
    chrono::DateTime::from_timestamp_millis(stamp)
        .unwrap_or_default()
        .to_rfc3339_opts(chrono::SecondsFormat::Millis, true)
}
fn scalar(r: &Value, k: &str) -> String {
    if let Some(n) = r[k].as_f64() {
        n.to_string()
    } else {
        "0.5".into()
    }
}
pub(super) fn markdown(r: &Value) -> String {
    let id = s(r, "id");
    let created = r["createdAt"].as_i64().unwrap_or_else(now);
    let updated = r["updatedAt"].as_i64().unwrap_or(created);
    let unquoted = |t: &str| {
        if valid(t) && !matches!(t, "null" | "true" | "false") && t.parse::<f64>().is_err() {
            t.to_string()
        } else {
            json!(t).to_string()
        }
    };
    let project = r["projectKey"]
        .as_str()
        .map(unquoted)
        .unwrap_or_else(|| "null".into());
    let ident = if id.starts_with("mem_") && valid(id) {
        id.to_owned()
    } else {
        r["id"].to_string()
    };
    format!(
        "---\ndsh_memory: true\nid: {ident}\nkind: {}\nscope: {}\nprojectKey: {project}\nstatus: {}\ntopic: {}\ntags: {}\nconfidence: {}\nimportance: {}\nrevision: {}\ncreatedAt: {}\nupdatedAt: {}\n---\n\n{}\n",
        unquoted(s(r, "kind")),
        unquoted(s(r, "scope")),
        unquoted(s(r, "status")),
        r["topic"],
        if r["tags"].is_array() {
            r["tags"].clone()
        } else {
            json!([])
        },
        scalar(r, "confidence"),
        scalar(r, "importance"),
        r["revision"].as_i64().unwrap_or(1),
        iso(created),
        iso(updated),
        s(r, "content")
    )
}
pub(crate) fn request(i: &Value) -> Result<Value> {
    let t = s(i, "text");
    let r = &i["row"];
    Ok(match s(i, "action") {
        "markdown" => json!(markdown(r)),
        "semantic" => json!(
            json!([
                r["kind"],
                r["scope"],
                r["projectKey"],
                r["content"],
                r["topic"],
                r["tags"],
                r["confidence"],
                r["importance"],
                r["status"]
            ])
            .to_string()
        ),
        "page" => json!(page(t)),
        "path" => {
            let dir = s(i, "base").replace('\\', "/");
            let path = t.replace('\\', "/");
            let relative = path
                .strip_prefix(&format!("{}/", dir.trim_end_matches('/')))
                .context("outside vault")?;
            ensure!(recovery::manifest::relative(relative), "outside vault");
            json!(relative)
        }
        "folder" => json!(recovery::manifest::relative(&t.replace('\\', "/")) && !t.contains(':')),
        "filename" => json!(filename(t, s(i, "key"))),
        "decision" => json!(decision(r)),
        "project" => json!(project(t)),
        "label" => json!(label(t)),
        "normalize" => json!(normal(t)),
        "alias" => json!(alias(t, s(i, "left"), s(i, "right"))),
        _ => bail!("unknown note operation"),
    })
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn path_key_rejects_escapes_and_matches_cross_platform() {
        for n in 1..30 {
            let base = "C:\\vault\\memory";
            let key = format!("阅读/主题/{n}.md");
            for sep in ['/', '\\'] {
                let input = json!({"action":"path","base":base,"text":format!("{base}{sep}{}",key.replace('/',&sep.to_string()))});
                assert_eq!(request(&input).unwrap(), key);
                assert!(request(&json!({"action":"path","base":base,"text":format!("{base}{sep}..{sep}file.md")})).is_err());
            }
        }
    }
}

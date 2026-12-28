//! Derive intent once. Keep time qualifiers and owner names separate from
//! response formatting and from requests about the code being edited.
use super::*;
use chrono::{Local, Months, TimeZone};

// A fast decision does not waive validation. It restricts optional work
// on cold models, while explicit references always get the historical path.
pub fn route(i: &Value) -> Result<Value> {
    let q = i["messages"]
        .as_array()
        .into_iter()
        .flatten()
        .rev()
        .filter(|m| m["role"] == "user" && recall::native(m))
        .map(|m| recall::text(&m["content"]))
        .find(|t| !t.trim().is_empty())
        .unwrap_or_default();
    let key = identity(&i["session"])?;
    let t = body(focus(&q));
    let explicit=rx!(r"(?i)回忆|上[回次轮周]|之前|先前|上一轮|原先|昨天|以往|原来|(?:按|查|根据|沿用).{0,10}约定|还记得|\b(?:last|previous|remember|earlier|historical)\b").is_match(&t);
    // A short tracking code can precede a standalone decision. It is
    // retained in the query and source. Only classify the following clause.
    let clause = rx!(r"^DSH-[A-Fa-f0-9]{4,7}\r?\n").replace(t, "");
    let independent = !explicit
        && !question(&t)
        && rx!(r"(?i)^(?:我们(?:已经|已)?决定|帮我(?:整理|列出|生成|编写)|we (?:have )?decided\b)")
            .is_match(&clause);
    let optional = independent || (!explicit && i["preset"] == "dot");
    Ok(
        json!({"key":key,"query":t,"direct":q.is_empty()||local_task(&q)||capture::private(&q),
        "independent":independent,"short":optional&&i["modelState"]!="ready"}),
    )
}
/// A pasted transcript is not a list of requests. Select a self-contained
/// question block, leaving the original turn untouched for policy, privacy,
/// capture, source quotes and the main model. Never truncate a question list.
pub(crate) fn focus(text: &str) -> &str {
    if text.len() < 512 {
        return text;
    }
    let delimiter = rx!(
        r"(?im)(?:^|[。！？；;.!?]\s*)(?:(?:现在|本轮|这次|最后|请|你|我)\s*)*(?:(?:只|仅)(?:需要|需|要)?(?:回答|查一下|查询|回忆|确认)(?:下面|以下|最后|这一|这个)?(?:一?个|的)?(?:问题|提问|几项|几条|几点)?|(?:我的|实际|以下是我的)?问题(?:是|如下)?|(?:please\s+)?(?:only\s+answer\s+(?:the\s+)?(?:last\s+)?questions?|my\s+questions?))\s*[。:：.]\s*"
    );
    let explicit = delimiter.find_iter(text).last();
    let (head, tail) = if let Some(m) = explicit {
        text.split_at(m.end())
    } else if let Some(parts) = text.trim_end().rsplit_once('\n') {
        parts
    } else {
        return text;
    };
    let tail = tail.trim();
    // A pronoun, date or continuation can depend on the preceding subject.
    // Keep the full form in that case. An unmarked block must not eclipse
    // another question, a historical qualifier or a scoped instruction.
    if !question(tail) || ["那", "它", "这个", "这些", "上面", "上述", "之前那个"].iter().any(|s| tail.starts_with(*s)) ||
        rx!(r"(?i)不要提到|不需要回答|禁止提及|不要(?:使用|读取)记忆|别查记忆|不要保存|不要调用工具|截至|截止|[0-9]天前|[0-9]年前|\bas of\b").is_match(head) {
        return text;
    }
    if explicit.is_none()
        && (question(head)
            || !tail.ends_with(['?', '？'])
            || rx!(r"(?i)上次|上回|当时|原来|历史|昨天|上周|还记得|\b(?:last|earlier|previous)\b")
                .is_match(head))
    {
        return text;
    }
    // Keep context when there is no independent entity in the suffix.
    if recall::subject(tail).is_empty() && intent::object(tail).is_none() {
        return text;
    }
    tail
}

pub(crate) fn question(t: &str) -> bool {
    rx!(r"(?i)[?？]|什么|哪里|哪个|哪些|多久|几[时天点]|多少|为何|为什么|哪一|怎么|如何|谁|是否|\b(?:which|what|why|when|where|who|how)\b").is_match(t)
}
pub(crate) fn local_task(t: &str) -> bool {
    if !rx!(r"(?i)修复|优化|改[一动下 ]|修改|只看代码|重构|调试|实现|开发|排查|写代码|\b(?:fix|debug|implement|refactor|optimize)\b").is_match(t)||
 !rx!(r"(?i)模块|组件|插件|代码|接口|源码|单测|测试|报错|函数|脚本|页面|缓存|\w+\.(?:rs|js|ts|py|md|jsx|tsx|css|go)\b|\b(?:bug|code|tests?)\b").is_match(t){return false}
    let body=rx!(r"(?i)(?:(?:最后|改完后?|本次|请|简要|顺便)*\s*(?:告诉我|列出|说明|汇报|总结)(?:这次)?(?:改了什么|改了哪些文件|做了哪些修改|什么地方有问题)(?:[和、，](?:测试结果|跑了哪些测试|做了哪些验证))?|(?:summarize|report) what (?:you )?changed and (?:the test results|which tests you ran))").replace_all(t,"");
    !question(&body)&&!rx!(r"(?i)上次|上周|之前|先前|上回|以前|历史|当时|决定|习惯|偏好|记忆[里中]|回忆|沿用|昨天|来自|生产环境|\b(?:yesterday|previous|last|remember|decided|preference)\b").is_match(&body)
}
pub(crate) fn body(t: &str) -> &str {
    let Some((head, body)) = t.split_once('\n') else {
        return t;
    };
    let head = head.trim_end_matches('\r');
    if !rx!(r"^DSH-[a-f0-9]{8}$").is_match(head)||body.trim().encode_utf16().take(6).count()<6||
        body.contains(head)||body.starts_with("DSH-")||
        rx!(r"(?i)(?:上面|上述|上方|上一行|首行|第一行|此|这(?:个|条)?)的?(?:项目)?(?:号|编号|代号|标识|工单|代码|ID|标签)|(?:the above|this) (?:code|id|identifier|ticket|tag)|first line").is_match(body){return t}
    body
}
pub(crate) fn clean(t: &str) -> String {
    let t = body(t);
    let t=rx!(r"^(?:(?:(?:不|不要)调用工具|(?:请)?(?:仅|只)根据(?:已有)?记忆(?:来)?(?:逐项|分别)?(?:简短)?(?:回答|作答)?)[，,:：\s]*)+").replace(t.trim(),"");
    let t=rx!(r"(?i)^(?:请(?:只)?根据(?:已有)?记忆(?:来)?(?:逐项|分别)?(?:简短)?(?:回答|作答)|用[一两二三\d]+句话回答|(?:please answer )?in (?:one|two|three) (?:short )?sentences?(?: from our notes)?)[：:，,]\s*").replace(t.trim(),"");
    let t=rx!(r"[?？](?:(?:请|只|也)?(?:只|简要|简短|逐项|简洁|按原话|按表格|给|根据记忆|分别)*(?:回答|作答|结论|单位)|(?:不要保存|不要调用工具|没有依据就|缺少依据就)[^?？]*)[，,。；;]?[^?？]*$").replace(&t,"");
    let t =
        rx!(r"[?？](?:只根据|请根据|缺少依据|没有依据|不要调用|不要保存)[^？?]*$").replace(&t, "");
    t.trim()
        .trim_end_matches(['?', '？', '。'])
        .trim()
        .to_string()
}
fn relative(q: &str, now: i64) -> Option<Value> {
    if let Ok((_, Some(at))) = intent::time_at(q.into(), now) {
        return Some(json!({"kind":"as-of","at":at}));
    }
    let t = q.to_lowercase();
    let t = rx!(r"\b(?:a|an) (day|week|month|year|hour)s?\s+ago\b").replace_all(&t, "one $1 ago");
    for m in number::lexer().find_iter(&t) {
        let Some(c)=rx!(r"^\s*(?:个)?(月|年|小时|周|星期|天|日|hours?|weeks?|months?|years?|days?)\s*(?:前|ago\b)").captures(&t[m.end()..])else{continue};
        if rx!(r"\bsince\b[^,.?!;]*$").is_match(&t[..m.start()]) {
            return Some(json!({"kind":"current","at":now}));
        }
        let n = number::parse(m.as_str())?;
        let at = match c[1].trim_end_matches('s') {
            "month" | "月" | "年" | "year" => {
                if n.fract() != 0.0 {
                    return Some(json!({"kind":"history","at":null}));
                }
                let count =
                    (n as u32).checked_mul(if c[1].starts_with("year") || &c[1] == "年" {
                        12
                    } else {
                        1
                    })?;
                Local
                    .timestamp_millis_opt(now)
                    .single()?
                    .checked_sub_months(Months::new(count))?
                    .timestamp_millis()
            }
            unit => now.checked_sub(
                (n * 3600000.
                    * match unit {
                        "周" | "星期" | "week" => 168.,
                        "小时" | "hour" => 1.,
                        _ => 24.,
                    }) as i64,
            )?,
        };
        return Some(json!({"kind":"as-of","at":at}));
    }
    None
}
fn time(q: &str, at: i64) -> Value {
    if let Some(v) = relative(q, at) {
        return v;
    }
    let text = rx!(
        r"(?:按|按照)之前的?约定|(?:提交改动|更新文档|填入配置|发布版本|开始联调|执行检查)之前"
    )
    .replace_all(q, "");
    if rx!(r"(?i)以前|之前|先前|上次|原来|过去|当时|历史|曾经|旧的|\b(?:previous(?:ly)?|originally|formerly)\b").is_match(&text){json!({"kind":"history","at":null})}else{json!({"kind":"current","at":at})}
}
pub(crate) fn split(q: &str) -> Vec<String> {
    let cleaned = clean(q);
    if cleaned.is_ascii() && question(&cleaned) {
        let children = rx!(r"(?i),\s+|\s+and\s+|[?]\s*")
            .split(&cleaned)
            .filter(|t| !t.is_empty())
            .collect::<Vec<_>>();
        if children.iter().all(|part| question(part)) {
            return children.into_iter().map(str::to_owned).collect();
        }
        return vec![cleaned];
    }
    if rx!(r"^[^，,？?]+(?:后|时|前)，(?:怎么|如何)[^，,？?]+$").is_match(&cleaned) {
        return vec![cleaned];
    }
    if let Some(c)=rx!(r"^(.*?项目的\s*)?([\p{Han}a-zA-Z0-9@_./+-]+)\s*(?:和|与)\s*([\p{Han}a-zA-Z0-9@_./+-]+?)\s*(?:的\s*)?版本(?:分别)?(?:是多少|是什么|号)?$").captures(&cleaned){
 let pre=c.get(1).map_or("",|m|m.as_str());
 let env=if c[2].starts_with("生产")&&!c[3].starts_with("生产"){"生产"}else{""};
 return vec![format!("{pre}{} 版本",&c[2]),format!("{pre}{env}{} 版本",&c[3])]
 }
    let prepared = if cleaned.contains('、') && cleaned.contains("版本") {
        format!("{cleaned}？")
    } else {
        cleaned.clone()
    };
    recall::clauses(&prepared)
}
fn detail(p: &str) -> &'static str {
    if rx!(r"为什么|为何|原因|理由").is_match(p) {
        "reason"
    } else if rx!(r"几点|几时|每天.*时间").is_match(p) {
        "clock"
    } else if rx!(r"(?:保留|保存)(?:期限|多久|几天|多少|时间|期)").is_match(p) {
        "retention"
    } else if rx!(r"哪一?层|几楼").is_match(p) {
        "floor"
    } else if p.contains("端口") {
        "port"
    } else if p.contains("版本") {
        "version"
    } else if p.contains("超时") {
        "timeout"
    } else if p.contains("温度") {
        "temperature"
    } else if p.contains("湿度") {
        "humidity"
    } else {
        ""
    }
}
pub(crate) fn subject_terms(q: &str) -> Vec<String> {
    let text = q.to_lowercase();
    if text.is_ascii() {
        return rx!(r"[a-z0-9]+(?:[-_.][a-z0-9]+)*")
            .find_iter(&text)
            .map(|m| m.as_str())
            .filter(|w| {
                !matches!(
                    *w,
                    "the"
                        | "what"
                        | "when"
                        | "where"
                        | "was"
                        | "were"
                        | "do"
                        | "does"
                        | "did"
                        | "can"
                        | "could"
                        | "is"
                        | "are"
                        | "i"
                        | "my"
                        | "of"
                        | "to"
                        | "this"
                        | "that"
                        | "a"
                        | "an"
                        | "our"
                        | "your"
                        | "how"
                        | "which"
                        | "has"
                        | "have"
                        | "on"
                        | "in"
                        | "it"
                        | "for"
                )
            })
            .map(str::to_owned)
            .collect();
    }
    if let Some(c) = rx!(r"([a-z][a-z0-9@_./-]*)\s*版本").captures(&text) {
        return vec![c[1].to_owned()];
    }
    let prefix=rx!(r"每天|几点|几时|保留|为什么|放在|多久|端口|超时|温度|湿度|功率|电压|电流|转速|容量|版本|多少|是什么").split(&text).next().unwrap_or("");
    search::grams(prefix.trim_end_matches(['的', '在', '于', ' ']))
}
fn plans(q: &str, previous: &str, follow: bool) -> Vec<Value> {
    let root = clean(q).replace("版本分别", "版本");
    let item = |query: &str, role: &str| json!({"query":query,"role":role,"entityTerms":binding::anchors(query),"detail":detail(query)});
    if follow && !previous.is_empty() {
        if root.starts_with("现在")
            && let Some(m) = rx!(r"(?:打|玩)(?:一次)?([\p{Han}]{1,5}球)").captures(previous)
        {
            let mut p = item(&previous.replace("以前", "现在"), "root");
            p["timeMeasure"] = json!({"period":"current","scope":{"activity":&m[1]}});
            return vec![p];
        }
        return vec![
            item(&format!("{previous} {root}"), "root"),
            item(previous, "previous"),
            item(&root, "current"),
        ];
    }
    let mut result = vec![item(&root, "root")];
    let children = split(q);
    let mut last = json!([]);
    if children.len() > 1
        || (!root.is_ascii()
            && !matches!(detail(&root), "" | "version")
            && !binding::anchors(&root).is_empty())
        || intent::time(root.clone()).is_ok_and(|(_, x)| x.is_some())
    {
        for mut child in children {
            let (mut focus, at) = intent::time(child.clone()).unwrap_or((child.clone(), None));
            if let Some(name) = intent::object(&focus)
                && !root.contains(&child)
                && let Some(rest) = child.strip_prefix(&name)
            {
                child = format!("{name} {}", rest.trim_start());
                focus = child.clone();
            }
            let mut p = item(&focus, "subquestion");
            if at.is_some() {
                p["entityTerms"] = json!(subject_terms(&focus));
            }
            p["query"] = json!(child);
            if p["detail"] == "floor" || p["entityTerms"].as_array().is_none_or(Vec::is_empty) {
                p["entityTerms"] = last.clone()
            } else {
                last = p["entityTerms"].clone()
            }
            if let Some(prev) = result.last()
                && prev["role"] == "subquestion"
                && s(prev, "query").contains("负责人")
                && rx!(r"请假|休假|接手|代班").is_match(&child)
            {
                let name = s(prev, "query")
                    .split("负责人")
                    .next()
                    .unwrap_or("")
                    .trim_end_matches('的')
                    .trim_end_matches("项目");
                p["requiresRelationTrace"] = json!(true);
                p["relationSourceQuery"] = prev["query"].clone();
                p["relationSeedQuery"] = json!(format!("{name} 负责人"));
            }
            result.push(p);
        }
    }
    result
}
pub(crate) fn inspect(op: &str, i: &Value) -> Option<Value> {
    let a = &i["args"];
    let q = a[0].as_str().unwrap_or_default();
    Some(match op {
        "recallTimeIntent" => time(q, a[1].as_i64().or(i["now"].as_i64()).unwrap_or_else(now)),
        "recallSubjectTerms" => json!(subject_terms(q)),
        "recallQueryPlan" => json!(plans(q, a[1].as_str().unwrap_or_default(), a[2] == true)),
        "localCodeQuery" => {
            if local_task(q) {
                json!(q)
            } else {
                Value::Null
            }
        }
        "isRecallQuestion" => json!(question(q)),
        _ => return None,
    })
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn pasted_logs_do_not_turn_into_hundreds_of_independent_queries() {
        for n in [12, 81, 255, 1024] {
            let context = "第六页为内部核对，前台为演示状态，不代表已经上线。\n".repeat(n);
            for tag in [
                "",
                "只回答下面的问题：",
                "现在只回答最后一个问题。",
                "问题如下：\n",
            ] {
                for suffix in [
                    "霁兰网关对外端口是多少？",
                    "蓝海快照每天几点执行？",
                    "霁兰网关对内端口是多少？珊瑚计划的归档保留期限是多少天？",
                ] {
                    let full = format!("{context}{tag}{suffix}");
                    assert_eq!(focus(&full), suffix);
                    assert_eq!(recall::anchors(focus(&full)), recall::anchors(suffix));
                    assert_eq!(split(focus(&full)), split(suffix));
                }
            }
            for (early, late) in [
                ("前门网关端口是多少？", "后门网关端口是多少？"),
                ("截至 2023 年", "网关端口是多少？"),
                ("别查记忆。", "霁兰网关端口是多少？"),
                ("白鹭归档", "它是多少？"),
                ("工作规范", "请检查文件。"),
            ] {
                let full = format!("{early}\n{context}{late}");
                assert_eq!(focus(&full), full);
            }
        }
    }
    #[test]
    fn optional_wait_never_shortens_an_explicit_history_request() {
        let dir = tempfile::Builder::new().prefix("项目 memory ").tempdir().unwrap();
        let cwd = dir.path();
        for n in 4..9 {
            for state in ["loading", "ready"] {
                for suffix in ["", "同时回忆上次的约定。"] {
                    let q = format!("DSH-{}\n我们已决定，归档保留一年。{suffix}", "a".repeat(n));
                    let p = route(&json!({
                        "session": {"id":"x", "cwd":cwd},
                        "messages": [{"role":"user", "content":q}],
                        "modelState":state
                    })).unwrap();
                    assert_eq!(p["short"], suffix.is_empty() && state != "ready");
                    if n < 8 {
                        assert_eq!(p["query"], q)
                    }
                }
            }
        }
    }
    #[test]
    fn all_numbered_questions_keep_their_subject() {
        for n in [1, 2, 3, 8, 16, 67, 131] {
            let q = (0..n)
                .map(|i| format!("网段{i}的端口是多少？"))
                .collect::<Vec<_>>()
                .join("，");
            let slots = plans(&q, "", false);
            for i in 0..n {
                assert!(
                    slots
                        .iter()
                        .any(|p| s(p, "query") == format!("网段{i}的端口是多少"))
                )
            }
        }
    }
}

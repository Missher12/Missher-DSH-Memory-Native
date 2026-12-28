//! A task identity and the requested mode must be explicit in one event.
//! A present-day default cannot answer a question about a past task.
use super::*;
#[derive(Debug)]
enum Task<'a> {
    Identity {
        topic: &'a str,
        key: &'a str,
        field: &'a str,
    },
    Issues {
        topic: &'a str,
        count: Option<&'a str>,
    },
    Ambiguous,
}
impl<'a> Task<'a> {
    fn new(first: &'a str, second: &'a str) -> Option<Self> {
        let text = first
            .trim_end_matches(['?', '？', '。'])
            .trim_end_matches("是什么");
        let prefix = rx!(r"^(?:上一次|上次|上回|那次|之前|此前|以前)(?:(?:这个|该|本)项目的?)?")
            .find(text)?;
        let name = &text[prefix.end()..];
        if let Some(c) =
            rx!(r"^([\p{L}\d_-]{2,32}(?:任务|作业|实验|测试|演练|发布))的?(代号|编号|标识|名称)$")
                .captures(name)
        {
            if second.is_empty() {
                return None;
            }
            let Some(f)=rx!(r"^当时(?:我们)?(?:是)?(?:用|选|使用|采用|选用|选择)?(?:了|的)?(?:是)?(?:什么|哪种|哪个|哪套)?(模式|工具|方案|策略|模型|分支|环境)[？?。]?$").captures(second) else{return Some(Self::Ambiguous)};
            return Some(Self::Identity {
                topic: c.get(1)?.as_str(),
                key: c.get(2)?.as_str(),
                field: f.get(1)?.as_str(),
            });
        }
        if second.is_empty()&&let Some(c)=rx!(r"^([\p{L}\d_-]{2,32}?)的(?:([一二两三四五六七八九十\d]+)个|哪些)?(?:缺陷|故障|问题|错误|异常|漏洞)$").captures(name){
 return Some(Self::Issues{topic:c.get(1)?.as_str(),count:c.get(2).map(|m|m.as_str())})
 }
        None
    }
    fn topic(&self) -> &str {
        match self {
            Self::Identity { topic, .. } | Self::Issues { topic, .. } => topic,
            _ => "",
        }
    }
    fn row<'b>(&self, rows: &'b [Value], project: &str, at: i64) -> Option<&'b Value> {
        let mut hit = None;
        let topic = self.topic();
        if topic.is_empty() {
            return None;
        }
        for row in rows {
            let t = s(row, "content");
            if row["scope"] != "project" || row["projectKey"] != project || !t.contains(topic) {
                continue;
            }
            if row["status"] == "superseded" {
                return None;
            }
            if row["status"] != "active"
                || row["validTo"].as_i64().is_some_and(|x| x <= at)
                || row["validFrom"].as_i64().is_some_and(|x| x > at)
                || capture::private(t)
                || unsure(t)
            {
                continue;
            }
            match self {
                Self::Identity { key, field, .. } => {
                    if !t.contains(key) {
                        continue;
                    }
                    if rx!(r"未定|未知|待定|待确认|未确定|没有|未用|拒绝|例如|后改|更改|改为|尚未|[?？]").is_match(t){return None}
                    let m=rx!(r"^(?:本次|这次|当次|此次)?([\p{L}\d_-]+?(?:任务|作业|实验|测试|演练|发布))的?(代号|编号|标识|名称)(?:为|是|[：:])\s*[\p{L}\d_-]+[，,]\s*(?:当时)?(模式|工具|方案|策略|模型|分支|环境)(?:为|是|用|[：:])\s*[\p{L}\d_-]+[。.！!]*$").captures(t.trim())?;
                    if &m[1] != topic || &m[2] != *key || &m[3] != *field {
                        return None;
                    }
                }
                Self::Issues { count, .. } => {
                    if row["kind"] != "episode"
                        || count.is_some_and(|n| !t.contains(&format!("{n}个")))
                        || rx!(r"未知|待查|待定|待确认|未确定|可能|尚未").is_match(t)
                        || !rx!(
                            r"(?:缺陷|故障|根因|错误|异常|漏洞).{0,12}(?:为|是|[：:])[^。！？]{3,}"
                        )
                        .is_match(t)
                    {
                        continue;
                    }
                }
                Self::Ambiguous => return None,
            }
            if hit.is_some() {
                return None;
            }
            hit = Some(row)
        }
        hit
    }
}

pub(crate) fn coding(q: &str) -> bool {
    (q.contains("组件") || q.contains("插件") || q.contains("模块"))
        && planning::local_task(q)
        && rx!(
            r"(?:修复|重构|修改|优化|开发|调整)(?:一下)?[\p{Han}a-zA-Z\d_-]{2,30}(?:模块|组件|插件)"
        )
        .is_match(q)
}
// A speed/mode directive is common to many independent jobs. It is only
// supplementary evidence for an event with exactly the same work subject.
pub(crate) fn coding_anchors(q: &str) -> Vec<String> {
    if !coding(q) {
        return vec![];
    }
    rx!(r"(?:修复|重构|修改|优化|开发|调整)(?:一下)?([\p{Han}a-zA-Z\d_-]{2,30}?)(模块|组件|插件)")
        .captures_iter(q)
        .map(|m| m[1].to_owned())
        .collect()
}
pub(super) fn coding_evidence(
    db: &Connection,
    key: &str,
    q: &str,
    at: i64,
) -> Result<Option<Vec<Value>>> {
    if !coding(q) {
        return Ok(None);
    }
    let mut out = vec![];
    let mut used = std::collections::HashSet::new();
    for m in rx!(
        r"(?:修复|重构|修改|优化|开发|调整)(?:一下)?([\p{Han}a-zA-Z\d_-]{2,30}?)(模块|组件|插件)"
    )
    .captures_iter(q)
    {
        let topic = &m[1];
        let named = format!("{topic}{}", &m[2]);
        let mut policies = vec![];
        let mut events = vec![];
        for row in binding::live(db, key, topic, at)? {
            let t = s(&row, "content");
            if unsure(t) {
                continue;
            }
            if row["pinned"]==true&&matches!(s(&row,"kind"),"decision"|"rule"|"preference")&&binding::object_in(t,&named){
 policies.push(row)
 }else if let Some(c)=rx!(r"^(?:本次|此次)?([\p{Han}a-zA-Z\d_-]{2,30}?)(?:修复|重构|开发|调整|优化|修改)任务(?:代号|编号|名称|标识).{1,64}[，,]模式(?:为|是|[：:])\s*([\p{L}\d_-]+模式)").captures(t)
 && &c[1]==topic&&q.contains(&c[2]){events.push(row)}
        }
        if events.len() == 1 {
            policies.extend(events)
        }
        let hits = policies
            .iter()
            .filter(|v| used.insert((v["projectKey"].clone(), v["id"].clone())))
            .map(binding::record_hit)
            .collect();
        out.push(slot(&named, hits))
    }
    Ok(Some(out))
}

pub(super) fn lookup(db: &Connection, key: &str, q: &str, at: i64) -> Result<Option<Vec<Value>>> {
    if !q.starts_with(['上', '那', '之', '此', '以']) {
        return Ok(None);
    }
    let parts = planning::split(q);
    if parts.len() > 2 || parts.is_empty() {
        return Ok(None);
    }
    let Some(task) = Task::new(&parts[0], parts.get(1).map_or("", String::as_str)) else {
        return Ok(None);
    };
    let mut records = vec![];
    if !task.topic().is_empty() {
        let mut stmt=db.prepare_cached("SELECT body FROM revisions WHERE head=1 AND scope=?1 AND status IN ('active','superseded') AND instr(json_extract(body,'$.content'),?2)>0")?;
        let mut rows = stmt.query([key, task.topic()])?;
        while let Some(row) = rows.next()? {
            let v = parse(row.get(0)?)?;
            if recall::evidence(db, &v)? {
                records.push(v)
            }
        }
    }
    let h = task.row(&records, key, at).map(binding::record_hit);
    Ok(Some(
        parts
            .iter()
            .map(|p| {
                let mut item = slot(p, h.iter().cloned().collect());
                item["pastWork"] = json!(true);
                item
            })
            .collect(),
    ))
}
pub(crate) fn inspect(op: &str, i: &Value) -> Option<Value> {
    if op != "resolvePastWork" {
        return None;
    }
    let outcome = (|| {
        let plan = i["slots"].as_array()?;
        if plan.len() > 2 || plan.iter().any(|p| p["timeIntent"]["kind"] == "as-of") {
            return None;
        }
        let task = Task::new(s(plan.first()?, "query"), s(&i["slots"][1], "query"))?;
        let record = task.row(
            i["records"].as_array()?,
            s(i, "projectKey"),
            i["now"].as_i64()?,
        )?;
        Some(json!(vec![json!({"record":record}); plan.len()]))
    })();
    Some(outcome.unwrap_or_default())
}

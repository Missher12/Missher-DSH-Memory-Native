//! Bind a question to one object and one attribute before considering
//! retrieval scores. A name or a value in a neighbouring clause is not proof.
use super::*;
fn norm(t: &str) -> String {
    t.chars()
        .map(|c| match c {
            '０'..='９' => char::from_u32(c as u32 - 0xfee0).unwrap(),
            '：' => ':',
            _ => c.to_ascii_lowercase(),
        })
        .collect::<String>()
        .replace("外网", "公网")
        .replace("对外", "公网")
        .replace("对内", "内网")
        .replace("内部", "内网")
        .replace("控制台", "管理")
        .replace("正式环境", "生产环境")
        .replace("每日", "每天")
        .replace("几时", "几点")
        .replace("工程确认:", "项目确认:")
        .replace("工程的", "项目的")
        .replace("项目的归档", "归档")
        .replace("项目归档", "归档")
}
fn strip(q: &str) -> &str {
    let pos=rx!(r"^(?:(?:还记得|请问|请查一下|在文档中注明|在文档中标明|在文档中写明|先查一下|先查|把|目前|现在|当前|以前|之前|原来|升级后|请|(?:这个|本|该|当前)项目的|我们|已经|查一下|查下|查询|关于|上次|的)\s*)+").find(q).map_or(0,|m|m.end());
    &q[pos..]
}
fn states() -> &'static Regex {
    rx!(r"离线|未上报|失联|未响应|上线|已上报|在线|正常|停机|未连接|故障")
}
fn target(t: &str) -> Option<(&str, &str)> {
    let c = rx!(r"^(.+?)(?:的)?(设备|主机|服务)").captures(t)?;
    Some((c.get(1)?.as_str(), c.get(2)?.as_str()))
}
fn owner(q: &str) -> &str {
    let q = strip(q.trim());
    let left=rx!(r"能留|能保留|保留|保存|每天|每周|每月|几点|哪天|什么时候|多久|几秒|多少|为什么|为何|超时|最多|请求超时|重试|心跳|开始|端口|监听|公网|内网|管理端口|测试环境|生产环境|开发环境|预发布环境|https?|tcp|udp|的负责人|温度|湿度|容量|功率|转速|电压|电流|怎么|是否|需要|要复查|版本|现在|当前|目前|运行时间").split(q).next().unwrap_or("");
    left.trim().trim_end_matches('的').trim()
}
pub(crate) fn anchors(q: &str) -> Vec<String> {
    if q.is_ascii() {
        return rx!(r"\b[A-Z][\w.-]*")
            .find_iter(q)
            .map(|m| m.as_str())
            .filter(|w| {
                !matches!(
                    *w,
                    "I" | "What"
                        | "Which"
                        | "Why"
                        | "Where"
                        | "When"
                        | "How"
                        | "Who"
                        | "Do"
                        | "Does"
                        | "Did"
                        | "Is"
                        | "Are"
                        | "Have"
                        | "Had"
                        | "Were"
                        | "Was"
                        | "Could"
                        | "Can"
                        | "Would"
                        | "Please"
                        | "Tell"
                )
            })
            .map(str::to_lowercase)
            .collect();
    }
    let t = norm(q);
    let q = strip(&t);
    if let Some((head, kind)) = target(q)
        && states().is_match(head)
    {
        return vec![format!("{}{kind}", head.trim_end_matches('的'))];
    }
    if rx!(r"发布前.*备份策略|^按现有|^这个项目|^当前项目").is_match(q) {
        return vec![];
    }
    let terms: Vec<_> = rx!(r"[a-z][a-z0-9@_./+-]*")
        .find_iter(q)
        .filter(|m| {
            !matches!(
                m.as_str(),
                "http" | "https" | "tcp" | "udp" | "ms" | "mb" | "gb"
            )
        })
        .map(|m| m.as_str().to_owned())
        .collect();
    if !terms.is_empty() {
        return terms;
    }
    let subject = owner(q);
    if subject.is_empty() || matches!(subject, "每" | "如何" | "我们" | "的" | "用户" | "这次")
    {
        return vec![];
    }
    vec![
        subject
            .replace("的快照", "快照")
            .replace("的备份", "备份")
            .replace("的归档", "归档"),
    ]
}
fn project_terms(t: &str) -> Vec<String> {
    rx!(r"([\p{Han}a-zA-Z\d_-]+?)(?:项目|工程)")
        .captures_iter(t)
        .filter_map(|c| {
            let name = rx!(
                r"^(?:(?:请|仅|只|用户要求|要求|在|按|针对|处理|调整|关于|开发|为|给|操作|修改))+"
            )
            .replace(&c[1], "");
            if matches!(
                name.as_ref(),
                "" | "当前" | "这个" | "该" | "现有" | "本" | "此" | "整个"
            ) {
                None
            } else {
                Some(name.to_lowercase())
            }
        })
        .collect()
}
fn boundary(before: &str) -> bool {
    before.chars().last().is_none_or(|c|!c.is_alphanumeric())||
 rx!(r"(?:当前|目前|现在|原有|之前|此前|原先|原来|已经|确认|涉及|针对|处理|关于|该|由|请|帮我|在|把|的|将|为|要求|需要|修复|重构|修改|优化|开发|调整|记住|采用|以及|和|与|必须|使用|约定|查看|查询|更新|按|上次|检查|设置|规定|叫做|叫|给|对|有)$").is_match(before)
}
fn suffix<'a>(body: &'a str, name: &str) -> Option<&'a str> {
    if name.is_empty() {
        return Some(body);
    }
    if name.is_ascii() {
        return body
            .match_indices(name)
            .find(|(i, _)| {
                let token = |c: char| c.is_ascii_alphanumeric() || "_-".contains(c);
                !body[..*i].ends_with(token) && !body[i + name.len()..].starts_with(token)
            })
            .map(|(i, _)| &body[i + name.len()..]);
    }
    if let Some((head, kind)) = target(name)
        && states().is_match(head)
    {
        let needed: Vec<_> = states().find_iter(head).map(|m| m.as_str()).collect();
        let prefix = states()
            .find(head)
            .map(|m| &head[..m.start()])
            .unwrap_or("");
        for clause in body.split(['，', ',', '。', '；', ';', '\n']) {
            if let Some((left, right)) = clause.split_once(kind) {
                let rest = left.trim_end().trim_end_matches('的').trim();
                if !prefix.is_empty() && !rest.contains(prefix) {
                    continue;
                }
                let parts: Vec<_> = rx!(r"[或、和及]").split(rest).collect();
                if parts.iter().any(|word| {
                    !states().is_match(word)
                        && !rx!(r"^(?:回滚|恢复|降级|升级)(?:到|至)\s*v?\d").is_match(word)
                }) {
                    continue;
                }
                if needed.iter().all(|x| {
                    parts.iter().any(|p| {
                        *p == *x || !prefix.is_empty() && p.strip_prefix(prefix) == Some(*x)
                    })
                }) {
                    return Some(right);
                }
            }
        }
        return None;
    }
    for (i, _) in body.match_indices(name) {
        if boundary(&body[..i]) {
            return Some(&body[i + name.len()..]);
        }
    }
    for kind in [
        "方案快照",
        "快照",
        "备份",
        "归档",
        "网关",
        "队列",
        "日志",
        "服务",
    ] {
        let Some((start, end)) = name.rsplit_once(kind) else {
            continue;
        };
        if start.is_empty() || kind == "方案快照" && end.is_empty() {
            continue;
        }
        let tail = format!("{kind}{end}");
        for (i, _) in body.match_indices(start) {
            if !boundary(&body[..i]) {
                continue;
            }
            let rest = &body[i + start.len()..];
            let bridge = rx!(
                r"^(?:的|项目(?:的|(?:现在)?(?:已)?(?:确认|明确)?(?:变更|更新|约定|规定)?[:\s]*))"
            )
            .find(rest);
            if let Some(b) = bridge
                && let Some(right) = rest[b.end()..].strip_prefix(&tail)
            {
                return Some(right);
            }
        }
    }
    None
}
fn entities(hit: &Value, terms: &Value) -> bool {
    let body = norm(s(&hit["record"], "content"));
    terms
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(Value::as_str)
        .all(|name| suffix(&body, &norm(name)).is_some())
}
fn rejected(t: &str) -> bool {
    rx!(r"未监听|未开放|不再|并不|不保留|没有保留|之前|旧端口|未使用|不用|已经?废弃|已经?撤销|已经?关闭|已经?作废|已经?废止|已经?停用|已取消|不是|并非|未定|未确认|还没|尚未|可能|建议|比如|也许|待定|考虑|暂定|拟定|计划(?:改|设|对外|公网|监听|保留)").is_match(t)
}
fn retired(t: &str) -> bool {
    rx!(r"^(?:(?:该|此|这条|这个)?(?:设置|规定|端口|政策|规则|配置))?(?:已|已经)?(?:撤销|关闭|作废|废止|废弃|停用|取消)").is_match(t.trim())
}
fn qualifier(t: &str) -> Option<&str> {
    rx!(r"公网|内网|管理|测试环境|生产环境|开发环境|预发布环境|https?|tcp|udp")
        .find(t)
        .map(|m| m.as_str())
}
fn port(field: &str) -> Option<String> {
    let c=rx!(r"(?:端口号?|监听)\s*(?:[:=]\s*)?(?:(?:已经|已|现在|默认)?(?:从|由)\s*\d+\s*)?(?:(?:已经|已|现在|默认)?(?:调整为|确定为|固定为|开启在|设置成|设置为|配置为|使用的是|改到了|改到|改成|变为|改为|定为|设为|使用|为|是|在))?\s*(?:[:=]\s*)?(?:(?:tcp|udp)\s*)?(\d{1,5})\s*(?:/(?:tcp|udp))?\s*(?:$|[）)])").captures(field)?;
    let n = c[1].parse::<u16>().ok()?;
    (n > 0).then(|| n.to_string())
}
#[derive(PartialEq, Clone, Copy, Debug)]
enum Field {
    Port,
    Retention,
    Clock,
    Timeout,
    Heartbeat,
    Retry,
    Version,
    Reason,
    Other,
}
pub(crate) struct Binding {
    query: String,
    subject: String,
    field: Field,
}
impl Binding {
    pub(crate) fn new(raw: &str) -> Self {
        let q = norm(raw);
        let field = if rx!(r"为什么|为何|原因|理由").is_match(&q) {
            Field::Reason
        } else if q.contains("端口") || q.contains("监听") {
            Field::Port
        } else if q.contains("版本") {
            Field::Version
        } else if q.contains("保留") || q.contains("保存多久") || q.contains("能留") {
            Field::Retention
        } else if q.contains("几点") || q.contains("快照时间") {
            Field::Clock
        } else if q.contains("超时") {
            Field::Timeout
        } else if q.contains("心跳") {
            Field::Heartbeat
        } else if q.contains("重试") && !rx!(r"几次|次数|上限|多少次|最多").is_match(&q)
        {
            Field::Retry
        } else {
            Field::Other
        };
        let mut subject = owner(&q).to_owned();
        if field == Field::Version {
            subject = anchors(raw).last().cloned().unwrap_or_default()
        }
        Self {
            query: q,
            subject,
            field,
        }
    }
    pub(crate) fn anchor(&self) -> &str {
        if !self.named() {
            return "";
        }
        let name = rx!(r"的|快照|归档|备份|队列|网关|服务|方案")
            .split(&self.subject)
            .next()
            .unwrap_or("");
        if name.chars().count() < 2 || name.is_ascii() {
            ""
        } else {
            name
        }
    }
    pub(crate) fn named(&self) -> bool {
        if matches!(
            self.subject.as_str(),
            "按网关"
                | "按队列"
                | "按快照"
                | "网关"
                | "队列"
                | "归档"
                | "备份"
                | "快照"
                | "数据库快照"
                | "数据库"
                | "后台队列"
        ) {
            return false;
        }
        matches!(
            self.field,
            Field::Port
                | Field::Retention
                | Field::Clock
                | Field::Timeout
                | Field::Heartbeat
                | Field::Retry
        ) && rx!(r"(?:网关|快照|备份|队列|归档|报表|日志|笔记|服务|快照生成文件)$")
            .is_match(&self.subject)
    }
    pub(crate) fn value(&self, body: &str) -> Option<String> {
        let t = norm(body);
        let q = &self.query;
        if self.field == Field::Version {
            if !self.subject.is_empty() {
                suffix(&t, &self.subject)?;
            }
            if rejected(&t)||!rx!(r"版本|(?:node(?:\.js)?|redis|postgresql|mysql|pnpm|npm|python|vite|rust|yarn)\s*v?\d|[a-z]\s+v?\d+\.\d+").is_match(&t){return None}
            return Some(rx!(r"\d+(?:\.\d+)*").find(&t)?.as_str().into());
        }
        if self.field == Field::Other {
            return Some(String::new());
        }
        let mut parts = t
            .split(['。', '；', ';', '\n', '，', ','])
            .map(str::trim)
            .filter(|x| !x.is_empty())
            .peekable();
        let mut bound = false;
        while let Some(unit) = parts.next() {
            let tail=if let Some(right)=suffix(unit,&self.subject){bound=true;right}
 else if bound&&rx!(r"^(?:的|已|现|当前|目前|当时|并|开始|结束|每|保留|端口|请求|公网|内网|管理|生产环境|预发布环境|测试环境|开发环境|https?|tcp|udp|改为|现在|新的|重试|超时|间隔|主要|因为|为了|原因|以便|目的是|避免|改成)").is_match(unit){unit}
 else{bound=false;continue};
            if rejected(tail) || parts.peek().is_some_and(|t| retired(t)) {
                continue;
            }
            let value=match self.field{
 Field::Port=>{
 if qualifier(q)!=qualifier(tail)||rx!(r"代理|网关|日志|笔记|快照|服务").is_match(tail){continue}
 port(tail)
 }
 Field::Retention=>rx!(r"(?:保留|保存)(?:时间|期限|期)?(?:为|是|定为|设为|改为|改成|:)?\s*(\d+)\s*(小时|天|日|周|月|年)").captures(tail).map(|c|format!("{} {}",&c[1],&c[2])),
 Field::Clock=>{
 if ["每天","每周","每月","结束"].iter().any(|x|q.contains(x)&&!tail.contains(x))||q.contains("开始")&&tail.contains("结束")&&!tail.contains("开始")||rx!(r"因为|为了|避开|报表|日报|月报|账单|同步每天").is_match(tail){continue}
 rx!(r"(?:[01]?\d|2[0-3]):[0-5]\d|\d{1,2}点(?:\d+分)?").find(tail).map(|m|m.as_str().into())
 }
 Field::Reason=>rx!(r"因为|原因|为了|避开|以便|目的是").find(tail).map(|m|tail[m.start()..].into()),
 Field::Retry|Field::Heartbeat|Field::Timeout=>{
 let key=match self.field{Field::Retry=>"重试",Field::Heartbeat=>"心跳",_=>"超时"};
 if !tail.contains(key){continue}
 rx!(r"\d+\s*(?:ms|毫秒|秒|分钟|小时)").find(tail).map(|m|m.as_str().into())
 }
 _=>None};
            if value.is_some() {
                return value;
            }
        }
        None
    }
}
fn array(v: &Value) -> &[Value] {
    v.as_array().map(Vec::as_slice).unwrap_or_default()
}
fn relation(q: &str, t: &str) -> Option<String> {
    if !q.contains("负责人")
        || rejected(t)
        || rx!(r"如果|请假|代班|休假|可能|建议|考虑").is_match(t)
    {
        return None;
    }
    let name = q.split("负责人").next()?.trim_end_matches('的');
    let tail = suffix(t, name)?;
    let c =
        rx!(r"(?:负责人(?:是|为|：|:)\s*([\p{Han}]{2,4})(?:$|[。，；\s])|由([\p{Han}]{2,4}?)负责)")
            .captures(tail)?;
    Some(c.get(1).or(c.get(2))?.as_str().into())
}
fn decision(q: &str, t: &str) -> Option<String> {
    if rejected(t) || rx!(r"未采用|未选|假如|如果|计划|可能|考虑|建议|拟采用").is_match(t)
    {
        return None;
    }
    let head = rx!(r"最终|采用|选择|哪个").split(q).next()?;
    let tail = suffix(t, head)?;
    let c = rx!(r"(?:采用|选择|选定|选用)([\p{Han}a-zA-Z0-9_-]+方案)(?:$|[。，；\s])")
        .captures(tail)?;
    Some(c[1].to_owned())
}
fn handoff(t: &str, name: &str) -> bool {
    !name.is_empty()&&suffix(t,name).is_some_and(|tail|rx!(r"^(?:请假|休假|离岗|出差)(?:期间|时)?[，,\s]*(?:[\p{Han}]{0,6}值班)?由[\p{Han}]{2,4}(?:接手|代班|接替|代理)").is_match(tail)&&!rejected(tail))
}
fn cause(t: &str, name: &str) -> bool {
    if name.is_empty() || rx!(r"未选|不选|没有选|并非选择").is_match(t) {
        return false;
    }
    t.split_once(name).is_some_and(|(head, tail)| {
        rx!(r"(?:选用|采用|选定|选择)$").is_match(head)
            && rx!(r"^(?:[，,。\s]|是)").is_match(tail)
            && rx!(r"(?:^|[，,\s]|而)是?(?:因为|为了|由于)").is_match(tail)
    })
}

// Only records admissible in this transaction are eligible for either side of
// a join. The second search must use the resolved name, never the pronoun.
pub(crate) fn linked(q: &str) -> bool {
    (q.contains("负责人") && rx!(r"接手|代班|接替").is_match(q))
        || (q.contains("方案")
            && rx!(r"采用|选择|选定").is_match(q)
            && rx!(r"原因|理由|为何|为什么").is_match(q))
}
pub(crate) fn object_in(t: &str, name: &str) -> bool {
    suffix(t, name).is_some()
}
pub(super) fn live(db: &Connection, key: &str, term: &str, at: i64) -> Result<Vec<Value>> {
    let mut rows = vec![];
    let mut stmt=db.prepare_cached("SELECT body FROM terms JOIN revisions r ON r.seq=terms.rowid WHERE terms MATCH ?1 AND r.scope IN (?2,'@global') AND head=1 AND status='active' ORDER BY seq DESC")?;
    let words = search::grams(term)
        .into_iter()
        .filter(|w| !w.contains('"'))
        .map(|w| format!("\"{w}\""))
        .collect::<Vec<_>>()
        .join(" AND ");
    if words.is_empty() {
        return Ok(rows);
    }
    let mut r = stmt.query([&words, key])?;
    while let Some(row) = r.next()? {
        let v = parse(row.get(0)?)?;
        let t = s(&v, "content");
        if !t.contains(term)
            || capture::private(t)
            || v["validFrom"].as_i64().is_some_and(|x| x > at)
            || v["validTo"].as_i64().is_some_and(|x| x <= at)
            || !recall::evidence(db, &v)?
        {
            continue;
        }
        rows.push(v);
    }
    Ok(rows)
}
pub(super) fn record_hit(v: &Value) -> Value {
    let mut h = json!({"verified":true,"text":packing::line(v,"",true),"provenance":"record"});
    for k in [
        "id",
        "revision",
        "kind",
        "scope",
        "projectKey",
        "observedAt",
        "validFrom",
        "validTo",
        "sourceRefs",
    ] {
        h[k] = v[k].clone()
    }
    h
}
pub(super) fn join(db: &Connection, key: &str, q: &str, at: i64) -> Result<Option<Vec<Value>>> {
    if !linked(q) {
        return Ok(None);
    }
    let q = planning::clean(q);
    let role = q.contains("负责人");
    let parts = planning::split(&q);
    let empty = || {
        Some(parts.iter().map(|part|json!({"query":part,"found":0,"injected":[],"requiresRelationTrace":true})).collect::<Vec<_>>())
    };
    let names = project_terms(&q);
    let Some(project) = names.first() else {
        return Ok(None);
    };
    let mut source = None;
    let mut name = String::new();
    for row in live(db, key, project, at)? {
        let body = s(&row, "content");
        let Some(found) = (if role {
            relation(&q, body)
        } else {
            decision(&q, body)
        }) else {
            continue;
        };
        if !name.is_empty() && name != found {
            return Ok(empty());
        }
        name = found;
        source = Some(row);
    }
    let Some(seed) = source else {
        return Ok(empty());
    };
    let mut linked = None;
    for row in live(db, key, &name, at)? {
        let body = s(&row, "content");
        if project_terms(body).iter().any(|p| p != project) || row["id"] == seed["id"] {
            continue;
        }
        if if role {
            handoff(body, &name)
        } else {
            cause(body, &name)
        } {
            if linked
                .as_ref()
                .is_some_and(|v: &Value| s(v, "content") != body)
            {
                return Ok(empty());
            }
            linked = Some(row);
        }
    }
    let Some(target) = linked else {
        return Ok(empty());
    };
    let mut child = record_hit(&target);
    child["relationFromId"] = seed["id"].clone();
    let mut result = vec![];
    let mut first = vec![record_hit(&seed)];
    if parts.len() == 1 {
        first.push(child.clone())
    }
    result.push(json!({"query":parts.first().unwrap_or(&q),"found":first.len(),"injected":first,"atomicRelation":true}));
    if parts.len() > 1 {
        result.push(
            json!({"query":parts[1],"found":1,"injected":[child],"requiresRelationTrace":true}),
        )
    }
    for p in parts.iter().skip(2) {
        result.push(json!({"query":p,"needsRecord":true,"injected":[]}))
    }
    Ok(Some(result))
}

pub(crate) fn inspect(op: &str, i: &Value) -> Option<Value> {
    let a = &i["args"];
    let q = a[0].as_str().unwrap_or_default();
    let t = a[1].as_str().unwrap_or_default();
    Some(match op {
        "recallAnchorTerms" => json!(anchors(q)),
        "recallNamedProjectTerms" => json!(project_terms(q)),
        "conflictsRecallProject" => json!(
            project_terms(s(&a[0]["record"], "content"))
                .iter()
                .any(|n| !array(&a[1]).iter().any(|v| v == n))
        ),
        "matchesRecallEntity" => json!(entities(&a[0], &a[1])),
        "matchesRecallAttribute" => json!(
            entities(&a[0], &a[3])
                && Binding::new(t)
                    .value(s(&a[0]["record"], "content"))
                    .is_some()
        ),
        "isQualifiedValueCandidate" => {
            let b = Binding::new(t);
            let body = s(&a[0]["record"], "content");
            json!(
                b.field != Field::Other
                    && b.value(body).is_some()
                    && array(&a[0]["matched"]).iter().any(|x| x == &b.subject)
                    && rx!(r"至少|最低|上限|下限|以上|以下|不得|不低于").is_match(body)
            )
        }
        "recallRelationAnswer" => json!(relation(q, t)),
        "recallDecisionAnswer" => json!(decision(q, t)),
        "recallHasDecisionReasonEvidence" => json!(cause(q, t)),
        "recallHasHandoffEvidence" => json!(handoff(q, t)),
        "hasNoSaveDirective" => json!(capture::no_save(q)),
        "analyzeUserMessageControls" => {
            let q = planning::body(q);
            json!({"noSaveDirective":capture::no_save(q),"questionText":q,"retrievalQuery":planning::clean(q).trim_end_matches("是多少")})
        }
        "settingRequest" => {
            let b = Binding::new(q);
            json!({"query":q,"subject":b.subject,"requiredSubject":b.anchor()})
        }
        "contradictsSetting" => json!(
            Binding::new(s(&a[0], "query"))
                .value(s(&a[1], "content"))
                .is_none()
        ),
        "exactPropertyHit" => json!(
            Binding::new(s(&a[0], "query"))
                .value(s(&a[1]["record"], "content"))
                .is_some()
        ),
        "slotEvidence" => {
            let b = Binding::new(s(&a[0], "query"));
            json!(
                array(&a[1])
                    .iter()
                    .filter(|x| entities(x, &a[0]["entityTerms"])
                        && b.value(s(&x["record"], "content")).is_some())
                    .collect::<Vec<_>>()
            )
        }
        "resolveNamedSetting" => {
            let b = Binding::new(s(&i["plan"], "query"));
            let mut hits = vec![];
            let mut entries = vec![];
            for r in array(&i["records"]) {
                if let Some(value) = b.value(s(r, "content")) {
                    hits.push(json!({"record":r}));
                    entries.push(json!({"value":value,"id":r["id"]}));
                }
            }
            if hits.is_empty() {
                Value::Null
            } else {
                json!({"hits":hits,"entries":entries})
            }
        }
        _ => return None,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn scope_marker_is_not_part_of_the_service_name() {
        for name in ["青川", "澄溪", "兰松", "明溪"] {
            for prefix in ["本项目的", "该项目的", "这个项目的", "目前", "请问", ""]
            {
                for (kind, ask, setting) in [
                    ("归档", "保留期限是多少天", "保留期限定为 8276 天"),
                    ("网关", "对外端口是多少", "对外端口为 46387"),
                    ("快照", "每天几点执行", "每天 04:38 执行"),
                ] {
                    let b = Binding::new(&format!("{prefix}{name}{kind}{ask}？"));
                    for intro in ["", "本项目的", "我们已决定，本项目的", "我们已确认，"]
                    {
                        assert!(
                            b.value(&format!("{intro}{name}{kind}{setting}。"))
                                .is_some(),
                            "{prefix}{name}{kind}{ask} ← {intro}{name}{kind}{setting}"
                        );
                        assert!(
                            b.value(&format!("{intro}新{name}{kind}{setting}。"))
                                .is_none()
                        );
                    }
                }
            }
        }
    }
}

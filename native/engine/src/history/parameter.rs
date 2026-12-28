//! Resolve a current parameter only when the owner, property and qualifiers
//! agree. A measured interval isn't evidence for a timeout or retry count.
use super::*;
#[derive(Debug, Clone, Copy, Eq, PartialEq)]
enum Field {
    Port,
    Timeout,
    Attempts,
    Interval,
    Threads,
    Clock,
    Retention,
    Reason,
    Radius,
    Height,
    Back,
    Focus,
    Phase,
    Threshold,
}
use Field::*;
#[derive(Debug)]
struct Request {
    phrase: String,
    name: String,
    kind: String,
    field: Field,
    qualifier: String,
}
fn field(t: &str) -> Option<Field> {
    if t.contains("端口") || t.contains("几号口") {
        Some(Port)
    } else if t.contains("超时") {
        Some(Timeout)
    } else if rx!(r"重试间隔|等几秒再|多久重试|隔多久.*重试").is_match(t) {
        Some(Interval)
    } else if rx!(r"重试上限|最多重试|再试几|再跑几|重试几").is_match(t) {
        Some(Attempts)
    } else if t.contains("线程") {
        Some(Threads)
    } else if rx!(r"为什么|原因|出于什么考虑").is_match(t) {
        Some(Reason)
    } else if rx!(r"几点|几时|哪个时刻").is_match(t) {
        Some(Clock)
    } else if rx!(r"保留|留存|留多久|留多少天|能放几天|清掉|保存多久").is_match(t)
    {
        Some(Retention)
    } else if t.contains("圆角") {
        Some(Radius)
    } else if t.contains("多高") || t.contains("高度") {
        Some(Height)
    } else if t.contains("键盘") || t.contains("退回去") {
        Some(Back)
    } else if t.contains("光标") || t.contains("焦点") {
        Some(Focus)
    } else {
        None
    }
}
fn qualifier(t: &str, f: Field) -> String {
    let rx = match f {
        Port => rx!(r"(预发布|测试|生产|开发|线上|灰度|管理|公网|内网)(?:环境)?"),
        Clock => rx!(r"(每天|每周|每月|每晚)"),
        _ => return String::new(),
    };
    rx.captures(t)
        .map(|c| c[1].replace("每晚", "每天"))
        .unwrap_or_default()
}
fn norm(t: &str) -> String {
    t.replace("每日", "每天")
        .replace("对外", "公网")
        .replace("对内", "内网")
        .replace("外网", "公网")
}
fn named(t: &str) -> (&str, &str) {
    let t = t
        .trim_start_matches("请问")
        .trim_start_matches("本项目的")
        .trim_start_matches("该项目的")
        .trim_start_matches("这个项目的")
        .trim_start_matches("告诉我")
        .trim_start_matches("现在")
        .trim_start_matches("当前")
        .trim_start_matches("目前")
        .trim_start_matches("连");
    if let Some(m) = rx!(r"网关|队列|快照|归档|备份|插件|数据库").find(t) {
        let owner = t[..m.start()]
            .trim_end_matches("那条")
            .trim_end_matches("两个")
            .trim_end_matches('的');
        return (owner, m.as_str());
    }
    if let Some(m) =
        rx!(r"要填|那边|这个入口|的监听|失败后|出错后|同时能|分段按钮|子页|从详情").find(t)
    {
        return (&t[..m.start()], "");
    }
    ("", "")
}
fn plans(input: &str) -> Option<Vec<Request>> {
    let cleaned = planning::clean(input);
    let q = cleaned.as_str();
    if !rx!(r"端口|超时|重试|工作线程|并发线程|几号口|还能再试|再跑几次|等几秒再试|圆角|控件|子页|光标|几点|几时|保留|归档|快照|备份|发布前|发布后|部署前|部署后|置信度|准确率|成功率|错误率").is_match(q)||
        rx!(r"上次|之前|当时|原来|过去|旧的|以前|历史|截至|记得|项目|不要|不需要|不了解|怎么定|如何设置|版本|[A-Za-z]").is_match(q){return None}
    let phrase = norm(q);
    if let Some(c)=rx!(r"^((?:发布|部署)[前后])(?:需要|必须|要)?(?:执行|运行|对|做|保存)?([\p{Han}]{2,14}?)(?:做什么|吗)?[？?]?$").captures(&phrase){
        return Some(vec![Request{phrase:q.into(),name:c[2].to_owned(),kind:String::new(),field:Phase,qualifier:c[1].to_owned()}])
    }
    if let Some(c)=rx!(r"^(.+?)(?:里|的|中|聚合偏好需要多高的)?(置信度|错误率|成功率|准确率).*(?:最低|最高|要求|标准|阈值)?.*$").captures(&phrase){
        if !rx!(r"阈值|要求|最低|最高|标准|多高").is_match(&phrase){return None}
        return Some(vec![Request{phrase:q.into(),name:if &c[1]=="画像"{"用户画像".into()}else{c[1].to_owned()},kind:c[2].to_owned(),field:Threshold,qualifier:if q.contains("最高"){"max".into()}else{"min".into()}}])
    }
    let parts = rx!(r"[？?，,、；;]|以及|和|及")
        .split(&phrase)
        .map(str::trim)
        .filter(|t| !t.is_empty())
        .collect::<Vec<_>>();
    if parts.is_empty() {
        return None;
    }
    let mut plans = vec![];
    let (mut last_name, mut last_kind) = ("", "");
    for (i, t) in parts.iter().copied().enumerate() {
        let next = parts.get(i + 1).copied().unwrap_or("");
        let (mut name, mut kind) = named(t);
        let (next_name, next_kind) = named(next);
        if name.is_empty()
            && kind.is_empty()
            && field(t).is_none()
            && !next_kind.is_empty()
            && !next_name.is_empty()
            && t.chars().count() <= 8
        {
            name = t;
            kind = next_kind
        }
        if name.is_empty() && kind.is_empty() {
            name = last_name;
            kind = last_kind
        }
        if name.chars().count() < 2 || name.chars().count() > 22 {
            return None;
        }
        if kind.is_empty() {
            kind = if rx!(r"圆角|子页|控件|光标").is_match(t) {
                "插件"
            } else if rx!(r"线程|再试|再跑|重试").is_match(t) {
                "队列"
            } else {
                "网关"
            }
        }
        last_name = name;
        last_kind = kind;
        let f = field(t).or_else(|| field(next))?;
        if f == Reason && (plans.is_empty() || !matches!(kind, "快照" | "备份" | "归档")) {
            return None;
        }
        let qual = qualifier(t, f);
        plans.push(Request {
            phrase: t.to_owned(),
            name: name.to_owned(),
            kind: kind.to_owned(),
            field: f,
            qualifier: qual,
        })
    }
    Some(plans)
}
// A second clause may continue a schedule. End that inheritance
// immediately on a new subject, even if it mentions the same unit.
fn continued<'a>(p: &Request, body: &'a str) -> Option<&'a str> {
    let mut chunks = body
        .split(['。', '；', ';', '\n'])
        .next()?
        .split(['，', ',']);
    let mut current = chunks.next()?.trim();
    let mut found = None;
    loop {
        let eligible=match p.field{
            Clock=>rx!(r"^(?:(?:已开启|计划任务|目前|实际|现在|默认|调整后|改为|开始|定时|每天|每晚|每月|每周|在|于|为|改到|定在|执行时间|运行时间|[:：]|\s))*(?:[0-9]{1,2}[:：][0-9]{2})").is_match(current),
            Retention=>rx!(r"^(?:(?:生成文件|记录|日志|副本|目前|现在|改为|改成|默认|新的|数据|调整为|并|且|再|仅|会|统一|仍然|只))*(?:保留|留存|保存)").is_match(current),
            Reason=>rx!(r"^是?(?:因为|原因|由于|为了|目的是)").is_match(current),
            Port=>p.qualifier.is_empty()||current.starts_with(&p.qualifier),
            _=>true
        };
        if eligible {
            if found.is_some() {
                return None;
            }
            found = Some(current);
        }
        if !matches!(p.field, Clock | Retention | Reason | Port) {
            break;
        }
        let Some(next) = chunks.next().map(str::trim) else {
            break;
        };
        if !rx!(r"^(?:实际|每天|每晚|每月|每周|于|在|[0-9]|(?:生成文件|日志|记录|副本|数据|目前|现在|改为|改成|默认|新的|调整为|并|且|再|仅|会|统一|仍然|只)*(?:保留|保存|留存)|(?:是)?(?:因为|原因|由于|为了|目的是)|(?:公网|内网|管理|生产|开发|预发布|测试)(?:环境)?(?:的)?(?:监听)?端口)").is_match(next){break}
        current = next;
    }
    found
}
fn fact(p: &Request, text: &str) -> Option<String> {
    let mut n = norm(text);
    if let Some(account) = p.name.strip_suffix("方案").filter(|a| a.ends_with("账本")) {
        for link in ["的", "把"] {
            if let Some(t) = n.strip_prefix(&format!("{account}{link}方案")) {
                n = format!("{}{}", p.name, t);
                break;
            }
        }
    }
    let n = if n.contains('，') && !n.starts_with(&p.name) && n.matches(&p.name).count() == 1 {
        n.split('，')
            .find(|t| t.starts_with(&p.name))
            .unwrap_or(&n)
            .to_owned()
    } else {
        n
    };
    if rx!(r"未确认|待定|尚未|还在讨论|候选|未决定|还没|建议|拟定|计划(?:改|保留|监听|公网)|没敲定|准备|不是|撤销|已取消|停用|废弃|如果|可能|假设|[？?]|旧端口|曾经|以前|原先|原来").is_match(&n){return None}
    let t = n
        .trim_start_matches("我们定了，")
        .trim_start_matches("目前")
        .trim_start_matches("当前")
        .trim_start_matches('，');
    if p.field == Phase {
        let r = t.strip_prefix(&p.qualifier)?;
        let m = rx!(r"^(?:必须|需要|要)(?:运行|执行|做|保存)").find(r)?;
        let operation = r[m.end()..].trim_end_matches(['。', '.']);
        return (operation == p.name
            || (p.phrase.contains("做什么") && operation.starts_with(&p.name)))
        .then(|| operation.to_owned());
    }
    let t = t.strip_prefix(&p.name)?.trim_start_matches('的');
    if p.field == Threshold {
        let (before, after) = t.split_once(&p.kind)?;
        if before.contains(['。', '，', '；']) || before.contains("相似度") {
            return None;
        }
        let bound = if p.qualifier == "max" {
            rx!(r"^(?:要求)?(?:不高于|不能超过|至多|上限为)\s*([\d.]+%?)|^要求\s*([\d.]+%?)\s*以下")
        } else {
            rx!(r"^(?:要求)?(?:不低于|须达到|至少|下限为)\s*([\d.]+%?)|^要求\s*([\d.]+%?)\s*以上")
        };
        return bound.find(after).map(|m| m.as_str().to_owned());
    }
    let body = t
        .strip_prefix(&p.kind)?
        .trim_start_matches('的')
        .trim_start();
    let body = continued(p, body)?;
    if p.field == Reason {
        return fields::reason(body).map(str::to_string);
    }
    let body = if p.field == Retention {
        rx!(r"^(?:(?:生成文件|日志|记录|副本|数据|目前|现在|改为|改成|默认|新的|调整为|并|且|再|仅|会|统一|仍然|只))+").replace(body,"")
    } else {
        std::borrow::Cow::Borrowed(body)
    };
    let body = body.as_ref();
    let scope = qualifier(body, p.field);
    if p.qualifier != scope && (!p.qualifier.is_empty() || p.field == Port) {
        return None;
    }
    let re = match p.field {
        Port => rx!(
            r"^(?:(?:预发布|测试|生产|开发|线上|灰度|管理|公网|内网)(?:环境)?)?的?(?:监听)?端口(?:是|为|设为|使用|[:：])?\s*([0-9]{1,5})\s*$"
        ),
        Timeout => {
            rx!(r"^(?:请求|连接|读取)?超时(?:时间)?(?:是|为|设为)?\s*(\d+)\s*(毫秒|秒|分钟)")
        }
        Interval => rx!(r"^重试间隔(?:时间)?(?:为|是|设为)?\s*(\d+)\s*(毫秒|秒|分钟)"),
        Attempts => rx!(r"^(?:重试上限|最多重试)(?:为|是)?\s*(\d+)\s*次"),
        Threads if body.starts_with('有') => {
            rx!(r"^有\s*(\d+)\s*个\s*(?:并发)?(?:工作)?线程(?:$|[。.!！\s])")
        }
        Threads => {
            rx!(r"^(?:并发(?:工作)?|工作)线程数?(?:为|是|设为|[:：])?\s*(\d+)\s*个(?:$|[。.!！\s])")
        }
        Clock => {
            if p.phrase.contains("结束") != body.contains("结束") {
                return None;
            }
            rx!(r"(?:每天|每周|每月|每晚)?\s*(\d{1,2}[:：]\d{2})\s*(?:执行|开始|结束|运行|启动)")
        }
        Retention => {
            rx!(
                r"^(?:保留|保存|留存)(?:期限|期|时间)?(?:为|是|定为|设为)?\s*(\d+\s*(?:天|日|周|个月|年))"
            )
        }
        Height => rx!(r"控件高度(?:统一)?(?:是|为)?\s*(\d+\s*px)"),
        Radius => rx!(r"(?:外|内)?圆角(?:是|为)?\s*(\d+\s*px)"),
        Back => rx!(r"按\s*([A-Za-z]+)\s*(?:返回|退回)"),
        Focus => rx!(r"(?:焦点|光标)(?:还给|回到|归还给|给)(.+)"),
        _ => return None,
    };
    let c = re.captures(if p.field == Focus { t } else { body })?;
    if p.field == Port && c[1].parse::<u16>().ok()? == 0 {
        return None;
    }
    if matches!(p.field, Timeout | Interval) {
        let factor = match &c[2] {
            "秒" => 1000,
            "分钟" => 60000,
            _ => 1,
        };
        return c[1]
            .parse::<u64>()
            .ok()?
            .checked_mul(factor)
            .map(|n| n.to_string());
    }
    Some(c[1].replace(' ', ""))
}
pub fn anchors(q: &str) -> Option<Vec<String>> {
    let list = plans(q)?;
    if list.iter().any(|p| p.field == Phase) {
        return None;
    }
    Some(list.into_iter().map(|p| p.name).collect())
}
pub fn compact(q: &str) -> bool {
    (q.ends_with("置信度阈值") || q.ends_with("迁移") || q.ends_with("校验")) && plans(q).is_some()
}
pub(super) fn dated(
    db: &Connection,
    key: &str,
    q: &str,
    observed: i64,
) -> Result<Option<Vec<Value>>> {
    if !q.contains(['年', '/', '-'])
        || !rx!(r"备份|快照|归档").is_match(q)
        || !rx!(r"\d{4}\s*[年/-]").is_match(q)
    {
        return Ok(None);
    }
    let Some(requests) = plans(q) else {
        return Ok(None);
    };
    if requests
        .iter()
        .any(|r| !matches!(r.field, Clock | Retention))
    {
        return Ok(None);
    }
    let mut qualified = false;
    for request in &requests {
        if date(&request.phrase).is_some() {
            qualified = true
        } else if !rx!(r"现在|目前|现行|当前").is_match(&request.phrase) {
            return Ok(None);
        }
    }
    if !qualified {
        return Ok(None);
    }
    search_inner(db, key, q, observed, requests, true)
}
pub(super) fn date(text: &str) -> Option<(i64, String)> {
    let compact = text.replace(char::is_whitespace, "");
    let (_, instant) = intent::time_at(compact, 0).ok()?;
    let at = instant?;
    let label = chrono::DateTime::from_timestamp_millis(at)?
        .with_timezone(&chrono::Local)
        .date_naive();
    Some((at, label.to_string()))
}
pub fn search(db: &Connection, key: &str, q: &str, observed: i64) -> Result<Option<Vec<Value>>> {
    let Some(requests) = plans(q) else {
        return Ok(None);
    };
    if requests
        .iter()
        .any(|r| rx!(r"\d{4}\s*[年/-]").is_match(&r.phrase))
    {
        return Ok(None);
    }
    search_inner(db, key, q, observed, requests, false)
}
fn search_inner(
    db: &Connection,
    key: &str,
    q: &str,
    observed: i64,
    requests: Vec<Request>,
    dated: bool,
) -> Result<Option<Vec<Value>>> {
    let mut out = vec![];
    let mut any = false;
    let mut denied_candidate = requests
        .iter()
        .any(|p| p.kind == "数据库" && p.field == Port);
    let mut stmt=db.prepare_cached("SELECT body FROM terms JOIN revisions r ON r.seq=terms.rowid WHERE terms MATCH ?1 AND r.scope IN (?2,'@global') AND head=1 AND status='active'")?;
    for p in requests {
        let asof = dated.then(|| date(&p.phrase)).flatten();
        let observed = asof.as_ref().map_or(observed, |d| d.0);
        let label = asof
            .as_ref()
            .map_or("现行".to_owned(), |d| format!("{} 时有效", d.1));
        let mut words = search::grams(
            p.name
                .strip_suffix("账本方案")
                .filter(|x| !x.is_empty())
                .unwrap_or(&p.name),
        );
        if words.is_empty() {
            return Ok(None);
        }
        words.sort();
        words.dedup();
        let expression = words
            .into_iter()
            .map(|w| format!("\"{w}\""))
            .collect::<Vec<_>>()
            .join(" AND ");
        let mut rows = stmt.query([expression.as_str(), key])?;
        let mut selected = std::collections::BTreeMap::new();
        while let Some(r) = rows.next()? {
            let v = parse(r.get(0)?)?;
            let text = s(&v, "content");
            let Some(value) = fact(&p, text) else {
                if text.starts_with(&p.name)
                    && text.contains(&p.kind)
                    && rx!(r"未确认|待定|还没|还在讨论|旧端口|不是|取消|候选|停用|尚未|心跳|草案|拟定|计划(?:保留|监听|公网)")
                        .is_match(text)
                {
                    denied_candidate = true;
                }
                continue;
            };
            if asof.is_some() && v["validFrom"].is_null() && v["validTo"].is_null()
                || v["validFrom"].as_i64().is_some_and(|at| at > observed)
                || v["validTo"].as_i64().is_some_and(|at| at <= observed)
                || capture::private(text)
                || !recall::evidence(db, &v)?
            {
                continue;
            }
            let mut h = json!({"provenance":"record","verified":true,"text":format!("- [事实] {}",text.replace('<',"‹").replace('>',"›")),"parameter":value});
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
            if matches!(p.field, Clock | Retention) {
                h["fieldQuote"] = json!(value)
            }
            if p.field == Reason {
                h["fieldQuote"] = json!(
                    text.split(['，', '；'])
                        .find(|t| fields::reason(t) == Some(value.as_str()))
                        .unwrap_or(text)
                )
            }
            if dated {
                h["text"] = json!(format!(
                    "- [事实 · {label}] {}",
                    text.replace('<', "‹").replace('>', "›")
                ));
                h["asOf"] = json!(asof.as_ref().map(|d| d.0));
            }
            selected.entry(value).or_insert(h);
        }
        let conflict = selected.len() > 1;
        any |= !selected.is_empty();
        let mut hits = vec![];
        for mut h in selected.into_values() {
            if conflict {
                h["verified"] = json!(false)
            }
            hits.push(h)
        }
        let mut part = slot(&p.phrase, hits);
        if dated {
            part["validityLabel"] = json!(label);
            part["owner"] = json!(format!("{}{}", p.name, p.kind));
        }
        if conflict {
            part["valueConflict"] = json!(true)
        }
        out.push(part)
    }
    if any
        || denied_candidate
        || q.contains("环境")
        || q.contains("阈值")
        || q.contains("最低")
        || q.contains("最高")
        || q.contains("发布前")
        || q.contains("部署前")
        || q.contains("部署后")
        || q.contains("发布后")
    {
        Ok(Some(out))
    } else {
        Ok(None)
    }
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn named_clauses_do_not_borrow_from_a_new_task() {
        let plan = plans("墨竹快照每天几点执行，保留多久？").unwrap();
        for d in 1..=48 {
            let line = format!("墨竹快照每天03:17执行，保留{d}天。");
            assert_eq!(fact(&plan[1], &line), Some(format!("{d}天")));
            for who in ["账单", "松涛同步", "其他副本"] {
                assert_eq!(
                    fact(&plan[1], &line.replace("保留", &format!("{who}保留"))),
                    None
                );
            }
        }
    }
    #[test]
    fn counts_require_a_thread_unit_not_merely_a_queue() {
        for owner in ["后台", "青松", "夜间导出", "橙岭"] {
            for words in ["并发工作线程数", "并发工作线程", "并发线程数", "工作线程数"]
            {
                let p = plans(&format!("{owner}队列的{words}和重试上限是多少？")).unwrap();
                assert_eq!(p[0].field, Threads);
                assert_eq!(p[1].field, Attempts);
                for n in [1, 6, 12, 99] {
                    for value in [
                        format!("{words}是 {n} 个"),
                        format!("有 {n} 个并发工作线程"),
                        format!("并发线程数为{n}个"),
                    ] {
                        let text = format!("{owner}队列的{value}。");
                        assert_eq!(fact(&p[0], &text), Some(n.to_string()), "{text}");
                        assert_eq!(fact(&p[1], &text), None);
                        assert_eq!(fact(&p[0], &format!("其他{text}")), None);
                    }
                    for noun in ["任务", "重试机会", "线程池", "工作线程组", "连接"]
                    {
                        let text = format!("{owner}队列有 {n} 个{noun}。");
                        assert_eq!(fact(&p[0], &text), None, "{text}");
                    }
                }
            }
        }
    }
    #[test]
    fn owner_units_and_rejection() {
        for name in ["赤松", "红杉", "流沙", "山海", "星云"] {
            let p = plans(&format!("{name}队列重试间隔是多少秒？")).unwrap();
            for n in 1..100 {
                let a = fact(&p[0], &format!("{name}队列重试间隔为 {n} 秒。"));
                assert_eq!(a, Some((n * 1000).to_string()));
                assert_eq!(
                    a,
                    fact(&p[0], &format!("{name}队列重试间隔为 {n}000 毫秒。"))
                );
                for term in ["重试上限", "请求超时", "重试间隔尚未确认，计划改"]
                {
                    assert!(fact(&p[0], &format!("{name}队列{term}为 {n} 秒。")).is_none())
                }
                assert!(fact(&p[0], &format!("{name}云队列重试间隔为 {n} 秒。")).is_none())
            }
        }
    }
}

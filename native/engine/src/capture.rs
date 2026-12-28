use super::*;
use recall::{native, text};
pub(crate) mod archive;
pub(crate) mod authority;
mod change;
mod consent;
pub(crate) use consent::no_save;
pub(crate) mod ranges;
pub(crate) mod receipts;
fn sensitive_full(t: &str) -> bool {
    static RX: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(r"(?i)-----BEGIN [A-Z ]*PRIVATE KEY-----|(?:sk-|gh[pousr]_|github_pat_|bearer\s+)[a-z0-9._-]{12,}|(?:密码|私钥|密钥|口令|访问令牌|密码|pass(?:word|phrase|wd)|secret|api[_ -]?key|(?:access|refresh)[_ -]?token)[\s'’]*(?:[:=：是为]|\bis\b)\s*\S").unwrap()
    });
    static STATED: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(r"(?i)\b(?:my|our)\s+(?:(?:old|previous|former|new|current)\s+)?(?:password|passwd|passphrase|pin|(?:api|private|secret)[\s_-]?key|(?:access|refresh)[\s_-]?token)\s+(?:(?:is|was|used to be)\s+\S|from\s+\S.{0,160}?\s+to\s+\S)|我(?:们)?的\s*(?:新|旧|(?:原来|之前|以前|现在|当前)的)?\s*(?:密码|口令|私钥|密钥|访问令牌|刷新令牌)\s*(?:原来|之前|以前|现在|目前)?\s*(?:是|为)\s*\S|我(?:们)?(?:已|刚|刚刚|已经)?把\s*(?:我的|我们的)?\s*(?:密码|口令|私钥|密钥|访问令牌|刷新令牌)\s*从\s*\S[^。！？\n]{0,160}?(?:改成|改为|换成)\s*\S").unwrap()
    });
    RX.is_match(t) || STATED.is_match(t)
}
pub fn sensitive(t: &str) -> bool {
    // Both recognizers require at least one of these terms. Use the same
    // Unicode folding also on short turns, avoiding compilation of the
    // bounded multilingual expressions for ordinary startup questions.
    static INDICATOR: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(r"(?i)begin|sk-|gh[pousr]_|github_pat_|bearer|pass|pin|key|token|secret|密码|口令|私钥|密钥|令牌").unwrap()
    });
    INDICATOR.is_match(t) && sensitive_full(t)
}
#[test]
fn private_markers_preserve_all_recognizers_on_short_and_long_turns() {
    let mut cases = vec![
        "今天的队列有几条？".to_owned(),
        "只有关键词 secret".into(),
        "pass: example".into(),
    ];
    let neutral = cases.len();
    for term in ["密码", "口令", "私钥", "密钥", "访问令牌", "刷新令牌"] {
        cases.push(format!("我的{term}目前是样本"));
        cases.push(format!("我们刚把{term}从样本改为例子"));
    }
    for term in [
        "password",
        "passwd",
        "passphrase",
        "api_key",
        "secret",
        "refresh token",
        "access-token",
    ] {
        cases.push(format!("{term}: example"))
    }
    for term in [
        "pin",
        "password",
        "access token",
        "private key",
        "api-key",
        "secret_key",
        "refresh-token",
    ] {
        cases.push(format!("my former {term} was sample"));
        cases.push(format!("our {term} from sample to example"))
    }
    for prefix in [
        "sk-",
        "ghp_",
        "gho_",
        "ghu_",
        "ghs_",
        "ghr_",
        "github_pat_",
        "bearer ",
    ] {
        cases.push(format!("{prefix}{}", "x".repeat(15)))
    }
    cases.push("-----BEGIN SAMPLE PRIVATE KEY-----".into());
    for pad in [0, 1, 255, 2046, 2048, 4096] {
        for (i, line) in cases.iter().enumerate() {
            for variant in [line.to_owned(), line.to_uppercase(), line.to_lowercase()] {
                let sample = format!("{} {variant}", "x".repeat(pad));
                let expected = sensitive_full(&sample);
                if i >= neutral {
                    assert!(expected, "missing recognition case {i}")
                }
                assert_eq!(sensitive(&sample), expected, "case {i}, pad {pad}")
            }
        }
    }
}
pub fn private(t: &str) -> bool {
    sensitive(t) || no_save(t)
}
/// Some users put a single explicitly requested fact first and disclaim the
/// rest as background. Keep only the exact leading span. An unrestricted
/// refusal anywhere still vetoes the turn, including every quoted source and
/// all surrounding context. This narrow exception applies to capture only.
fn capture_text(text: &str) -> Option<&str> {
    if sensitive(text) {
        return None;
    }
    if !no_save(text) {
        return Some(text);
    }
    static LEAD: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(r"^\s*(?:请|请你|请帮我|帮我|麻烦)?(?:记住|记下|保存|记录一下)").unwrap()
    });
    static HEADER: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(
        r"(?:以下|如下|这条|这个|本项|本项目|本次|我的|我们的)[^。？！，,：:\n]{0,20}(?:约定|规则|规范|要求|事实|偏好|设置|决定|事项|安排|内容|信息)(?:如下)?[。：:\n]$"
    ).unwrap()
    });
    static EXCLUDED: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(
        r"^(?:(?:说明|备注|消息|补充|文档|原文|下文|上文)(?:中|里)?的?)?(?:其他|其它|其余|剩余|额外)(?:文字|信息|补充|说明|部分|内容|句子|段落|材料)(?:(?:只|仅|均|都)?(?:是|作|作为)[^不别。！？；\n]{0,24}(?:背景|解释|说明|补充|示例|上下文))?[，, ]*(?:并)?(?:不是|不属于|不算)(?:要|需要|要求|希望)?(?:保存|记录|记住|提炼|存储)(?:的(?:规则|信息|内容|约定|要求|事实|偏好|部分|事项|材料)?)?[。！]?$"
    ).unwrap()
    });
    if !LEAD.is_match(text) {
        return None;
    }
    let mut parts = text.split_inclusive(['。', '！', '？', '\n']);
    let lead = parts.next()?;
    let end = if HEADER.is_match(lead) {
        let fact = parts.next()?;
        if fact.trim().is_empty() || fact.contains('？') {
            return None;
        }
        lead.len() + fact.len()
    } else {
        lead.len()
    };
    let approved = &text[..end];
    if no_save(approved) || approved.contains('？') || approved.trim_end().ends_with(['：', ':'])
    {
        return None;
    }
    let mut scoped = false;
    for line in parts {
        if EXCLUDED.is_match(line.trim()) {
            scoped = true;
        } else if no_save(line) {
            return None;
        }
    }
    scoped.then_some(approved)
}

#[test]
fn scope_disclaimer_never_forwards_the_disclaimed_text() {
    for intro in [
        "请记住这个项目的固定约定。",
        "请记住本次安排如下。",
        "请记住：",
    ] {
        for subject in ["其余内容", "其他文字", "剩余说明", "额外信息"] {
            for duration in [4, 35, 901] {
                let approved = format!("{intro}每 {duration} 天归档一次。");
                let text = format!(
                    "{approved}今天的示例来自档案组。{subject}只是说明，不属于需要记录的内容。"
                );
                assert_eq!(capture_text(&text), Some(approved.as_str()));
                assert!(private(&text));
                for veto in [
                    "请勿提炼整次对话。",
                    "不要保存本轮。",
                    "请不要记录上述内容。",
                    "Never save this.",
                    "我的密码是示例。",
                ] {
                    assert_eq!(capture_text(&format!("{text}{veto}")), None);
                    assert_eq!(capture_text(&format!("{veto}{text}")), None);
                }
            }
        }
    }
}
pub fn accept(db: &mut Connection, key: &str, sid: &str, msg: &Value, chars: usize) -> Result<()> {
    let raw = s(msg, "text");
    let mid = s(msg, "id");
    let id = archive::source_id(&json!({"role":"user","sessionId":sid,"messageId":mid,"text":raw}));
    let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
    if tx
        .prepare("SELECT 1 FROM denied WHERE id=?")?
        .exists([&id])?
    {
        return Ok(());
    }
    let data = json!({"id":id,"role":"user","sourceKind":"user","sessionId":sid,"projectKey":key,"text":raw,"messageId":mid,"textHash":sha(raw),"at":now()});
    let added = tx.execute(
        "INSERT OR IGNORE INTO sources VALUES(?,?,?,?)",
        params![id, key, sid, data.to_string()],
    )?;
    if added == 0 {
        return Ok(());
    }
    let mut start = 0;
    let mut ordinal = 0;
    while start < raw.len() {
        let tail = &raw[start..];
        let (_, len) = ranges::cut(tail, chars, true);
        let task = format!("cap_{}", &sha(format!("{key}-{id}-{ordinal}"))[..24]);
        let range = json!({"start":start,"end":start+len,"sourceIds":[id],"selection":msg["selection"],"createdAt":now()});
        tx.execute("INSERT INTO tasks(id,scope,sid,src,state,due,part,data) VALUES(?,?,?,?,'pending',0,?,?)",params![task,key,sid,id,ordinal,range.to_string()])?;
        start += len;
        ordinal += 1;
    }
    tx.commit()?;
    Ok(())
}
fn explicit(text: &str) -> bool {
    static ASK: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(r"(?i)^(?:麻烦|请|帮我|给我|请帮我|请你|你)?(?:长期|一直|永久)?(?:记住|记下|保存|记录一下)|^(?:please\s+)?(?:remember\b|save this\b|keep in mind\b)").unwrap()
    });
    ASK.is_match(text.trim_start()) || text.contains("请记住")
}
// Use only original messages whose content and project still match. Never
// trust a model-provided or legacy 'already applied' list across restarts.
fn prepare_prompt(
    db: &Connection,
    task: &str,
    source: &Value,
    range: &mut Value,
    read: bool,
) -> Result<String> {
    let chunk = segment(source, range)?;
    let raw = s(source, "text");
    let id = s(source, "id");
    let mut existing = vec![];
    let mut applied = vec![];
    let mut stmt=db.prepare_cached(
        "SELECT r.body FROM refs f JOIN revisions r ON r.seq=f.seq
         WHERE f.source=? AND r.scope=? AND r.head=1 AND r.status IN ('active','candidate')
         AND NOT EXISTS(SELECT 1 FROM barrier b WHERE b.scope=r.scope AND b.id=r.id AND b.rev>=r.rev)
         ORDER BY r.seq DESC")?;
    let mut rows = stmt.query([id, s(source, "projectKey")])?;
    while let Some(row) = rows.next()? {
        let v = parse(row.get(0)?)?;
        let body = s(&v, "content");
        if private(body) || !intent::valid_at(&v, None, false) || !recall::evidence(db, &v)? {
            continue;
        }
        if v["captureTaskId"] == task && norm(chunk).contains(body) {
            applied.push(body.to_string())
        } else if read && existing.len() < 6 && v["status"] == "active" {
            existing.push(v)
        }
    }
    applied.reverse();
    if read {
        change::existing(db, s(source, "projectKey"), chunk, &mut existing)?
    }
    let mut offered = json!({});
    for v in &existing {
        offered[s(v, "id")] = v["revision"].clone()
    }
    range["offered"] = offered;
    let mut context = vec![];
    if let Some(start) = range["start"].as_u64().filter(|n| *n > 0) {
        let before = raw.get(..start as usize).context("invalid head")?;
        context.push(json!({"sourceId":id,"role":"user","sourceKind":"user","text":extract::prefix(before,600)}));
    }
    Ok(extract::prompt(
        &json!({"maxItems":null,"context":context,"existing":existing,"applied":applied,
        "explicit":explicit(raw),"transcript":format!("[{id}] {chunk}")}),
    ))
}
fn apply_result(db: &mut Connection, request: &str, threshold: f64) -> Result<Value> {
    let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
    let (task,key,src,raw,range,outcome):(String,String,String,String,String,String)=tx.query_row(
 "SELECT t.id,t.scope,t.src,s.data,t.data,r.receipt FROM requests r JOIN tasks t ON t.id=r.task JOIN sources s ON s.id=t.src AND t.scope=s.scope WHERE r.id=? AND r.state='completed' AND t.state='received' AND NOT EXISTS(SELECT 1 FROM denied d WHERE d.id=t.src)",[request],|r|Ok((r.get(0)?,r.get(1)?,r.get(2)?,r.get(3)?,r.get(4)?,r.get(5)?)))?;
    let source = parse(raw)?;
    let policy = dispatch::policy(&tx, &key, s(&source, "sessionId"))?;
    if policy["write"] != true
        || policy["writeFrom"]
            .as_i64()
            .is_some_and(|at| source["at"].as_i64().unwrap_or(0) <= at)
    {
        tx.execute("UPDATE tasks SET state='blocked' WHERE id=?", [task])?;
        tx.commit()?;
        return Ok(json!({"status":"blocked"}));
    }
    let mut range = parse(range)?;
    let outcome = parse(outcome)?;
    let chunk = segment(&source, &range)?;
    let result = extract::decode(s(&outcome, "text"), Some(&Value::Null)).unwrap_or_default();
    let mut rejected = result["invalid"].as_u64().unwrap_or_default();
    let mut saved = 0;
    let normalized = norm(chunk);
    for item in result["items"].as_array().into_iter().flatten() {
        let original = norm(s(item, "content"));
        let quote = item["quotes"]
            .as_array()
            .into_iter()
            .flatten()
            .filter(|q| q["sourceId"] == src)
            .map(|q| s(q, "text"))
            .find(|t| !t.trim().is_empty() && chunk.contains(t) && norm(t).contains(&original));
        let Some(quote) = quote.filter(|_| !original.is_empty()) else {
            rejected += 1;
            continue;
        };
        let prepared = archive::prepare(item, "user", quote, "");
        let item = &prepared["item"];
        let content = norm(s(item, "content"));
        if content.is_empty()
            || private(&content)
            || !normalized.contains(&content)
            || prepared["needsOriginal"] == true && prepared["usedOriginal"] != true
            || item["scope"] != "project"
            || item["quoted"] == true
            || item["evidence"]
                .as_array()
                .is_some_and(|a| a.is_empty() || a.iter().any(|k| k != &src))
            || !matches!(s(item, "op"), "" | "ADD" | "UPDATE" | "SUPERSEDE")
        {
            rejected += 1;
            continue;
        }
        let hash = s(&prepared, "contentHash");
        if tx
            .prepare_cached("SELECT 1 FROM revisions WHERE scope=? AND hash=? AND head=1")?
            .exists([key.as_str(), hash])?
        {
            continue;
        }
        let observed = source["eventTime"]
            .as_i64()
            .or(source["at"].as_i64())
            .unwrap_or_default();
        let edit = matches!(s(item, "op"), "SUPERSEDE" | "UPDATE");
        let previous = if edit && policy["read"] == true {
            change::target(&tx, &key, &range, item, observed)?
        } else {
            None
        };
        if edit && previous.is_none() {
            rejected += 1;
            continue;
        }
        let id = format!("mem_{}", &sha(format!("{key}:{src}:{hash}"))[..24]);
        let mut v = store::record(&key, &id, &content);
        let kind = s(item, "kind");
        if matches!(kind, "preference" | "decision" | "fact" | "episode") {
            v["kind"] = json!(kind)
        }
        let confidence = item["confidence"].as_f64().unwrap_or(0.5).clamp(0., 1.);
        v["confidence"] = json!(confidence);
        v["status"] = json!(if confidence >= threshold {
            "active"
        } else {
            "candidate"
        });
        v["topic"] = item["topic"].clone();
        v["importance"] = json!(item["importance"].as_f64().unwrap_or(0.5).clamp(0., 1.));
        v["captureTaskId"] = json!(task);
        let offset = range["start"].as_u64().context("bad range")? as usize
            + chunk.find(quote).context("quote mismatch")?;
        let begin = s(&source, "text")[..offset].encode_utf16().count();
        let end = begin + quote.encode_utf16().count();
        v["sourceRefs"] = json!([{"sourceId":src,"role":"user","sourceKind":"user","sessionId":source["sessionId"],"messageId":source["messageId"],
            "at":source["at"],"eventTime":source["eventTime"],"from":begin,"to":end,"excerpt":quote}]);
        v["evidenceRole"] = json!("user");
        if observed > 0 {
            v["observedAt"] = json!(observed)
        }
        if let Some(old) = previous
            && v["status"] == "active"
        {
            if item["op"] == "UPDATE" {
                let patch = json!({"content":content,"sourceRefs":v["sourceRefs"],"observedAt":observed,"captureTaskId":task,
                    "confidence":v["confidence"],"evidenceRole":"user"});
                let next = records::revise(&old, &patch, now())?;
                store::append(&tx, &next)?;
                saved += 1;
                continue;
            }
            let next = records::revise(
                &old,
                &json!({"status":"superseded","validTo":observed}),
                now(),
            )?;
            store::append(&tx, &next)?;
            v["supersedesId"] = old["id"].clone();
            v["validFrom"] = json!(observed);
        }
        store::append(&tx, &v)?;
        saved += 1;
    }
    range["parsedAt"] = json!(now());
    range["completedAt"] = json!(now());
    let usage = receipts::usage(&outcome["usage"]);
    insights::record(
        &tx,
        &json!({"kind":"extract","at":now(),"calls":if range["legacy"]==true{0}else{1},"applied":saved,"items":result["items"].as_array().map_or(0,Vec::len),"providerInputTokens":usage["inputTokens"],"providerOutputTokens":usage["outputTokens"],"providerTotalTokens":usage["totalTokens"],"tokens":usage["totalTokens"]}),
    )?;
    range["applied"] = json!(saved);
    range["rejected"] = json!(rejected);
    let complete = rejected == 0
        && outcome["truncated"] != true
        && result["complete"] == true
        && result["items"].is_array();
    // Only continue a confirmed incomplete result with forward progress.
    // A retry remains opt-in. Unknown, blank and locked receipts stay local.
    let state = if complete {
        "done"
    } else if saved > 0
        && (result["complete"] == false || outcome["truncated"] == true)
        && range["locked"] != true
        && range["legacy"] != true
    {
        range["completionRound"] = json!(range["completionRound"].as_u64().unwrap_or(0) + 1);
        "retry"
    } else {
        "partial"
    };
    tx.execute(
        "UPDATE tasks SET state=?,due=0,data=? WHERE id=?",
        params![state, range.to_string(), task],
    )?;
    tx.commit()?;
    Ok(json!({"status":state,"applied":saved}))
}
fn segment<'a>(v: &'a Value, range: &Value) -> Result<&'a str> {
    let start = range["start"].as_u64().context("start")? as usize;
    let end = range["end"].as_u64().context("end")? as usize;
    let raw = s(v, "text");
    ensure!(v["textHash"] == sha(raw), "source changed");
    raw.get(start..end).context("invalid segment")
}
impl Engine {
    pub fn capture(&mut self, op: &str, i: &Value) -> Result<Value> {
        match op {
            "event" => {
                let session = &i["session"];
                let key = identity(session)?;
                let sid = s(session, "id");
                let pair = (key.clone(), sid.to_string());
                if i["type"] == "assistant/message"
                    && let Some(report) = self.reports.get_mut(&pair)
                    && report["outcome"] != "aborted"
                {
                    let message = &i["data"]["message"];
                    if message["role"] == "assistant"
                        && message["source"]["kind"] == "assistant"
                        && !i["seq"]
                            .as_i64()
                            .zip(report["seq"].as_i64())
                            .is_some_and(|(a, b)| a < b)
                    {
                        let answer = norm(&text(&message["content"]));
                        // A no-save request is eligible for live feedback only.
                        // Retain no raw answer in its transient report.
                        let private = report["private"] == true;
                        let questions = report["questions"]
                            .as_array()
                            .context("questions")?
                            .iter()
                            .map(history::fields::descriptor)
                            .collect::<Vec<_>>();
                        for (index, p) in report["questions"]
                            .as_array_mut()
                            .into_iter()
                            .flatten()
                            .enumerate()
                        {
                            if let Some(result) = history::coverage::assess(p, &answer)
                                .or_else(|| history::fields::assess(p, &answer, index, &questions))
                            {
                                p["answerCoverage"] = result["answerCoverage"].clone();
                                p["answerExcerpt"] = if private {
                                    Value::Null
                                } else {
                                    result["answerExcerpt"].clone()
                                };
                                continue;
                            }
                            let hits = p["injected"].as_array().context("receipt")?;
                            if hits.is_empty() {
                                p["answerCoverage"] = json!("no-evidence");
                                continue;
                            }
                            let match_all = hits.iter().all(|h| {
                                let snippet =
                                    s(h, "text").split_once("] ").map_or(s(h, "text"), |x| x.1);
                                if s(p, "query").contains("几点") {
                                    static CLOCK: LazyLock<Regex> = LazyLock::new(|| {
                                        Regex::new(r"[0-9]{1,2}[:：][0-9]{2}").unwrap()
                                    });
                                    if let Some(time) = CLOCK.find(snippet) {
                                        return CLOCK
                                            .find_iter(&answer)
                                            .last()
                                            .is_some_and(|m| m.as_str() == time.as_str());
                                    }
                                }
                                // A schedule and a retention period often share one sentence.
                                // A reply to a duration question need not repeat the clock.
                                if s(p, "query").contains("保留") {
                                    static RETENTION: LazyLock<Regex> = LazyLock::new(|| {
                                        Regex::new(r"保留(?:期限|期)?(?:限)?(?:为|是|设置为)?\s*([0-9]+)\s*(分钟|小时|天|周|个月|年)").unwrap()
                                    });
                                    static DURATION: LazyLock<Regex> = LazyLock::new(|| {
                                        Regex::new(r"([0-9]+)\s*(分钟|小时|天|周|个月|年)").unwrap()
                                    });
                                    static NEGATION: LazyLock<Regex> = LazyLock::new(|| {
                                        Regex::new(r"并非|不是|不对|不确定|未核实|不再|无需|不保留|不应|不超过|[?？]").unwrap()
                                    });
                                    if let Some(period)=RETENTION.captures(snippet) {
                                        if NEGATION.is_match(&answer) {return false}
                                        let mut found=false;
                                        for duration in DURATION.captures_iter(&answer) {
                                            if duration[1]!=period[1] || duration[2]!=period[2] {return false}
                                            found=true
                                        }
                                        return found;
                                    }
                                }
                                if answer.contains(snippet) {
                                    return true;
                                }
                                let numbers = snippet
                                    .split(|c: char| !c.is_ascii_digit())
                                    .filter(|n| !n.is_empty())
                                    .collect::<Vec<_>>();
                                !numbers.is_empty()
                                    && numbers.iter().all(|n| {
                                        answer.split(|c: char| !c.is_ascii_digit()).any(|x| x == *n)
                                    })
                            });
                            p["answerCoverage"] =
                                json!(if match_all { "covered" } else { "unverified" });
                        }
                        history::quantity::assess(report, &answer);
                    }
                }
                if i["type"] == "turn/end" {
                    if let Some(r) = self.reports.get(&pair)
                        && i["seq"]
                            .as_i64()
                            .zip(r["seq"].as_i64())
                            .is_some_and(|(end, start)| end <= start)
                    {
                        return Ok(Value::Null);
                    }
                    self.once.remove(&pair);
                    if let Some(report) = self.reports.get_mut(&pair) {
                        history::fields::finish(
                            report,
                            i["data"]["reason"]["kind"]
                                .as_str()
                                .is_some_and(|kind| kind != "completed"),
                        );
                        if report["private"] != true
                            && self.settings["injectEnabled"] == true
                            && dispatch::policy(&self.db, &key, sid)?["write"] == true
                        {
                            // An ordinary task resets current usage but keeps the last
                            // actual query for the history tab. Never carry stale evidence.
                            let mut durable = report.clone();
                            if report["routine"] == true
                                && let Some(mut last) = recall::checked_report(&self.db, &key, sid)?
                            {
                                last["contextUsage"] = report["contextUsage"].clone();
                                last["usageAt"] = report["at"].clone();
                                durable = last;
                            }
                            self.db.execute("INSERT INTO reports VALUES(?,?,?) ON CONFLICT(scope,sid) DO UPDATE SET data=excluded.data WHERE coalesce(json_extract(excluded.data,'$.usageAt'),json_extract(excluded.data,'$.at'))>=coalesce(json_extract(reports.data,'$.usageAt'),json_extract(reports.data,'$.at'))",params![key,sid,durable.to_string()])?;
                            if recall::valid_report(&self.db, &key, &durable)? {
                                let _ = reports::publish(&self.db, sid, &durable);
                            }
                        }
                        if report["counted"] != true
                            && report["private"] != true
                            && report["reason"] != "disabled"
                        {
                            let usage = &report["contextUsage"];
                            insights::record(
                                &self.db,
                                &json!({"kind":"inject","at":report["at"],"tokens":usage["tokens"],"items":usage["items"],"budget":usage["maxTokens"]}),
                            )?;
                            report["counted"] = json!(true);
                        }
                    }
                }
                if !self.permission(&key, sid, "write") || self.settings["captureEnabled"] != true {
                    self.pending.remove(&pair);
                    return Ok(Value::Null);
                }
                match s(i, "type") {
                    "turn/start" => {
                        self.pending.remove(&pair);
                    }
                    "user/message" if native(&i["data"]) => {
                        let msg = &i["data"];
                        let t = text(&msg["content"]);
                        let row = capture_text(&t)
                            .filter(|_| !s(msg, "id").is_empty())
                            .map_or(Value::Null, |approved| json!({"id":msg["id"],"text":approved,"selection":i["selection"]}));
                        self.pending.entry(pair).or_default().push(row);
                    }
                    "turn/end" => {
                        let rows = self.pending.remove(&pair).unwrap_or_default();
                        if i["data"]["reason"]["kind"] != "completed"
                            || rows.iter().any(Value::is_null)
                        {
                            return Ok(Value::Null);
                        }
                        let min = self.config["capture"]["minTurnChars"]
                            .as_u64()
                            .unwrap_or(200) as usize;
                        let chars = self.config["extraction"]["maxInputTokens"]
                            .as_u64()
                            .unwrap_or(12000)
                            .max(1) as usize;
                        for msg in rows {
                            let t = s(&msg, "text");
                            if t.chars().count() >= min || explicit(t) {
                                accept(&mut self.db, &key, sid, &msg, chars)?;
                            }
                        }
                        return Ok(json!({"wake":true}));
                    }
                    _ => {}
                }
                Ok(Value::Null)
            }
            "poll" | "replay_local" => {
                if self.settings["captureEnabled"] != true
                    || self.config["capture"]["automatic"] == false
                    || self.config["capture"]["maxCallsPerDay"]
                        .as_i64()
                        .is_some_and(|v| v < 1)
                {
                    return Ok(Value::Null);
                }
                let tx = self
                    .db
                    .transaction_with_behavior(TransactionBehavior::Immediate)?;
                let ready:Option<String>=tx.query_row("SELECT r.id FROM requests r JOIN tasks t ON t.id=r.task WHERE r.state='completed' AND t.state='received' LIMIT 1",[],|r|r.get(0)).optional()?;
                if let Some(id) = ready {
                    drop(tx);
                    apply_result(
                        &mut self.db,
                        &id,
                        self.config["capture"]["autoApproveConfidence"]
                            .as_f64()
                            .unwrap_or(0.75),
                    )?;
                    return Ok(if op == "replay_local" {
                        json!(true)
                    } else {
                        Value::Null
                    });
                }
                if op == "replay_local" {
                    return Ok(json!(false));
                }
                let selected=tx.query_row("SELECT t.id,t.attempt,t.data,s.data FROM tasks t JOIN sources s ON t.src=s.id AND t.scope=s.scope WHERE (t.state='pending' OR (t.state='retry' AND ?)) AND t.due<=? AND NOT EXISTS(SELECT 1 FROM denied d WHERE d.id=s.id) ORDER BY t.due,t.rowid LIMIT 1",params![self.settings["captureAutoRetry"]==true,now()],|r|Ok((r.get::<_,String>(0)?,r.get::<_,i64>(1)?,r.get::<_,String>(2)?,r.get::<_,String>(3)?))).optional()?;
                let Some((task, attempt, range, source)) = selected else {
                    return Ok(Value::Null);
                };
                let source = parse(source)?;
                let mut range = parse(range)?;
                let p = dispatch::policy(&tx, s(&source, "projectKey"), s(&source, "sessionId"))?;
                if p["write"] != true
                    || p["writeFrom"]
                        .as_i64()
                        .is_some_and(|at| source["at"].as_i64().unwrap_or(0) <= at)
                    || private(s(&source, "text"))
                {
                    tx.execute("UPDATE tasks SET state='blocked' WHERE id=?", [task])?;
                    tx.commit()?;
                    return Ok(Value::Null);
                }
                let pinned = &self.config["extraction"];
                let prior = &range["selection"];
                let current = &i["selection"];
                // A removed model is never repaired by sending the exact same
                // job to it forever. Explicit routes win. Never silently move
                // a session's data to a different provider.
                let rejected = range["httpStatus"] == 404
                    || matches!(
                        s(&range, "error"),
                        "UNKNOWN_MODEL" | "UNKNOWN_PROVIDER" | "NO_AUTHORIZATION"
                    );
                let compatible =
                    s(prior, "provider").is_empty() || prior["provider"] == current["provider"];
                let route = if rejected && compatible {
                    [pinned, current, prior]
                } else {
                    [pinned, prior, current]
                }
                .into_iter()
                .find(|r| !s(r, "provider").is_empty() && !s(r, "model").is_empty())
                .map(|r| json!({"provider":r["provider"],"model":r["model"]}))
                .unwrap_or_default();
                range["lastCallAt"] = json!(now());
                range["route"] = route.clone();
                range["holder"] = json!(self.dispatch.as_ref().context("dispatch owner")?.nonce);
                let prompt = prepare_prompt(&tx, &task, &source, &mut range, p["read"] == true)?;
                let id = sha(format!("{task}:{attempt}"));
                tx.execute(
                    "INSERT INTO requests VALUES(?,?,'requested',?,NULL)",
                    params![id, task, now()],
                )?;
                tx.execute(
                    "UPDATE tasks SET state='requested',attempt=attempt+1,data=? WHERE id=?",
                    params![range.to_string(), task],
                )?;
                tx.commit()?;
                Ok(
                    json!({"id":id,"task":task,"sessionId":source["sessionId"],"provider":route["provider"],"model":route["model"],"reasoningEffort":self.config["extraction"]["reasoningEffort"],"prompt":prompt}),
                )
            }
            "settle" => {
                let id = s(i, "id");
                let tx = self
                    .db
                    .transaction_with_behavior(TransactionBehavior::Immediate)?;
                let (state,saved,task,attempt):(String,Option<String>,String,i64)=tx.query_row("SELECT r.state,r.receipt,t.id,t.attempt FROM requests r JOIN tasks t ON r.task=t.id WHERE r.id=?",[id],|r|Ok((r.get(0)?,r.get(1)?,r.get(2)?,r.get(3)?)))?;
                if state != "requested" {
                    ensure!(saved == Some(i.to_string()), "receipt conflict");
                    return Ok(json!({"replayed":true}));
                }
                if !tx.prepare("SELECT 1 FROM tasks WHERE id=? AND state='requested' AND NOT EXISTS(SELECT 1 FROM denied WHERE id=tasks.src)")?.exists([&task])?{
 tx.execute("UPDATE requests SET state='revoked' WHERE id=?",[id])?;tx.commit()?;return Ok(json!({"status":"blocked"}))}
                let (request, task_status) = if i["text"].is_string() {
                    ("completed", "received")
                } else if i["notSent"] == true {
                    ("not-sent", "retry")
                } else if i["status"] == 404
                    || i["status"] == 429
                    || matches!(s(i, "error"), "UNKNOWN_MODEL" | "UNKNOWN_PROVIDER")
                {
                    ("failed", "retry")
                } else {
                    ("unknown", "unknown")
                };
                let wait = repair::delay(attempt - 1);
                tx.execute(
                    "UPDATE requests SET state=?,receipt=? WHERE id=?",
                    params![request, i.to_string(), id],
                )?;
                tx.execute("UPDATE tasks SET state=?,due=?,data=json_set(data,'$.error',?,'$.httpStatus',?,'$.resultReceivedAt',?) WHERE id=?",params![task_status,now()+wait,i["error"].as_str(),i["status"].as_i64(),now(),task])?;
                tx.commit()?;
                if request == "completed" {
                    apply_result(
                        &mut self.db,
                        id,
                        self.config["capture"]["autoApproveConfidence"]
                            .as_f64()
                            .unwrap_or(0.75),
                    )
                } else {
                    Ok(json!({"status":task_status}))
                }
            }
            _ => bail!("invalid operation"),
        }
    }
}

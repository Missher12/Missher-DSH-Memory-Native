//! Build a page from authorized nodes only. Identity, links and tag chains
//! are resolved before rendering so an off-page target can still be named.
use super::*;
use crate::history::rx;
use std::collections::{BTreeMap, HashSet};

fn decode(raw: &str) -> String {
    if !raw.contains('%') {
        return raw.to_owned();
    }
    let bytes = raw.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%' {
            let Some(code) = raw
                .get(i + 1..i + 3)
                .and_then(|v| u8::from_str_radix(v, 16).ok())
            else {
                return raw.to_owned();
            };
            out.push(code);
            i += 3
        } else {
            out.push(bytes[i]);
            i += 1
        }
    }
    String::from_utf8(out).unwrap_or_else(|_| raw.to_owned())
}
pub fn links(text: &str) -> Vec<String> {
    if !text.contains('[') {
        return vec![];
    }
    let text = rx!(r"(?s)```.*?```|~~~.*?~~~|`[^`]*`").replace_all(text, "");
    let mut out = vec![];
    let mut seen = HashSet::new();
    let mut add = |t: &str| {
        let raw = decode(t.trim());
        let key = raw.split('#').next().unwrap_or("").trim();
        if !key.is_empty()
            && !key.starts_with("//")
            && !rx!(r"(?i)^[a-z][a-z0-9+.-]*:").is_match(key)
            && seen.insert(key.to_owned())
        {
            out.push(key.to_owned());
        }
    };
    for m in rx!(r"\[\[([^\]|#]+)(?:[|#][^\]]*)?\]\]").captures_iter(&text) {
        add(&m[1]);
    }
    for m in rx!(r#"\[[^\[\]]+\]\((?:<([^>]+)>|([^\s)]+))(?:\s+"[^"]*")?\)"#).captures_iter(&text) {
        if text[..m.get(0).unwrap().start()].ends_with('!') {
            continue;
        }
        add(m.get(1).or_else(|| m.get(2)).unwrap().as_str())
    }
    out
}
fn strings(v: &Value) -> impl Iterator<Item = &str> {
    v.as_array().into_iter().flatten().filter_map(Value::as_str)
}
fn topic(row: &Value) -> &str {
    let t = s(row, "topic").trim();
    if t.is_empty() { "未分类" } else { t }
}
fn fold(t: &str) -> String {
    let lower = t.to_lowercase();
    lower.strip_suffix(".md").unwrap_or(&lower).to_owned()
}
struct Node<'a> {
    id: String,
    kind: &'static str,
    label: &'a str,
    topic: &'a str,
    row: &'a Value,
    links: Vec<String>,
}
struct Edge {
    a: String,
    b: String,
    kind: &'static str,
    label: Option<String>,
}
impl Edge {
    fn new(a: &str, b: &str, kind: &'static str, label: Option<&str>) -> Self {
        Self {
            a: a.into(),
            b: b.into(),
            kind,
            label: label.map(str::to_owned),
        }
    }
}
pub fn build(records: &[Value], notes: &[Value], traits: &[Value], opt: &Value) -> Value {
    let limit = opt["maxNodes"]
        .as_u64()
        .or_else(|| opt["limit"].as_u64())
        .unwrap_or(400)
        .max(10) as usize;
    let mut list = records
        .iter()
        .filter(|v| v["id"].is_string() && v["status"] != "deleted")
        .collect::<Vec<_>>();
    list.sort_by(|a, b| {
        b["updatedAt"]
            .as_i64()
            .cmp(&a["updatedAt"].as_i64())
            .then_with(|| s(a, "id").cmp(s(b, "id")))
    });
    let mut nodes = Vec::with_capacity(list.len() + notes.len() + traits.len());
    let mut hubs = BTreeMap::<String, usize>::new();
    let mut aliases = HashMap::<String, Vec<usize>>::new();
    let mut edges = vec![];
    let mut ids = HashMap::<String, usize>::new();
    for row in list {
        let id = s(row, "id");
        if ids.contains_key(id) {
            continue;
        }
        let name = topic(row);
        *hubs.entry(format!("topic:{name}")).or_default() += 1;
        ids.insert(id.into(), nodes.len());
        aliases.entry(fold(id)).or_default().push(nodes.len());
        let label = s(row, "content");
        nodes.push(Node {
            id: id.into(),
            kind: "memory",
            label,
            topic: name,
            row,
            links: links(label),
        });
    }
    let memories = nodes.len();
    for row in notes {
        let file = s(row, "file");
        let name = topic(row);
        let id = format!(
            "{}:{file}",
            if row["source"] == "vault" {
                "vault"
            } else {
                "note"
            }
        );
        if ids.contains_key(&id) {
            continue;
        }
        ids.insert(id.clone(), nodes.len());
        let label = row["title"].as_str().unwrap_or(file);
        let hub = format!("topic:{name}");
        hubs.entry(hub.clone()).or_default();
        for alias in [file, label.trim_start_matches('#').trim()]
            .into_iter()
            .chain(strings(&row["aliases"]))
        {
            if alias.is_empty() {
                continue;
            }
            let dest = aliases.entry(fold(alias)).or_default();
            if dest.last() != Some(&nodes.len()) {
                dest.push(nodes.len())
            }
        }
        let parent = s(row, "memoryId");
        let target = if ids.get(parent).is_some_and(|i| *i < memories) {
            parent
        } else {
            &hub
        };
        edges.push(Edge::new(&id, target, "knowledge", None));
        let links = if row["links"].is_array() {
            strings(&row["links"]).map(str::to_string).collect()
        } else {
            links(s(row, "body"))
        };
        nodes.push(Node {
            id,
            kind: "note",
            label,
            topic: name,
            row,
            links,
        });
    }
    let note_count = nodes.len() - memories;
    for row in traits {
        let id = format!("trait:{}", s(row, "id"));
        if ids.contains_key(&id) {
            continue;
        }
        hubs.entry("topic:用户画像".into()).or_default();
        for e in row["evidence"].as_array().into_iter().flatten() {
            let dest = s(e, "id");
            if ids.get(dest).is_some_and(|i| *i < memories) {
                edges.push(Edge::new(&id, dest, "profile", None))
            }
        }
        ids.insert(id.clone(), nodes.len());
        nodes.push(Node {
            id,
            kind: "trait",
            label: s(row, "statement"),
            topic: "用户画像",
            row,
            links: vec![],
        })
    }
    let mut unknown = vec![];
    let mut seen = HashSet::new();
    for node in &nodes {
        for name in &node.links {
            let key = fold(name);
            if let Some(matches) = aliases
                .get(&key)
                .or_else(|| aliases.get(key.rsplit('/').next()?))
            {
                for j in matches {
                    edges.push(Edge::new(&node.id, &nodes[*j].id, "wiki", Some(name)))
                }
            } else {
                let mut id = format!("topic:{name}");
                if !hubs.contains_key(&id) {
                    id = format!("unresolved:{name}");
                    if seen.insert(id.clone()) && !ids.contains_key(&id) {
                        unknown.push(name.to_owned())
                    }
                }
                edges.push(Edge::new(&node.id, &id, "wiki", Some(name)))
            }
        }
    }
    for label in &unknown {
        let id = format!("unresolved:{label}");
        hubs.entry("topic:未解析链接".into()).or_default();
        ids.insert(id.clone(), nodes.len());
        nodes.push(Node {
            id,
            kind: "unresolved",
            label,
            topic: "未解析链接",
            row: &Value::Null,
            links: vec![],
        })
    }
    let query = s(opt, "query").trim().to_lowercase();
    let filter = s(opt, "topic");
    let matches = nodes
        .iter()
        .filter(|n| {
            (filter.is_empty() || n.topic == filter)
                && (query.is_empty()
                    || [n.label, n.topic, &n.id, s(n.row, "body")]
                        .into_iter()
                        .chain(strings(&n.row["tags"]))
                        .any(|term| term.to_lowercase().contains(&query)))
        })
        .collect::<Vec<_>>();
    let total = matches.len();
    let mut offset = opt["offset"].as_u64().unwrap_or(0) as usize;
    if let Some(p) = matches.iter().position(|n| n.id == s(opt, "focus")) {
        offset = p / limit * limit
    }
    if offset >= total {
        offset = total.saturating_sub(1) / limit * limit
    }
    let end = total.min(offset.saturating_add(limit));
    let mut tags = HashMap::new();
    let mut page = vec![];
    let mut visible = HashSet::new();
    let mut included = HashSet::new();
    for n in &matches[offset..end] {
        let r = n.row;
        visible.insert(n.id.as_str());
        let hub = format!("topic:{}", n.topic);
        included.insert(hub.clone());
        let mut item = json!({"id":n.id,"type":n.kind,"label":n.label,"topic":n.topic,"links":n.links,"status":"active","kind":n.kind,"confidence":r["confidence"].as_f64().unwrap_or(0.5)});
        match n.kind {
            "memory" => {
                item["status"] = r["status"].clone();
                item["kind"] = r["kind"].clone();
                for tag in strings(&r["tags"]) {
                    if let Some(prev) = tags.insert(tag, n.id.as_str())
                        && prev != n.id
                    {
                        edges.push(Edge::new(prev, &n.id, "tag", Some(tag)))
                    }
                }
            }
            "note" => {
                item["source"] = json!(if r["source"] == "vault" {
                    "vault"
                } else {
                    "knowledge"
                });
                item["kind"] = item["source"].clone();
                item["confidence"] = json!(1)
            }
            "unresolved" => {
                item["status"] = json!("unresolved");
                item["confidence"] = json!(0)
            }
            _ => {}
        }
        if matches!(n.kind, "memory" | "trait") {
            edges.push(Edge::new(&hub, &n.id, "topic", None))
        }
        page.push(item)
    }
    let label = |id: &str| {
        ids.get(id)
            .map(|i| nodes[*i].label.to_owned())
            .unwrap_or_else(|| id.trim_start_matches("topic:").to_owned())
    };
    let mut shown = vec![];
    for edge in edges {
        if !visible.contains(edge.a.as_str()) && !visible.contains(edge.b.as_str()) {
            continue;
        }
        for id in [&edge.a, &edge.b] {
            if hubs.contains_key(id) {
                included.insert(id.clone());
            }
        }
        let mut item = json!({"source":edge.a,"target":edge.b,"sourceLabel":label(&edge.a),"targetLabel":label(&edge.b),"type":edge.kind});
        if let Some(t) = edge.label {
            item["label"] = json!(t)
        }
        shown.push(item)
    }
    let selected = hubs
        .iter()
        .filter(|(id, _)| included.contains(*id))
        .map(|(id, count)| json!({"id":id,"label":label(id),"type":"topic","count":count}))
        .collect::<Vec<_>>();
    json!({"focus":opt["focus"],"nodes":page,"edges":shown,"hubs":selected,"topicCount":hubs.len(),"memoryCount":memories,"noteCount":note_count,"tagCount":tags.len(),"total":total,"offset":offset,"limit":limit,"nextOffset":(end<total).then_some(end),"truncated":end<total})
}

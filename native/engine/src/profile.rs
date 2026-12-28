//! Reconstruct the preference view from authorized, live records. Similarity
//! is measured against the original (highest-confidence) representative.
use super::*;
use std::collections::{BTreeSet, HashSet};
type Words = HashSet<String>;
type Partition = (bool, BTreeSet<String>);
fn partition(t: &str) -> Partition {
    static NEG: LazyLock<Regex> =
        LazyLock::new(|| Regex::new(r"(?i)不|没|别|勿|禁止|never|\bnot\b|\bno\b").unwrap());
    static NUM: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"\d+(?:\.\d+)?").unwrap());
    (
        NEG.is_match(t),
        NUM.find_iter(t).map(|m| m.as_str().to_owned()).collect(),
    )
}
fn opposed(a: &str, b: &str) -> bool {
    [
        ("深", "浅"),
        ("暗", "亮"),
        ("可写", "只读"),
        ("启用", "禁用"),
        ("允许", "禁止"),
        ("必须", "不必"),
        ("需要", "无需"),
        ("喜欢", "讨厌"),
        ("增", "减"),
        ("快", "慢"),
        ("大", "小"),
        ("多", "少"),
        ("开", "关"),
    ]
    .iter()
    .any(|(x, y)| a.contains(x) && b.contains(y) || a.contains(y) && b.contains(x))
}
fn words(t: &str) -> Words {
    let mut words = search::tokenize(t, true)
        .into_iter()
        .filter(|word| word.encode_utf16().count() > 1)
        .collect::<Words>();
    if words.is_empty() {
        words.insert(format!("\0{}", t.trim()));
    }
    words
}
struct Trait {
    value: Value,
    tokens: Words,
}
impl Trait {
    fn matches(&self, t: &str, topic: &str, tokens: &Words) -> bool {
        let text = s(&self.value, "statement");
        if opposed(text, t) {
            return false;
        }
        if text.trim() == t.trim() {
            return true;
        }
        let prev = s(&self.value, "topic");
        let threshold = if !prev.is_empty() && !topic.is_empty() {
            if prev != topic {
                return false;
            }
            50
        } else {
            62
        };
        if self.tokens.len().min(tokens.len()) * 100
            < threshold * self.tokens.len().max(tokens.len())
        {
            return false;
        }
        let shared = self.tokens.intersection(tokens).count();
        shared * 100 >= threshold * (self.tokens.len() + tokens.len() - shared)
    }
    fn add(&mut self, r: &Value, stamp: i64) {
        let item = &mut self.value;
        if item["topic"].is_null() && !s(r, "topic").is_empty() {
            item["topic"] = r["topic"].clone()
        }
        item["lastSeenAt"] = json!(item["lastSeenAt"].as_i64().unwrap_or(stamp).max(stamp));
        if item["importance"].as_f64().unwrap_or_default()
            < r["importance"].as_f64().unwrap_or_default()
        {
            item["importance"] = r["importance"].clone()
        }
        let evidence = item["evidence"].as_array_mut().unwrap();
        let index =
            evidence.partition_point(|e| e["updatedAt"].as_i64().unwrap_or_default() >= stamp);
        if index < 8 {
            evidence.insert(
                index,
                json!({"id":r["id"],"content":r["content"],"updatedAt":stamp}),
            );
            evidence.truncate(8)
        }
        item["evidenceCount"] = json!(evidence.len());
    }
}
#[derive(Default)]
struct Group {
    first: Option<usize>,
    postings: HashMap<String, Vec<usize>>,
}
fn cluster(records: &[Value], options: &Value, tokenize: impl Fn(&str) -> Words) -> Value {
    let at = options["now"].as_i64().unwrap_or_else(now);
    let limit = options["limit"].as_u64().unwrap_or(10) as usize;
    let mut rows = records
        .iter()
        .filter(|v| {
            v["kind"] == "preference"
                && v["status"] == "active"
                && v["confidence"].as_f64().is_some_and(|n| n >= 0.55)
        })
        .collect::<Vec<_>>();
    rows.sort_by(|a, b| {
        b["confidence"]
            .as_f64()
            .partial_cmp(&a["confidence"].as_f64())
            .unwrap()
    });
    let mut groups: HashMap<Partition, Group> = HashMap::new();
    let mut traits: Vec<Trait> = vec![];
    for row in rows {
        let t = s(row, "content");
        let topic = s(row, "topic");
        let stamp = row["updatedAt"]
            .as_i64()
            .or(row["observedAt"].as_i64())
            .unwrap_or(at);
        let group = groups.entry(partition(t)).or_default();
        let mut tokens = Words::new();
        let mut selected = None;
        if let Some(first) = group.first {
            tokens = tokenize(t);
            let tr = &mut traits[first];
            if tr.tokens.is_empty() {
                tr.tokens = tokenize(s(&tr.value, "statement"))
            }
            if tr.matches(t, topic, &tokens) {
                selected = Some(first)
            } else {
                // A match must share at least half the query tokens. Ignore the
                // longest postings only for candidate discovery, then score full sets.
                let mut sets = tokens
                    .iter()
                    .map(|s| group.postings.get(s).map_or(&[][..], Vec::as_slice))
                    .collect::<Vec<_>>();
                sets.sort_unstable_by_key(|list| list.len());
                let prefix = sets.len() / 2 + 1;
                let candidates = sets
                    .into_iter()
                    .take(prefix)
                    .flatten()
                    .copied()
                    .collect::<BTreeSet<_>>();
                selected = candidates
                    .into_iter()
                    .find(|&i| traits[i].matches(t, topic, &tokens));
            }
        }
        let index=selected.unwrap_or_else(||{
 let i=traits.len();
 if group.first.is_none(){group.first=Some(i)}else{for word in &tokens{group.postings.entry(word.clone()).or_default().push(i)}}
 let value=json!({"id":format!("trait_{}",i+1),"kind":"preference","statement":t,"topic":(!topic.is_empty()).then_some(topic),"confidence":row["confidence"],"importance":row["importance"].as_f64().unwrap_or(0.5),"lastSeenAt":stamp,"evidence":[]});
 traits.push(Trait{tokens,value});i
 });
        traits[index].add(row, stamp)
    }
    let mut result = traits
        .into_iter()
        .map(|tr| {
            let mut v = tr.value;
            let confidence = (v["confidence"].as_f64().unwrap().min(1.) * 100.).round() / 100.;
            let age = at
                .saturating_sub(v["lastSeenAt"].as_i64().unwrap_or(at))
                .max(0) as f64;
            v["confidence"] = json!(confidence);
            v["score"] =
                json!((confidence * 0.5f64.powf(age / (60. * 86400000.)) * 1000.).round() / 1000.);
            v
        })
        .collect::<Vec<_>>();
    result.sort_by(|a, b| {
        b["score"]
            .as_f64()
            .partial_cmp(&a["score"].as_f64())
            .unwrap()
            .then_with(|| {
                b["confidence"]
                    .as_f64()
                    .partial_cmp(&a["confidence"].as_f64())
                    .unwrap()
            })
    });
    let n = result.len();
    result.truncate(limit);
    json!({"traits":result,"total":n,"generatedAt":at})
}
// Optional verification trace for consumers implementing Unicode normalization on a different runtime.
pub(crate) fn trace(records: &[Value], options: &Value) -> Value {
    use unicode_normalization::UnicodeNormalization;
    let normalized = std::cell::RefCell::new(Vec::new());
    let profile = cluster(records, options, |text| {
        normalized
            .borrow_mut()
            .push((text.to_owned(), text.nfkc().collect::<String>()));
        words(text)
    });
    json!({"profile":profile,"normalizations":normalized.into_inner()})
}
pub fn derive(records: &[Value], options: &Value) -> Value {
    cluster(records, options, words)
}
pub fn lines(items: &[Value], options: &Value) -> Value {
    let mut budget = options["maxChars"].as_u64().unwrap_or(600) as usize;
    let mut lines = vec![];
    for v in items
        .iter()
        .take(options["limit"].as_u64().unwrap_or(3) as usize)
    {
        let mut line = format!("- [{}] {}", s(v, "kind"), s(v, "statement"));
        if options["compact"] != true {
            line.push_str(&format!(
                "（置信度 {:.2}，{} 条证据）",
                v["confidence"].as_f64().unwrap_or_default(),
                v["evidenceCount"]
            ))
        }
        let len = line.encode_utf16().count();
        if len > budget {
            break;
        }
        budget = budget.saturating_sub(len + 1);
        lines.push(line);
    }
    json!(lines)
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn numbered_groups_tokenize_only_collisions() {
        for n in [2, 9, 30, 180, 500] {
            let mut records=(0..n).map(|k|json!({"id":k,"status":"active","kind":"preference","content":format!("归档保留 {} 天",9000+k),"confidence":0.92})).collect::<Vec<_>>();
            let mut duplicate = records[n / 2].clone();
            duplicate["id"] = json!("again");
            duplicate["content"] = json!(format!("{}。", s(&duplicate, "content")));
            records.push(duplicate);
            let calls = std::cell::Cell::new(0);
            let view = cluster(&records, &json!({"limit":n}), |t| {
                calls.set(calls.get() + 1);
                words(t)
            });
            assert_eq!(view["total"], n);
            assert_eq!(calls.get(), 2);
            assert_eq!(view["traits"][n / 2]["evidenceCount"], 2)
        }
    }
}

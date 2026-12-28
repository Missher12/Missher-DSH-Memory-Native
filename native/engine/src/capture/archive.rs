//! Read legacy capture journals without altering an input byte. Positions
//! are byte offsets (including CR in CRLF), not code-point positions.
use super::*;
use history::rx;
pub(crate) fn source_id(input: &Value) -> String {
    let role = if input["role"] == "user" {
        "user"
    } else {
        "assistant"
    };
    let msg = s(input, "messageId");
    let text = s(input, "text");
    let (kind, value) = if !msg.is_empty() {
        ("message-id", msg.to_owned())
    } else if let Some(n) = input["eventSeq"].as_i64() {
        ("event-seq", n.to_string())
    } else if let Some(n) = input["eventTime"].as_f64() {
        ("event-time", n.floor().to_string())
    } else {
        ("content-fallback", format!("{role}:{text}"))
    };
    let hash = sha([s(input, "sessionId"), role, kind, &value, text].join("\0"));
    format!("src_{}", &hash[..24])
}
fn scan(raw: &str, prefix: &str) -> Result<Value> {
    ensure!(
        matches!(prefix, "cap_" | "turn_" | "rep_"),
        "unknown ledger"
    );
    let mut pos = 0;
    let mut corrupt = 0;
    let mut superseded = 0;
    let mut map = HashMap::<String, usize>::new();
    let mut rows: Vec<Value> = vec![];
    for line in raw.split('\n') {
        let offset = pos;
        pos += line.len() + 1;
        if line.trim().is_empty() {
            continue;
        }
        let Ok(row) = serde_json::from_str::<Value>(line) else {
            corrupt += 1;
            continue;
        };
        let id = s(&row, "id");
        let rev = row["revision"].as_i64().unwrap_or(1);
        if !id.strip_prefix(prefix).is_some_and(|d| {
            d.len() == 24 && d.bytes().all(|b| matches!(b,b'a'..=b'f'|b'0'..=b'9'))
        }) {
            corrupt += 1;
            continue;
        }
        let slot = *map.entry(id.to_owned()).or_insert(rows.len());
        let entry = json!({"offset":offset,"length":line.len(),"row":row});
        if slot == rows.len() {
            rows.push(entry)
        } else {
            superseded += 1;
            if rev >= rows[slot]["row"]["revision"].as_i64().unwrap_or(1) {
                rows[slot] = entry
            }
        }
    }
    Ok(json!({"rows":rows,"superseded":superseded,"corrupt":corrupt}))
}
fn grounded(item: &Value, quote: &str) -> bool {
    let neg = rx!(r"(?i)不|没|别|勿|禁止|never|\bnot\b|\bno\b");
    item["kind"] == "decision"
        || rx!(r"(?i)因为|由于|为了|原因是|because|in order to").is_match(s(item, "content"))
        || !quote.is_empty() && neg.is_match(quote) != neg.is_match(s(item, "content"))
}
pub(crate) fn prepare(item: &Value, role: &str, quote: &str, marker: &str) -> Value {
    let needed = grounded(item, quote);
    let replace =
        needed && role == "user" && !quote.is_empty() && quote.encode_utf16().count() <= 500;
    let mut next = item.clone();
    if replace {
        next["content"] = json!(quote);
        if !marker.is_empty() {
            next["tags"] = json!(
                item["tags"]
                    .as_array()
                    .into_iter()
                    .flatten()
                    .filter_map(Value::as_str)
                    .filter(|t| !t.contains(marker))
                    .collect::<Vec<_>>()
            );
            if s(item, "topic").contains(marker) {
                next["topic"] = Value::Null
            }
        }
    }
    json!({"item":next,"needsOriginal":needed,"usedOriginal":replace,"contentHash":sha(norm(s(&next,"content")))})
}
pub(crate) fn request(i: &Value) -> Result<Value> {
    match s(i, "action") {
        "compress" => {
            use std::io::Write;
            let text = i["text"].as_str().context("source text")?;
            let mut encoder =
                flate2::write::GzEncoder::new(Vec::new(), flate2::Compression::default());
            encoder.write_all(text.as_bytes())?;
            let data = encoder.finish()?;
            // A legacy metadata file may be switched to compressed only when
            // its data also passes the reader used by a complete v3 migration.
            let meta = json!({"textHash":sha(text),"textBytes":text.len()});
            ensure!(
                migration::source_text(&meta, data.as_slice())? == text,
                "compression mismatch"
            );
            Ok(json!(data))
        }
        "scan" => scan(s(i, "text"), s(i, "prefix")),
        "source" => Ok(json!(source_id(&i["message"]))),
        "prepare" => {
            let input = i["items"].as_array().context("items")?;
            if input.is_empty() {
                return Ok(json!({"applied":0,"rejected":0}));
            }
            Ok(Value::Array(
                input
                    .iter()
                    .map(|row| {
                        let proof = &row["proof"];
                        prepare(
                            &row["item"],
                            s(proof, "role"),
                            s(proof, "grounded"),
                            s(proof, "marker"),
                        )
                    })
                    .collect(),
            ))
        }
        _ => bail!("invalid archive request"),
    }
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn offsets_reopen_the_correct_revision() {
        for sep in ["\n", "\r\n"] {
            let id = format!("cap_{}", "a".repeat(24));
            let expected = json!({"id":id,"revision":7,"details":"中文🚦"});
            let data = format!(
                "broken{sep}{expected}{sep}{}",
                json!({"id":id,"revision":1})
            );
            let result = scan(&data, "cap_").unwrap();
            assert_eq!(result["corrupt"], 1);
            assert_eq!(result["superseded"], 1);
            let row = &result["rows"][0];
            let start = row["offset"].as_u64().unwrap() as usize;
            let end = start + row["length"].as_u64().unwrap() as usize;
            assert_eq!(
                serde_json::from_str::<Value>(&data[start..end]).unwrap(),
                expected
            )
        }
    }
}

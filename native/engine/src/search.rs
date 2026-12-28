use super::*;
use unicode_normalization::UnicodeNormalization;
pub fn cjk(c: char) -> bool {
    matches!(c as u32,0x3400..=0x4dbf|0x4e00..=0x9fff|0xf900..=0xfaff|0x3040..=0x30ff|0xac00..=0xd7af)
}
/// Stable query terms retain isolated characters and frequency. The on-disk
/// bigram projection remains separate from the exact user-facing tokenizer.
pub fn tokenize(text: &str, unique: bool) -> Vec<String> {
    let mut out = Vec::new();
    let mut run = Vec::new();
    let mut word = String::new();
    for c in text.nfkc().flat_map(char::to_lowercase).chain([' ']) {
        if !cjk(c) && !run.is_empty() {
            out.extend(run.iter().map(char::to_string));
            out.extend(run.windows(2).map(|two| two.iter().collect::<String>()));
            run.clear()
        }
        if c.is_ascii_alphanumeric() || c == '_' {
            word.push(c)
        } else {
            if !word.is_empty() {
                out.push(std::mem::take(&mut word))
            }
            if cjk(c) {
                run.push(c)
            }
        }
    }
    if unique {
        let mut seen = std::collections::HashSet::new();
        out.retain(|word| seen.insert(word.clone()));
    }
    out
}
pub fn grams(text: &str) -> Vec<String> {
    let mut words = vec![];
    let mut previous = None;
    let mut latin = String::new();
    for c in text.nfkc().flat_map(char::to_lowercase).chain([' ']) {
        if c.is_ascii_alphanumeric() {
            latin.push(c);
            previous = None;
            continue;
        }
        if !latin.is_empty() {
            words.push(std::mem::take(&mut latin))
        }
        if c.is_alphanumeric() {
            if let Some(p) = previous {
                words.push(format!("{p}{c}"))
            }
            previous = Some(c)
        } else {
            previous = None
        }
    }
    words
}
// Write the FTS projection directly. Each field has independent run
// boundaries. Do not allocate a new String and a vector slot per bigram.
fn append_projection(out: &mut String, text: &str) {
    let mut previous = None;
    let mut ascii = false;
    for c in text.nfkc().flat_map(char::to_lowercase) {
        if c.is_ascii_alphanumeric() {
            if !ascii && !out.is_empty() {
                out.push(' ')
            }
            out.push(c);
            ascii = true;
            previous = None;
        } else {
            ascii = false;
            if c.is_alphanumeric() {
                if let Some(p) = previous {
                    if !out.is_empty() {
                        out.push(' ')
                    }
                    out.push(p);
                    out.push(c);
                }
                previous = Some(c);
            } else {
                previous = None
            }
        }
    }
}
pub fn indexed_text(v: &Value) -> String {
    projection(&v["content"], &v["topic"], &v["tags"])
}
fn projection(content: &Value, topic: &Value, tags: &Value) -> String {
    let content = content.as_str().unwrap_or("");
    let mut text = String::with_capacity(content.len().saturating_mul(2));
    append_projection(&mut text, content);
    append_projection(&mut text, topic.as_str().unwrap_or(""));
    for t in tags.as_array().into_iter().flatten() {
        append_projection(&mut text, t.as_str().unwrap_or(""));
    }
    text
}
#[test]
fn index_projection_has_the_same_terms_as_the_query_tokenizer() {
    let alphabet = [
        "中文",
        "ＡBＣ",
        "  ",
        "123",
        "𠀀字",
        "여름",
        "👩🏽‍💻",
        "\u{301}",
        "/",
        "İ",
        "a",
        "ไทย",
        "…",
        "を",
        "東京",
        "｡",
        "︎",
        "",
    ];
    for (n, a) in alphabet.iter().enumerate() {
        for b in alphabet {
            for c in alphabet {
                let content = format!("{a}{b}{c}");
                let tags = [*a, b, c];
                let v = json!({"content":content,"topic":alphabet[n],"tags":tags});
                let expected = [content.as_str(), *a, *a, b, c]
                    .into_iter()
                    .flat_map(grams)
                    .collect::<Vec<_>>()
                    .join(" ");
                assert_eq!(indexed_text(&v), expected);
            }
        }
    }
}
pub fn index(db: &Connection, seq: i64, v: &Value) -> Result<()> {
    db.prepare_cached("INSERT INTO terms(rowid,grams) VALUES(?,?)")?
        .execute(params![seq, indexed_text(v)])?;
    Ok(())
}

/// Run inside the writer's existing transaction, after all revisions have
/// passed validation. Interleaving FTS5 writes with inserts into revisions
/// forces a savepoint and flush on every statement. Only current active
/// revisions belong in the search projection, in ascending rowid order.
pub(crate) fn populate(db: &Connection) -> Result<u64> {
    #[derive(serde::Deserialize, Default)]
    #[serde(default)]
    struct Fields {
        content: Value,
        topic: Value,
        tags: Value,
    }
    ensure!(!db.is_autocommit(), "index build requires a transaction");
    let mut scan = db.prepare(
        "SELECT seq,body FROM revisions NOT INDEXED WHERE head=1 AND status='active' ORDER BY seq",
    )?;
    let mut rows = scan.query([])?;
    let mut put = db.prepare("INSERT INTO terms(rowid,grams) VALUES(?,?)")?;
    let mut n = 0;
    while let Some(r) = rows.next()? {
        let data: Fields = serde_json::from_str(r.get_ref(1)?.as_str()?)?;
        put.execute(params![
            r.get::<_, i64>(0)?,
            projection(&data.content, &data.topic, &data.tags)
        ])?;
        n += 1;
    }
    Ok(n)
}

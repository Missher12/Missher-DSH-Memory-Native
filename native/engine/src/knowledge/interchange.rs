//! Round-trip the note as a document. Keep extensions outside the managed
//! frontmatter keys byte-for-byte, including nested values and comments.
use super::*;
use crate::history::rx;
use std::collections::HashSet;

// Read the frontmatter subset used by both editors. Only root keys may
// establish ownership. Nested plugin metadata must never override them.
fn scalar(raw: &str) -> Value {
    let t = raw.trim();
    if let Ok(value) = serde_json::from_str::<Value>(t) {
        return value;
    }
    if let Some(v) = t.strip_prefix('\'').and_then(|t| t.strip_suffix('\'')) {
        return json!(v.replace("''", "'"));
    }
    if let Some(v) = t.strip_prefix('[').and_then(|t| t.strip_suffix(']'))
        && !v.contains(['[', ']', '{', '}'])
    {
        return json!(
            v.split(',')
                .filter(|v| !v.trim().is_empty())
                .map(scalar)
                .collect::<Vec<_>>()
        );
    }
    json!(t)
}
pub(crate) fn metadata(meta: &str) -> Option<Value> {
    let mut data = json!({});
    let mut list: Option<&str> = None;
    for raw in meta.lines() {
        if raw.trim().is_empty() || raw.trim_start().starts_with('#') {
            continue;
        }
        if let Some(k) = list
            && let Some(t) = raw.trim_start().strip_prefix("- ")
        {
            let value = &mut data[k];
            if value.is_null() {
                *value = json!([])
            }
            value.as_array_mut()?.push(scalar(t));
            continue;
        }
        list = None;
        if raw.starts_with(char::is_whitespace) {
            continue;
        }
        let Some((key, value)) = raw.split_once(':') else {
            continue;
        };
        let key = key.trim();
        if data.get(key).is_some() {
            return None;
        }
        if value.trim().is_empty() {
            list = Some(key);
            data[key] = Value::Null
        } else {
            data[key] = scalar(value)
        }
    }
    Some(data)
}
#[cfg(test)]
mod yaml_tests {
    use super::*;
    #[test]
    fn metadata_separates_root_ownership_from_extensions() {
        for indent in 1..9 {
            let doc = format!(
                "scope: project\naddon:\n{}scope: global\ntags:\n  - blue\n  - 'mist: ocean'\nprojectKey: alpha",
                " ".repeat(indent)
            );
            let v = metadata(&doc).unwrap();
            assert_eq!(v["scope"], "project");
            assert_eq!(v["tags"], json!(["blue", "mist: ocean"]));
            assert!(metadata(&format!("{doc}\nscope: global")).is_none());
        }
    }
}
pub fn valid_name(name: &str) -> bool {
    let Some(stem) = name.strip_suffix(".md") else {
        return false;
    };
    !stem.is_empty()
        && stem.chars().take(121).count() <= 120
        && rx!(r"^[\p{L}\p{N} ._-]+$").is_match(stem)
}
pub fn split(body: &str) -> (&str, &str) {
    body.trim()
        .split_once('\n')
        .map(|(t, r)| (t.trim(), r.trim()))
        .unwrap_or((body.trim(), ""))
}
pub fn tags(value: &Value) -> Vec<String> {
    let mut keys = HashSet::new();
    value
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(Value::as_str)
        .map(str::trim)
        .filter(|x| {
            !x.is_empty() && x.encode_utf16().count() <= 32 && keys.insert(x.to_lowercase())
        })
        .take(20)
        .map(str::to_owned)
        .collect()
}
fn scope(v: &Value) -> (&str, Value) {
    match s(v, "scope") {
        "global" if v["projectKey"].is_null() => ("global", Value::Null),
        "project" if valid(s(v, "projectKey")) => ("project", v["projectKey"].clone()),
        _ => ("unbound", Value::Null),
    }
}
fn binding(v: &Value) -> Value {
    let (scope, key) = scope(v);
    json!({"scope":scope,"projectKey":key,"memoryId":v["memoryId"],"memoryScope":v["memoryScope"],"memoryProjectKey":v["memoryProjectKey"]})
}
fn allowed(note: &Value, parent: &Value) -> bool {
    let (site, key) = scope(note);
    site == "unbound"
        || matches!(scope(parent), ("global", _))
        || site == "project" && scope(parent) == ("project", key)
}
pub fn relink(body: &str, from: &str, to: &str) -> String {
    if from == to || from.is_empty() {
        return body.to_owned();
    }
    let link = format!("- [[{from}]]");
    body.lines()
        .map(|t| {
            if t == link {
                format!("- [[{to}]]")
            } else {
                t.to_owned()
            }
        })
        .collect::<Vec<_>>()
        .join("\n")
}
pub fn render(raw: &str, updates: &Value, title: &str, body: &str) -> Result<String> {
    ensure!(
        !title.is_empty() && !title.contains(['\r', '\n']),
        "title is required"
    );
    let mut t = String::from("---\n");
    let keys = updates.as_object().context("metadata")?;
    if let Some((data, _)) = raw
        .strip_prefix("---\n")
        .and_then(|s| s.split_once("\n---\n"))
    {
        let mut skip = false;
        for line in data.lines() {
            if !line.starts_with(char::is_whitespace) {
                skip = line
                    .split_once(':')
                    .is_some_and(|(k, _)| keys.contains_key(k.trim()))
            }
            if !skip {
                t.push_str(line);
                t.push('\n')
            }
        }
    }
    for (k, v) in keys {
        ensure!(
            rx!(r"^[a-zA-Z_][a-zA-Z0-9_-]*$").is_match(k),
            "invalid note property"
        );
        t.push_str(&format!("{k}: {v}\n"));
    }
    t.push_str("---\n\n");
    t.push_str(title);
    if !body.is_empty() {
        t.push_str("\n\n");
        t.push_str(body)
    }
    t.push('\n');
    Ok(t)
}
pub fn document(i: &Value) -> Result<Value> {
    let raw = s(i, "raw").replace("\r\n", "\n");
    let action = s(i, "action");
    let input = &i["input"];
    let file = s(i, "file");
    match action {
        "frontmatter" => {
            let Some(parts) =
                rx!(r"(?s)^\u{feff}?---\r?\n(.*?)\r?\n---(?:\r?\n|$)").captures(s(i, "raw"))
            else {
                return Ok(Value::Null);
            };
            let end = parts.get(0).unwrap().end();
            return Ok(json!({"yaml":&parts[1],"body":&s(i,"raw")[end..]}));
        }
        "name" => return Ok(json!(valid_name(file))),
        "links" => return Ok(json!(graph::links(&raw))),
        "binding" => return Ok(binding(input)),
        "scope" => {
            let (scope, key) = scope(input);
            return Ok(json!({"scope":scope,"projectKey":key}));
        }
        "within" => return Ok(json!(allowed(input, &i["parent"]))),
        "split" => {
            let (title, body) = split(&raw);
            return Ok(json!({"title":title,"rest":body}));
        }
        "parse" => {
            let (mut fields, body) = header(&raw).unwrap_or((json!({}), &raw));
            let mut binary = vec![];
            for (k, v) in fields.as_object_mut().unwrap() {
                if let Some(t) = v.as_str().and_then(|s| s.strip_prefix("!!binary ")) {
                    *v = json!(t.trim());
                    binary.push(k.to_owned())
                }
            }
            return Ok(json!({"data":fields,"body":body,"binary":binary}));
        }
        "promote" => {
            let id = s(input, "id");
            let file = format!("{id}.md");
            ensure!(
                valid_name(&file) && valid(id),
                "invalid knowledge note name"
            );
            let topic = if s(input, "topic").is_empty() {
                "未分类"
            } else {
                s(input, "topic")
            };
            let (scope, key) = scope(input);
            let meta = json!({"dsh_knowledge":true,"memoryId":id,"memoryScope":scope,"memoryProjectKey":key,
                "scope":scope,"projectKey":key,"topic":topic,"tags":tags(&input["tags"]),"quoted":input["quoted"]==true,
                "status":input["status"].as_str().unwrap_or("active"),"createdAt":now()});
            let (title, rest) = split(s(input, "content"));
            let body = format!("{rest}\n\n## 关联\n\n- [[{topic}]]");
            return Ok(json!({"file":file,"text":render("",&meta,title,body.trim())?}));
        }
        _ => (),
    }
    ensure!(valid_name(file), "invalid knowledge note name");
    let (data, body) = header(&raw).context("not a dsh knowledge note")?;
    ensure!(data["dsh_knowledge"] == true, "not a dsh knowledge note");
    let (title, rest) = split(body);
    let mut current = binding(&data);
    for (k, v) in [
        ("file", json!(file)),
        ("topic", json!(s(&data, "topic"))),
        ("title", json!(title)),
        ("body", json!(rest)),
        ("links", json!(graph::links(body))),
        ("tags", json!(tags(&data["tags"]))),
        ("mtimeMs", i["mtimeMs"].clone()),
        ("updatedAt", i["mtimeMs"].clone()),
        ("signature", i["signature"].clone()),
        ("quoted", json!(data["quoted"] == true)),
        ("status", json!(data["status"].as_str().unwrap_or("active"))),
        ("validFrom", data["validFrom"].clone()),
        ("validTo", data["validTo"].clone()),
    ] {
        current[k] = v
    }
    current["aliases"] = if data["aliases"].is_array() {
        data["aliases"].clone()
    } else if let Some(name) = data["aliases"].as_str().or(data["alias"].as_str()) {
        json!([name])
    } else {
        json!([])
    };
    if action == "list" {
        let short = if title.is_empty() {
            file.to_string()
        } else {
            title.chars().take(60).collect()
        };
        current["title"] = json!(short);
        current["body"] = json!(body.trim());
        return Ok(current);
    }
    if action == "read" {
        return Ok(current);
    }
    ensure!(action == "edit", "invalid note operation");
    let title = s(input, "title").trim();
    ensure!(!title.is_empty(), "title is required");
    if input["expectedMtimeMs"].is_number()
        && input["expectedMtimeMs"].as_f64() != i["mtimeMs"].as_f64()
    {
        return Ok(json!({"saved":false,"reason":"conflict","current":current}));
    }
    let (site, key) = if input.get("scope").is_some() || input.get("projectKey").is_some() {
        ensure!(
            input.get("scope").is_some() && input.get("projectKey").is_some(),
            "scope and projectKey must be provided together"
        );
        let scope = scope(input);
        ensure!(
            scope.0 == s(input, "scope") && scope.1 == input["projectKey"],
            "invalid projectKey"
        );
        scope
    } else {
        scope(&data)
    };
    let topic = s(input, "topic")
        .trim()
        .chars()
        .take(40)
        .collect::<String>();
    let mut update = json!({"dsh_knowledge":true,"scope":site,"projectKey":key,"topic":topic,"tags":tags(&input["tags"])});
    if let Some(parent) = i.get("parent").filter(|v| v.is_object()) {
        ensure!(
            allowed(&update, parent),
            "与记忆关联的笔记不能扩大或移动其召回范围。"
        );
        update["memoryScope"] = parent["scope"].clone();
        update["memoryProjectKey"] = parent["projectKey"].clone()
    }
    let body = relink(s(input, "body").trim(), s(&data, "topic"), &topic);
    Ok(json!({"text":render(&raw,&update,title,&body)?}))
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn links_ignore_code_external_and_images() {
        for fence in ["`", "~~~", "```"] {
            assert_eq!(
                graph::links(&format!(
                    "{fence}[[not]]{fence} [[Real#ref]] [[Real]] ![image](Bad) [ext](https://example.org) [ok](Good%20Name.md)"
                )),
                ["Real", "Good Name.md"]
            );
        }
    }
    #[test]
    fn tags_are_idempotent_and_do_not_reorder() {
        let out = tags(&json!(["Hello", "中文", "hello", " 中文 ", ""]));
        assert_eq!(out, ["Hello", "中文"]);
        assert_eq!(tags(&json!(out)), out);
    }
}

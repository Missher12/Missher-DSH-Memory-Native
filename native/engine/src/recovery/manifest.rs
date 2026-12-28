//! Compatible V2 snapshots and packed V3/V4 archives. No filesystem data is
//! trusted merely because it appears in a manifest. Each payload identity
//! binds the exact ordered triples (relative path, byte length, digest).
use super::*;
use history::rx;
const MAX: u64 = 9_007_199_254_740_991;
fn checksum(t: &str) -> bool {
    t.len() == 64
        && t.bytes()
            .all(|c| c.is_ascii_hexdigit() && !c.is_ascii_uppercase())
}
pub(crate) fn relative(t: &str) -> bool {
    !t.contains(['\\', '\0']) && t.split('/').all(|v| !matches!(v, "" | "." | ".."))
}
pub(crate) fn allowed(t: &str) -> bool {
    if !relative(t) {
        return false;
    }
    if let Some((dir, _)) = t.split_once('/') {
        return matches!(
            dir,
            "global" | "projects" | "capture" | "knowledge" | "recall"
        );
    }
    matches!(
        t,
        "meta.json"
            | "settings.json"
            | "usage.jsonl"
            | "obsidian-sync.json"
            | "obsidian-purged-ids.json"
            | "obsidian-purged-notes.json"
            | "recovery-revocations.json"
            | "corrupt-lines.jsonl"
            | "data-owner.json"
    ) || rx!(r"^(?:obsidian-(?:state|exports)-[a-f0-9]+|settings\.invalid-[a-f0-9-]+)\.json$")
        .is_match(t)
}
fn valid(v: &Value) -> bool {
    allowed(s(v, "path"))
        && v["bytes"].as_u64().is_some_and(|n| n <= MAX)
        && checksum(s(v, "sha256"))
}
fn source(path: &str) -> Option<&str> {
    rx!(r"^capture/(?:sources|recall-grants/[^/]+)/(src_[0-9a-f]{24})\.json(?:\.gz)?$")
        .captures(path)?
        .get(1)
        .map(|m| m.as_str())
}
fn packable(v: &Value, notes: bool) -> bool {
    let name = s(v, "path");
    valid(v)
        && v["bytes"].as_u64().is_some_and(|n| n <= 65536)
        && (source(name).is_some()
            || notes
                && name.starts_with("knowledge/")
                && name.to_ascii_lowercase().ends_with(".md"))
}
fn packed(rows: &[Value]) -> Result<Value> {
    let mut size = 0u64;
    let mut bound = Vec::with_capacity(rows.len());
    for row in rows {
        ensure!(valid(row), "备份文件分段清单校验失败。");
        size = size
            .checked_add(row["bytes"].as_u64().unwrap())
            .filter(|n| *n <= MAX)
            .context("oversized payload")?;
        bound.push(json!([row["path"], row["bytes"], row["sha256"]]))
    }
    Ok(json!({"name":format!("{}.bin",sha(serde_json::to_vec(&bound)?)),"bytes":size}))
}
fn header(m: &Value) -> bool {
    m["format"] == "dsh-memory-backup"
        && m["createdAt"]
            .as_f64()
            .is_some_and(|t| t.is_finite() && t >= 0.)
}
fn part(p: &Value, index: u64) -> bool {
    p["file"] == format!("{index:08}.json")
        && p["entries"]
            .as_u64()
            .is_some_and(|n| (1..=128).contains(&n))
        && p["bytes"]
            .as_u64()
            .is_some_and(|n| (1..=32 * 1024 * 1024).contains(&n))
        && checksum(s(p, "sha256"))
}
pub(crate) fn request(i: &Value) -> Result<Value> {
    let row = &i["row"];
    Ok(match s(i, "action") {
        "path" => json!(allowed(s(i, "path"))),
        "source" => json!(source(s(i, "path"))),
        "file" => json!(valid(row)),
        "packed" => json!(packable(row, i["notes"] == true)),
        "payload" => packed(i["rows"].as_array().context("missing manifest")?)?,
        "header" => json!(header(row)),
        "part" => json!(part(row, i["index"].as_u64().context("invalid index")?)),
        "format" => json!(matches!(s(i, "format"), "compatible" | "fast")),
        "snapshot" => {
            let parts = i["parts"].as_array().context("parts")?;
            let count = i["fileCount"].as_u64().context("count")?;
            let version = if i["packed"] != true {
                2
            } else if i["notes"] == true {
                4
            } else {
                3
            };
            let mut m =
                json!({"format":"dsh-memory-backup","version":version,"createdAt":i["now"]});
            ensure!(header(&m), "不支持的备份格式或版本。");
            if parts.is_empty() {
                let files = i["files"].as_array().context("files")?;
                ensure!(
                    files.len() <= 200000 && files.iter().all(valid),
                    "备份清单校验失败。"
                );
                m["version"] = json!(1);
                m["files"] = json!(files)
            } else {
                ensure!(
                    parts.iter().enumerate().all(|(n, p)| part(p, n as u64)),
                    "备份清单分段校验失败。"
                );
                ensure!(
                    parts
                        .iter()
                        .map(|p| p["entries"].as_u64().unwrap())
                        .sum::<u64>()
                        == count,
                    "备份清单文件数不匹配。"
                );
                m["parts"] = json!(parts);
                m["fileCount"] = json!(count)
            }
            m
        }
        _ => bail!("invalid backup operation"),
    })
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn bind_paths_sizes_and_order_without_permitting_a_report_or_an_escape() {
        for root in ["capture", "projects", "knowledge", "recall", "global"] {
            for invalid in [".", "..", "", "\0", "folder\\file"] {
                assert!(!allowed(&format!("{root}/{invalid}/note.md")))
            }
        }
        assert!(!allowed("recall-reports/session.json"));
        for n in 1..100 {
            let a = json!({"path":"knowledge/一.md","bytes":n,"sha256":sha("a")});
            let mut b = json!({"path":"knowledge/二.md","bytes":n,"sha256":sha("a")});
            assert_ne!(
                packed(&[a.clone(), b.clone()]).unwrap(),
                packed(&[b.clone(), a.clone()]).unwrap()
            );
            b["path"] = a["path"].clone();
            b["bytes"] = json!(n - 1);
            assert_ne!(packed(&[a]).unwrap()["name"], packed(&[b]).unwrap()["name"]);
        }
    }
}

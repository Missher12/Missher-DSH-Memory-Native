use memory_engine::Engine;
use serde_json::{Value, json};
use std::fs;
fn record(n: usize) -> Value {
    json!({"scope":"global","projectKey":null,"id":format!("t{n}"),"revision":1,"content":format!("河谷的版本为 {n}。"),"status":"active","kind":"fact","updatedAt":n})
}
#[test]
fn page_and_identity() {
    let d = tempfile::tempdir().unwrap();
    let path = d.path();
    fs::create_dir(path.join("global")).unwrap();
    let input = json!({"config":{"dataDir":path}});
    let data = (0..1504)
        .map(|x| format!("{}\n", record(x)))
        .collect::<String>();
    let f = path.join("global/memories.jsonl");
    fs::write(&f, &data).unwrap();
    fs::write(
        path.join("settings.json"),
        r#"{"captureEnabled":false,"newer_setting":17}"#,
    )
    .unwrap();
    for _ in 0..2 {
        let mut e = Engine::open(&input).unwrap();
        let r = e
            .handle(
                "panel",
                &json!({"method":"list","input":{"scope":"global","limit":20}}),
            )
            .unwrap();
        assert_eq!(r["shown"], 20);
        assert_eq!(r["total"], 1504);
        assert_eq!(r["items"][0]["id"], "t1503");
        let stats = e.handle("panel", &json!({"method":"stats"})).unwrap();
        assert_eq!(stats["captureEnabled"], false);
        assert_eq!(fs::read_to_string(&f).unwrap(), data);
    }
}
#[test]
fn broken_tail_and_conflicts_never_become_empty_success() {
    for row in [
        "{".to_owned(),
        record(1).to_string().replace("河谷", "苹果"),
    ] {
        let d = tempfile::tempdir().unwrap();
        let root = d.path();
        fs::create_dir(root.join("global")).unwrap();
        let f = root.join("global/memories.jsonl");
        let data = format!("{}\n{}", record(1), row);
        fs::write(&f, &data).unwrap();
        assert!(Engine::open(&json!({"config":{"dataDir":root}})).is_err());
        assert_eq!(fs::read_to_string(&f).unwrap(), data);
    }
}

#[test]
fn old_json_fractional_weights_round_trip_without_losing_bits() {
    for n in 1..=100 {
        for m in 1..=1000 {
            let expected = n as f64 / 100.0 * (m as f64 / 1000.0);
            let encoded = serde_json::to_string(&json!({"importance":expected})).unwrap();
            let parsed: Value = serde_json::from_str(&encoded).unwrap();
            assert_eq!(
                parsed["importance"].as_f64().unwrap().to_bits(),
                expected.to_bits(),
                "{encoded}"
            );
        }
    }
    let record: Value = serde_json::from_str(r#"{"importance":0.47000000000000003}"#).unwrap();
    assert_eq!(
        record["importance"].as_f64().unwrap().to_bits(),
        0.47000000000000003f64.to_bits()
    );
}

#[test]
fn bulk_import_and_rebuild_only_index_current_active_revisions() -> anyhow::Result<()> {
    use rusqlite::{Connection, OpenFlags};
    for order in [
        [1, 2, 3],
        [3, 1, 2],
        [2, 3, 1],
        [2, 1, 3],
        [3, 2, 1],
        [1, 3, 2],
    ] {
        let d = tempfile::tempdir()?;
        fs::create_dir(d.path().join("global"))?;
        let mut data = String::new();
        for id in 0..75 {
            for revision in order {
                let mut v = record(id);
                v["revision"] = json!(revision);
                v["tags"] = json!(["indexguard", 42]);
                v["topic"] = json!("stablelabel");
                v["content"] = json!(format!("测试保留词 version{revision}"));
                if revision == 3 {
                    v["status"] =
                        json!(["active", "deleted", "archived", "candidate", "superseded"][id % 5])
                }
                data.push_str(&format!("{v}\n"));
            }
        }
        fs::write(d.path().join("global/memories.jsonl"), &data)?;
        let input = json!({"config":{"dataDir":d.path()}});
        let mut e = Engine::open(&input)?;
        let check = || -> anyhow::Result<()> {
            let db = Connection::open_with_flags(
                d.path().join(".memory3/memory.sqlite"),
                OpenFlags::SQLITE_OPEN_READ_ONLY,
            )?;
            let count = |term: &str| {
                db.query_row(
                    "SELECT COUNT(*) FROM terms WHERE terms MATCH ?",
                    [term],
                    |r| r.get::<_, i64>(0),
                )
            };
            for term in ["indexguard", "stablelabel", "version3", "保留"] {
                assert_eq!(count(term)?, 15, "{term} {order:?}");
            }
            for term in ["version1", "version2"] {
                assert_eq!(count(term)?, 0, "{term} {order:?}");
            }
            assert_eq!(
                db.query_row("SELECT count(*) FROM revisions", [], |r| r.get::<_, i64>(0))?,
                225
            );
            Ok(())
        };
        check()?;
        assert_eq!(
            e.handle("panel", &json!({"method":"rebuildIndex","input":{}}))?["indexed"],
            15
        );
        drop(e);
        check()?;
        assert_eq!(
            fs::read_to_string(d.path().join("global/memories.jsonl"))?,
            data
        );
    }
    Ok(())
}

use super::*;
use std::sync::Arc;
fn open() -> Result<(tempfile::TempDir, Engine)> {
    let home = tempfile::tempdir()?;
    let engine = Engine::open(
        &json!({"config":{"dataDir":home.path(),"semantic":{"enabled":false},"capture":{"enabled":false}}}),
    )?;
    Ok((home, engine))
}
fn plan(engine: &mut Engine) -> Result<maintenance::Plan> {
    match engine.maintenance_plan(&json!({"phase":"heavy","idleMs":7200000}))? {
        maintenance::Decision::Backup(plan) => Ok(plan),
        _ => bail!("test requires a due backup"),
    }
}
fn entries(engine: &Engine) -> Result<usize> {
    let path = engine.root.join(".memory3/backups");
    Ok(if path.try_exists()? {
        fs::read_dir(path)?.count()
    } else {
        0
    })
}

#[test]
fn snapshot_is_fixed_at_dispatch_for_arbitrary_intervening_commits() -> Result<()> {
    let (_home, e) = open()?;
    let current = |db: &Connection| {
        db.query_row("SELECT v FROM meta WHERE k='checkpoint'", [], |r| {
            r.get::<_, String>(0)
        })
    };
    let mut sequence = 17u32;
    for round in 0..12 {
        sequence = sequence.wrapping_mul(1664525).wrapping_add(1013904223);
        let expected = format!("frozen-{round}-{sequence}");
        e.db.execute(
            "INSERT OR REPLACE INTO meta VALUES('checkpoint',?)",
            [&expected],
        )?;
        let work = Work::pin(&e, None, i64::MAX, None)?;
        assert!(
            work.source
                .execute("DELETE FROM meta WHERE k='checkpoint'", [])
                .is_err()
        );
        for n in 0..(sequence % 8 + 1) {
            e.db.execute(
                "UPDATE meta SET v=? WHERE k='checkpoint'",
                [format!("current-{n}")],
            )?;
        }
        let result = work.run()?;
        let path = Path::new(s(&result, "path")).join("memory.sqlite");
        assert_eq!(digest(&path)?, s(&result, "sha256"));
        assert_eq!(fs::read_dir(path.parent().unwrap())?.count(), 2);
        let db = Connection::open_with_flags(path, Flags::SQLITE_OPEN_READ_ONLY)?;
        verify(&db)?;
        assert_eq!(current(&db)?, expected);
        assert_eq!(current(&e.db)?, format!("current-{}", sequence % 8));
        assert_eq!(entries(&e)?, round + 1);
    }
    Ok(())
}

#[test]
fn interrupted_verification_never_publishes_and_does_not_touch_other_directories() -> Result<()> {
    let (_home, e) = open()?;
    let prior = e.backup()?;
    let dir = e.root.join(".memory3/backups");
    fs::create_dir(dir.join(".prior.stage"))?;
    fs::write(dir.join(".prior.stage/memory.sqlite"), "sentinel")?;
    for expiry in [false, true] {
        let client = Arc::new(());
        let mut work = Work::pin(&e, None, i64::MAX, Some(Arc::downgrade(&client)))?;
        if expiry {
            work.window.deadline = now() - 1;
        } else {
            drop(client);
        }
        assert!(work.run().is_err());
        assert_eq!(entries(&e)?, 2);
    }
    {
        use std::io::Write;
        let mut stage = Stage::new(&e.root, &e.db)?;
        for member in ["memory.sqlite", "manifest.json"] {
            stage
                .dir
                .create(stage.dir.path().join(member))?
                .write_all(b"aborted")?;
        }
        assert_eq!(entries(&e)?, 3);
    }
    assert_eq!(entries(&e)?, 2);
    assert_eq!(
        fs::read(dir.join(".prior.stage/memory.sqlite"))?,
        b"sentinel"
    );
    assert_eq!(
        digest(&Path::new(s(&prior, "path")).join("memory.sqlite"))?,
        prior["sha256"]
    );
    Ok(())
}

#[test]
fn maintenance_waits_for_an_owner_and_resumes_after_release() -> Result<()> {
    let (_home, mut engine) = open()?;
    let lock = engine.root.join(".memory3/maintenance.lock");
    fs::write(&lock, b"preserve")?;
    for _ in 0..4 {
        let owner = plan(&mut engine)?;
        let next = engine.maintenance_plan(&json!({"phase":"heavy","idleMs":7200000}))?;
        assert!(matches!(next, maintenance::Decision::Ready(v) if v["state"] == "waiting"));
        drop(owner);
        assert_eq!(fs::read(&lock)?, b"preserve");
    }
    assert_eq!(entries(&engine)?, 0);
    Ok(())
}

#[test]
fn maintenance_cannot_publish_stale_snapshots_or_archive_outside_their_revision_set() -> Result<()>
{
    let (_home, mut e) = open()?;
    let mut v = store::record(store::GLOBAL, "old-episode", "雨季巡检项目记录");
    v["kind"] = json!("episode");
    v["confidence"] = json!(0.4);
    v["createdAt"] = json!(1);
    v["updatedAt"] = json!(2);
    store::append(&e.db, &v)?;
    let status = |db: &Connection| {
        db.query_row(
            "SELECT status FROM revisions WHERE head=1 AND id='old-episode'",
            [],
            |r| r.get::<_, String>(0),
        )
    };
    for round in 0..6 {
        let plan = plan(&mut e)?;
        let client = Arc::new(());
        let work = Work::pin(&e, Some(plan), i64::MAX, Some(Arc::downgrade(&client)))?;
        if round % 2 == 0 {
            drop(client);
        } else {
            e.db.execute(
                "INSERT OR REPLACE INTO meta VALUES('epoch',?)",
                [round.to_string()],
            )?;
        }
        assert_eq!(work.run()?["state"], "waiting");
        assert_eq!(status(&e.db)?, "active");
        assert_eq!(entries(&e)?, 0);
    }
    let plan = plan(&mut e)?;
    let done = Work::pin(&e, Some(plan), i64::MAX, None)?.run()?;
    assert_eq!(done["archived"], 1);
    assert_eq!(status(&e.db)?, "archived");
    let db = Connection::open_with_flags(
        Path::new(s(&done, "backedUp")).join("memory.sqlite"),
        Flags::SQLITE_OPEN_READ_ONLY,
    )?;
    assert_eq!(status(&db)?, "active");
    assert_eq!(entries(&e)?, 1);
    assert_eq!(
        e.maintain(&json!({"phase":"heavy","idleMs":7200000}))?["state"],
        "done"
    );
    assert_eq!(entries(&e)?, 1);
    Ok(())
}

#[cfg(unix)]
#[test]
fn snapshot_refuses_a_substituted_database_or_backup_directory() -> Result<()> {
    let (_home, e) = open()?;
    let outside = tempfile::tempdir()?;
    let target = e.root.join(".memory3/backups");
    std::os::unix::fs::symlink(outside.path(), &target)?;
    assert!(e.backup().is_err());
    assert_eq!(fs::read_dir(outside.path())?.count(), 0);
    let journal = e.root.join(".memory3/memory.sqlite-journal");
    std::os::unix::fs::symlink(outside.path(), journal)?;
    assert!(Work::pin(&e, None, i64::MAX, None).is_err());
    Ok(())
}

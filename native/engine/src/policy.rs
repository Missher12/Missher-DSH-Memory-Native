//! Compatibility for the ten settings shared with the old file format.
//! Never write the old root. Import and export share these conversions.
use super::*;
pub const FIELDS: [(&str, &str, &str); 10] = [
    ("captureEnabled", "capture", "enabled"),
    ("captureAutoRetry", "capture", "autoRetry"),
    ("injectEnabled", "inject", "enabled"),
    ("injectMaxTokens", "inject", "maxTokens"),
    ("injectOpeningProjectKey", "inject", "openingProjectKey"),
    ("retentionEpisodeDays", "retention", "episodeDays"),
    ("maintenanceEnabled", "maintenance", "enabled"),
    ("obsidianAutoSync", "obsidian", "autoSync"),
    ("obsidianVaultPath", "obsidian", "vaultPath"),
    ("obsidianFolder", "obsidian", "folder"),
];
pub fn sanitize(raw: &Value) -> Value {
    let mut output = json!({});
    for (key, _, _) in FIELDS {
        let Some(v) = raw.get(key) else { continue };
        match key {
            "injectMaxTokens" | "retentionEpisodeDays" => {
                if let Some(n) = v.as_f64() {
                    let (lo, hi) = if key == "injectMaxTokens" {
                        (100., 8000.)
                    } else {
                        (0., 36500.)
                    };
                    output[key] = json!(n.floor().clamp(lo, hi) as u64)
                }
            }
            "obsidianFolder" => {
                if let Some(t) = v.as_str().map(str::trim).filter(|s| !s.is_empty()) {
                    output[key] = json!(t.chars().take(64).collect::<String>())
                }
            }
            "obsidianVaultPath" => {
                if let Some(t) = v.as_str() {
                    output[key] = json!(t.trim())
                }
            }
            _ => {
                if config::validate(key, v).is_ok() {
                    output[key] = v.clone()
                }
            }
        }
    }
    output
}
pub fn read(raw: &[u8]) -> Result<Value> {
    let input: Value = serde_json::from_slice(raw).context("记忆设置损坏")?;
    ensure!(input.is_object(), "记忆设置必须是对象");
    let mut out = sanitize(&input);
    for (k, _, _) in FIELDS {
        if k == "obsidianVaultPath" && input.get(k) == Some(&Value::Null) {
            out[k] = Value::Null
        }
        if input.get(k).is_some() {
            ensure!(
                out.get(k).is_some() && config::validate(k, &out[k]).is_ok(),
                "记忆设置字段无效 {k}"
            );
        }
    }
    Ok(out)
}
// Preserve extensions for older/newer hosts in the stored and exported
// policy, without granting them any role in this engine's effective settings.
pub fn import(bytes: &[u8]) -> Result<Value> {
    let valid = read(bytes)?;
    let raw: Value = serde_json::from_slice(bytes)?;
    Ok(merge(&raw, &valid))
}
pub fn nested(input: &Value) -> Value {
    let mut next = json!({});
    for (key, section, name) in FIELDS {
        if let Some(v) = input.get(key) {
            next[section][name] = if key == "obsidianVaultPath" && v == "" {
                Value::Null
            } else {
                v.clone()
            }
        }
    }
    next
}
pub fn merge(left: &Value, right: &Value) -> Value {
    let mut out = if left.is_object() {
        left.clone()
    } else {
        json!({})
    };
    if let Some(changes) = right.as_object() {
        for (k, v) in changes {
            out[k] = if v.is_object() && out[k].is_object() {
                merge(&out[k], v)
            } else {
                v.clone()
            }
        }
    }
    out
}
/// Validate the complete edit before resolving a conflict or changing the store.
/// The existing DSH panel measures strings in UTF-16 code units. Older stored
/// preferences still go through the separate, lossless import path.
pub fn panel_patch(input: &Value) -> Result<Value> {
    let structured = input.get("changes").is_some();
    let fields = input.as_object().context("settings")?;
    if structured {
        for key in fields.keys() {
            ensure!(
                matches!(key.as_str(), "changes" | "expected"),
                "settings has unsupported field: {key}"
            );
        }
    }
    let mut changes = input.get("changes").unwrap_or(input).clone();
    let patch = changes.as_object_mut().context("settings")?;
    ensure!(!patch.is_empty(), "at least one field is required");
    for (key, value) in patch {
        if let Some(text) = value.as_str() {
            match key.as_str() {
                "obsidianVaultPath" | "obsidianFolder" => {
                    let limit = if key == "obsidianFolder" { 64 } else { 1024 };
                    ensure!(text.encode_utf16().count() <= limit, "{key} is too long");
                    *value = json!(text.trim());
                }
                _ => {}
            }
        }
        ensure!(
            key != "obsidianVaultPath" || value.is_string(),
            "{key} must be a string"
        );
        if key != "obsidianFolder" || *value != "" {
            config::validate(key, value)?;
        }
    }
    if structured && !input["expected"].is_null() {
        for (k, v) in input["expected"]
            .as_object()
            .context("invalid expected settings")?
        {
            config::validate(k, v)?;
            if k == "obsidianFolder" {
                ensure!(
                    s(&input["expected"], k).encode_utf16().count() <= 64,
                    "{k} is too long"
                );
            }
        }
    }
    Ok(changes)
}

/// An empty folder clears the override and restores the bundle default.
pub fn apply_patch(
    saved: &mut serde_json::Map<String, Value>,
    changes: &serde_json::Map<String, Value>,
) {
    for (k, v) in changes {
        if k == "obsidianFolder" && v == "" {
            saved.remove(k);
        } else {
            saved.insert(k.clone(), v.clone());
        }
    }
}

pub fn conflicts(current: &Value, patch: &Value, expected: &Value) -> Vec<Value> {
    let mut list = vec![];
    if let Some(checks) = expected.as_object() {
        for (k, v) in checks {
            if let Some(actual) = current.get(k) {
                let same = |x: &Value| {
                    actual == x
                        || k == "obsidianVaultPath"
                            && (actual.is_null() || actual == "")
                            && (x.is_null() || x == "")
                };
                if !same(v) && !patch.get(k).is_some_and(same) {
                    list.push(json!({"field":k,"current":actual}))
                }
            }
        }
    }
    list
}
pub fn patch(i: &Value) -> Value {
    let current = &i["current"];
    let changes = &i["patch"];
    let issues = conflicts(current, changes, &i["expected"]);
    if !issues.is_empty() {
        return json!({"settingsConflict":true,"current":current,"conflicts":issues});
    }
    sanitize(&merge(current, changes))
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn malformed_boolean_never_reenables_capture() {
        for raw in [r#"{"captureEnabled":"false"}"#, "[]", "null", "{"] {
            assert!(read(raw.as_bytes()).is_err())
        }
    }
    #[test]
    fn panel_boundaries_use_utf16_and_never_trim_a_utf8_path_by_bytes() -> Result<()> {
        for (key, max) in [("obsidianFolder", 64), ("obsidianVaultPath", 1024)] {
            for unit in ["a", "森", "🧠", "e\u{301}"] {
                let count = max / unit.encode_utf16().count();
                for n in [count - 1, count, count + 1] {
                    let value = unit.repeat(n);
                    let update = json!({"changes":{(key):value}});
                    let guard =
                        json!({"changes":{"captureEnabled":false},"expected":{(key):value}});
                    for command in [update, guard] {
                        assert_eq!(
                            panel_patch(&command).is_ok(),
                            value.encode_utf16().count() <= max
                        );
                    }
                }
            }
        }
        assert_eq!(
            panel_patch(&json!({"obsidianFolder":"  会议纪要  "}))?["obsidianFolder"],
            "会议纪要"
        );
        assert!(panel_patch(&json!({"obsidianFolder":" .. "})).is_err());
        assert!(panel_patch(&json!({"obsidianVaultPath":null})).is_err());
        assert!(nested(&json!({"obsidianVaultPath":""}))["obsidian"]["vaultPath"].is_null());
        Ok(())
    }
    #[test]
    fn stale_and_malformed_settings_edits_are_atomic_in_every_field() -> Result<()> {
        let directory = tempfile::tempdir()?;
        let root = directory.path().canonicalize()?;
        let input = json!({"config":{"dataDir":root,"obsidian":{"folder":"默认资料"},"capture":{"enabled":false}}});
        let mut engine = Engine::open(&input)?;
        let original = engine.settings.clone();
        for (k, _, _) in FIELDS {
            for bad in [json!({}), json!([]), json!(1.5)] {
                for invalid in [
                    json!({"changes":{(k):bad}}),
                    json!({"changes":{"injectMaxTokens":1001},"expected":{(k):bad}}),
                    json!({"changes":{"injectMaxTokens":1001},(k):bad}),
                ] {
                    assert!(engine.settings_patch(&invalid).is_err(), "{invalid}");
                    assert_eq!(engine.settings, original);
                }
            }
        }
        let cleared = engine
            .settings_patch(&json!({"changes":{"obsidianVaultPath":"","obsidianFolder":"   "}}))?;
        assert_eq!(cleared["settings"]["obsidianVaultPath"], "");
        assert!(engine.settings["obsidianVaultPath"].is_null());
        assert_eq!(engine.settings["obsidianFolder"], "默认资料");
        let result = engine.settings_patch(&json!({"changes":{"injectMaxTokens":8000},
            "expected":{"injectMaxTokens":321,"obsidianVaultPath":"old"}}))?;
        assert_eq!(
            result["currentValues"],
            json!({"injectMaxTokens":original["injectMaxTokens"],"obsidianVaultPath":""})
        );
        assert_eq!(result["conflict"], true);
        assert_eq!(engine.settings, original);
        drop(engine);
        assert_eq!(Engine::open(&input)?.settings, original);
        Ok(())
    }
    #[test]
    fn inherited_sync_requires_a_valid_new_destination() -> Result<()> {
        let dir = tempfile::tempdir()?;
        let root = dir.path().canonicalize()?;
        let vault = tempfile::tempdir()?;
        let input = json!({"config":{"dataDir":root,"obsidian":{"autoSync":true,"vaultPath":vault.path().canonicalize()?}}});
        let mut engine = Engine::open(&input)?;
        let state = engine.settings.clone();
        assert!(
            engine
                .settings_patch(
                    &json!({"changes":{"obsidianVaultPath":root,"captureEnabled":false}})
                )
                .is_err()
        );
        assert_eq!(engine.settings, state);
        drop(engine);
        assert_eq!(Engine::open(&input)?.settings, state);
        Ok(())
    }
    #[test]
    fn patches_are_idempotent() {
        for n in [0, 100, 600, 8000, 100000] {
            let i = json!({"captureEnabled":false,"injectMaxTokens":n});
            let v = sanitize(&i);
            assert_eq!(v["captureEnabled"], false);
            assert_eq!(v, sanitize(&v))
        }
    }
}

#[cfg(test)]
#[test]
fn a_rejected_sqlite_commit_keeps_the_previous_policy_on_reopen() {
    let dir = tempfile::tempdir().unwrap();
    let raw = br#"{"captureEnabled":false,"injectEnabled":false,"future":{"schema":37}}"#;
    let legacy = dir.path().join("settings.json");
    fs::write(&legacy, raw).unwrap();
    let input = json!({"config":{"dataDir":dir.path()}});
    {
        let mut e = Engine::open(&input).unwrap();
        e.db.execute_batch("CREATE TEMP TRIGGER reject_settings BEFORE UPDATE ON meta WHEN new.k='settings' BEGIN SELECT RAISE(ABORT,'disk commit failure'); END;").unwrap();
        let err = e
            .settings_patch(&json!({"changes":{"captureEnabled":true}}))
            .unwrap_err();
        assert!(err.to_string().contains("disk commit failure"));
        assert_eq!(e.settings["captureEnabled"], false);
        assert!(e.db.is_autocommit());
    }
    let e = Engine::open(&input).unwrap();
    assert_eq!(e.settings["captureEnabled"], false);
    let data = parse(
        e.db.query_row("SELECT v FROM meta WHERE k='settings'", [], |r| r.get(0))
            .unwrap(),
    )
    .unwrap();
    assert_eq!(data["future"]["schema"], 37);
    assert_eq!(fs::read(legacy).unwrap(), raw);
}

// A malformed cutoff must never give the worker access to private history.
pub(crate) fn session_from(bytes: &[u8]) -> Value {
    if bytes.len() <= 512
        && let Ok(p) = serde_json::from_slice::<Value>(bytes)
        && p["read"].is_boolean()
        && p["write"].is_boolean()
        && p.get("writeFrom")
            .is_none_or(|t| t.as_u64().is_some_and(|n| n <= 9_007_199_254_740_991))
    {
        return p;
    }
    json!({"read":false,"write":false,"unavailable":true})
}
pub(crate) fn apply_session(p: &mut Value, patch: &Value, at: i64) -> Result<bool> {
    let mut changed = false;
    let before = p["write"] == true;
    for (k, v) in patch.as_object().context("policy")? {
        if k == "sessionId" {
            continue;
        }
        ensure!(
            matches!(k.as_str(), "read" | "write") && v.is_boolean() && p["unavailable"] != true,
            "invalid policy"
        );
        changed = true;
        p[k] = v.clone()
    }
    if !before && p["write"] == true {
        p["writeFrom"] = json!(at)
    }
    Ok(changed)
}
pub(crate) fn archive(i: &Value) -> Result<Value> {
    let sid = s(i, "sid");
    ensure!(
        !sid.trim().is_empty() && sid.encode_utf16().count() <= 180,
        "invalid session"
    );
    let mut p = if let Some(raw) = i["bytes"].as_str() {
        session_from(raw.as_bytes())
    } else {
        json!({"read":true,"write":true})
    };
    match s(i, "mode") {
        "lookup" => Ok(json!(sha(json!([i["profile"], sid]).to_string()))),
        "allowsHistory" => Ok(json!(
            p["write"] == true
                && p["writeFrom"]
                    .as_i64()
                    .is_none_or(|t| i["at"].as_i64().is_some_and(|n| n > t))
        )),
        "set" => {
            apply_session(&mut p, &i["patch"], i["now"].as_i64().unwrap_or_else(now))?;
            Ok(p)
        }
        _ => {
            p.as_object_mut().context("policy")?.remove("writeFrom");
            Ok(p)
        }
    }
}

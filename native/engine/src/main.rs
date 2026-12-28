mod inbox;
use anyhow::{Result, bail, ensure};
use memory_engine::*;
use serde_json::{Value, json};
use std::io::{self, Read, Write};
fn main() -> Result<()> {
    if std::env::args_os().nth(1).as_deref() == Some(std::ffi::OsStr::new("--usage-archive")) {
        let packet = serde_json::from_reader(io::stdin().lock().take(64 * 1024 * 1024))?;
        serde_json::to_writer(io::stdout().lock(), &usage_archive(&packet)?)?;
        return Ok(());
    }
    let mut engine = None;
    let mut lexical = Workspaces::default();
    let mut inbox = inbox::Inbox::default();
    while let Some((packet, importing)) = inbox.next(engine.as_ref())? {
        let mut r: Value = serde_json::from_slice(&packet)?;
        let deadline = r["deadline"].as_i64().unwrap_or_default();
        if importing
            && r["v"] == 3
            && deadline >= now()
            && Runtime::requires_database(s(&r, "op"), &r["input"])
        {
            if let Err(error) = inbox.defer(packet) {
                respond(&r["id"], Err(error))?;
            }
            continue;
        }
        drop(packet);
        // The IPC envelope controls the deadline. A caller's
        // message fields cannot extend a stalled search past its request.
        if r["op"] == "recall" && r["input"].is_object() {
            r["input"]["ipcDeadline"] = r["deadline"].clone();
        }
        let result = (|| -> Result<Option<Value>> {
            ensure!(r["v"] == 3, "protocol");
            ensure!(deadline >= now(), "deadline");
            let op = s(&r, "op");
            if op == "lexical" {
                return lexical.consume(&mut r["input"]).map(Some);
            }
            if let Some(result) = inspect(op, &r["input"]) {
                return result.map(Some);
            }
            if op == "assessAnswer" {
                return assess_answer(&r["input"])
                    .map(Some)
                    .ok_or_else(|| anyhow::anyhow!("unsupported answer type"));
            }
            if op == "resolveConfig" {
                return Ok(Some(resolve_config(&r["input"])));
            }
            if op == "open" {
                ensure!(engine.is_none(), "already open");
                engine = Some(Runtime::start(&r["input"])?);
            }
            let Some(ref mut engine) = engine else {
                bail!("not open")
            };
            if matches!(op, "panel" | "maintenance") {
                let id = r["id"].clone();
                if engine.defer_storage(op, &r["input"], deadline, move |result| {
                    respond(&id, result)
                })? {
                    return Ok(None);
                }
            }
            engine.handle_before(op, &r["input"], deadline).map(Some)
        })();
        if let Some(result) = result.transpose() {
            respond(&r["id"], result)?;
        }
    }
    if let Some(mut engine) = engine {
        engine.finish()?;
    }
    Ok(())
}

fn respond(id: &Value, result: Result<Value>) -> Result<()> {
    // Move the payload. Serializing a Value through json! would clone
    // an entire page of records and source references before encoding.
    let mut reply = json!({"id":id,"v":3});
    match result {
        Ok(value) => reply["value"] = value,
        Err(e) => reply["error"] = Value::String(e.to_string()),
    }
    let bytes = serde_json::to_vec(&reply)?;
    ensure!(bytes.len() <= 64 * 1024 * 1024, "response too large");
    // Keep the entire frame under one lock. A cold panel read may
    // complete out of order, with its own original request identifier.
    let mut writer = io::stdout().lock();
    writer.write_all(&(bytes.len() as u32).to_be_bytes())?;
    writer.write_all(&bytes)?;
    writer.flush()?;
    Ok(())
}

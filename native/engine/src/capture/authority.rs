//! Validate every edge between a receipt and its original intake. A child
//! can narrow ranges but can neither acquire a new source nor change owner.
use super::*;
use std::collections::{HashMap, HashSet};
fn key(id: &str, prefix: &str) -> bool {
    id.strip_prefix(prefix).is_some_and(|d| {
        d.len() == 24
            && d.bytes()
                .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
    })
}
fn bounds(r: &Value) -> Option<(u64, u64)> {
    let (a, b) = (r["from"].as_u64()?, r["to"].as_u64()?);
    (a < b && b <= 9_007_199_254_740_991).then_some((a, b))
}
#[derive(Default)]
pub(crate) struct Authority<'a> {
    parents: HashMap<&'a str, &'a Value>,
    intake: HashMap<&'a str, &'a Value>,
}
impl<'a> Authority<'a> {
    pub fn new(
        tasks: impl Iterator<Item = &'a Value>,
        turns: impl Iterator<Item = &'a Value>,
    ) -> Self {
        let mut out = Self::default();
        for t in tasks {
            out.parents.insert(s(t, "id"), t);
        }
        for t in turns {
            out.intake.insert(s(t, "id"), t);
        }
        out
    }
    pub fn resolve(&self, task: &'a Value, legacy: bool) -> Option<&'a Value> {
        let mut row = task;
        let mut visited = HashSet::new();
        loop {
            if !visited.insert(s(row, "id"))
                || row["revokedOnRestore"] == true
                || row["noSave"] == true
                || row["sessionId"] != task["sessionId"]
                || row["projectKey"] != task["projectKey"]
            {
                return None;
            }
            let refs = row["segment"]["entries"].as_array()?;
            if refs.is_empty() || !row["sourceIds"].is_null() && !row["sourceIds"].is_array() {
                return None;
            }
            for r in refs {
                bounds(r)?;
                if !key(s(r, "sourceId"), "src_")
                    || row["sourceIds"]
                        .as_array()
                        .is_some_and(|ids| !ids.contains(&r["sourceId"]))
                {
                    return None;
                }
            }
            let parent = ["parentTaskId", "recoveryOf", "completionOf"]
                .into_iter()
                .find_map(|field| (!row[field].is_null()).then_some(&row[field]));
            let turn = s(row, "turnKey");
            let link = turn.split(':').next()?;
            if key(link, "cap_") && parent.and_then(Value::as_str) != Some(link) {
                return None;
            }
            if turn.is_empty() {
                return (legacy
                    && visited.len() == 1
                    && parent.is_none()
                    && self.intake.is_empty()
                    && row.get("turnKey").is_none())
                .then_some(row);
            }
            let Some(parent) = parent else {
                let Some(entry) = self.intake.get(turn) else {
                    return (!turn.starts_with("turn_") && !turn.starts_with("cap_"))
                        .then_some(row);
                };
                if entry["sessionId"] != task["sessionId"]
                    || entry["projectKey"] != task["projectKey"]
                    || entry["noSave"] == true
                    || entry["revokedOnRestore"] == true
                {
                    return None;
                }
                let grants = entry["sourceIds"].as_array()?;
                return refs
                    .iter()
                    .all(|r| grants.contains(&r["sourceId"]))
                    .then_some(*entry);
            };
            let ancestor = self.parents.get(parent.as_str()?)?;
            let ranges = ancestor["segment"]["entries"].as_array()?;
            for r in refs {
                let (a, b) = bounds(r)?;
                if !ranges.iter().any(|p| {
                    p["sourceId"] == r["sourceId"]
                        && bounds(p).is_some_and(|(lo, hi)| lo <= a && hi >= b)
                }) {
                    return None;
                }
            }
            row = ancestor;
        }
    }
}
pub(crate) fn request(input: &Value) -> Result<Value> {
    let rows = input["rows"].as_array().context("missing journal")?;
    let intakes = input["intakes"].as_array().context("missing intakes")?;
    let authority = Authority::new(rows.iter(), intakes.iter());
    let Some(grant) = authority.resolve(&input["task"], false) else {
        return Ok(Value::Null);
    };
    Ok(json!(grant["id"]))
}

//! Join list and settlement prices by receipt, or by an explicitly unique
//! purchase on a civil day at a named store. Keep every linking source.
use super::*;
fn dated(row: &Value, store: &str) -> Option<String> {
    Some(format!(
        "{}:{store}",
        calendar::source_day(row)?.pred_opt()?
    ))
}
fn follow<'a>(row: &Value, rows: &'a [Value]) -> Option<&'a Value> {
    let seq = row["eventSeq"].as_i64()?;
    if s(row, "sessionId").is_empty() {
        return None;
    }
    let mut next = rows.iter().filter(|v| {
        v["sessionId"] == row["sessionId"]
            && v["eventSeq"]
                .as_i64()
                .is_some_and(|n| n > seq && n <= seq.saturating_add(2))
    });
    let v = next.next()?;
    if next.next().is_some() || calendar::source_day(v)? != calendar::source_day(row)? {
        return None;
    }
    Some(v)
}
fn price(raw: &str, ref_id: &str) -> Option<Value> {
    if unsure(raw)
        || raw.contains(['?', '？'])
        || rx!(r"(?i)including|shipping|plus|about|around|运费|大约").is_match(raw)
    {
        return None;
    }
    let low = raw.to_lowercase();
    let amt = proof::amounts(&low);
    let mut amounts = amt.iter().filter(|a| !a.unit.is_empty());
    let a = amounts.next()?;
    if amounts.next().is_some() {
        return None;
    }
    Some(
        json!({"unit":a.unit,"amount":display(a.amount),"value":low[a.start..a.end],"receipt":ref_id}),
    )
}
pub(super) fn resolve(
    db: &Connection,
    key: &str,
    query: &str,
    at: i64,
    rows: &[Value],
) -> Result<Option<Vec<Value>>> {
    let Some(c)=rx!(r"(?i)what percentage discount did i get on (?:the )?([^?？]+)|^(.+?)(?:在订单\s*([\w-]+)\s*)?的折扣百分比").captures(query)else{return Ok(None)};
    let name = c.get(1).or_else(|| c.get(2)).unwrap().as_str().trim();
    if name.is_empty() {
        return Ok(None);
    }
    let zh = c.get(2).is_some();
    let target = c.get(3).map(|m| m.as_str().to_lowercase());
    let n = regex::escape(name);
    let list = Regex::new(&format!(
        r"(?i)^(?:the )?original price of (?:the )?{n} on receipt ([\w-]+) was |^{n}在订单\s*([\w-]+)\s*的原价(?:是|为)"
    ))?;
    let paid = Regex::new(&format!(
        r"(?i)^i (?:bought|purchased) (?:the )?{n} for .+? on receipt ([\w-]+)[.!]?$|^我在订单\s*([\w-]+)\s*(?:购买|买)了{n}[，,](?:实际支付了?|实付)"
    ))?;
    let unique = Regex::new(&format!(
        r"(?i)^my only purchase at (.+?) yesterday was (?:the )?{n}\.?$"
    ))?;
    let invoice = Regex::new(&format!(
        r"(?i)^i paid .+? for the only {n} i bought at (.+?) yesterday\.?$"
    ))?;
    let mut witnesses: [Vec<(Value, Vec<Value>)>; 2] = Default::default();
    for row in rows {
        let text = s(row, "text");
        for (a, b) in proof::pieces(text) {
            let raw = &text[a..b];
            for (i, pattern) in [&list, &paid].into_iter().enumerate() {
                if let Some(m) = pattern.captures(raw) {
                    let ident = m
                        .get(1)
                        .or_else(|| m.get(2))
                        .unwrap()
                        .as_str()
                        .to_lowercase();
                    if target.as_ref().is_some_and(|id| ident != *id) {
                        continue;
                    }
                    if let Some(proof) = price(raw, &ident) {
                        witnesses[i].push((proof, vec![source::hit(row, a, b)]))
                    }
                }
            }
            if target.is_some() {
                continue;
            }
            if let Some(m) = unique.captures(raw)
                && let Some(id) = dated(row, &m[1].to_lowercase())
                && let Some(other) = follow(row, rows)
                && let re = s(other, "text")
                && rx!(r"(?i)^it was originally priced at [^\n.!?]+(?:\.\d+)?[.!]?$").is_match(re)
                && let Some(proof) = price(re, &id)
            {
                witnesses[0].push((
                    proof,
                    vec![source::hit(row, a, b), source::hit(other, 0, re.len())],
                ))
            }
            if let Some(m) = invoice.captures(raw)
                && let Some(id) = dated(row, &m[1].to_lowercase())
                && let Some(proof) = price(raw, &id)
            {
                witnesses[1].push((proof, vec![source::hit(row, a, b)]))
            }
        }
    }
    if witnesses.iter().all(Vec::is_empty) {
        if target.is_none() {
            let quoted = Regex::new(&format!(
                r"(?i)\d+(?:\.\d+)?%\s+discount on (?:the )?{n}(?:[.!]|$)"
            ))?;
            for r in binding::live(db, key, name, at)? {
                if quoted.is_match(s(&r, "content")) && !unsure(s(&r, "content")) {
                    return Ok(Some(vec![slot(query, vec![binding::record_hit(&r)])]));
                }
            }
        }
        return Ok(None);
    }
    let mut out = vec![];
    let mut values = vec![];
    for (i, set) in witnesses.into_iter().enumerate() {
        let mut proofs = vec![];
        let mut hits = vec![];
        for (v, hs) in set {
            if !proofs.contains(&v) {
                proofs.push(v);
                hits.extend(hs)
            }
        }
        let mut p = slot(
            &format!(
                "{name} {}",
                if i == 0 {
                    "original price"
                } else {
                    "paid price"
                }
            ),
            hits,
        );
        p["quantity"] =
            json!({"index":i,"subject":name,"operation":"discount","scope":{"role":"discount"}});
        p["atomicRelation"] = json!(true);
        let v = summary(&proofs);
        p["quantityProof"] = v.clone();
        values.push(v);
        out.push(p)
    }
    let check = describe(&values);
    let note = match (zh, check["result"].as_str()) {
        (true, Some(v)) => format!("[折扣核对] {v}%"),
        (false, Some(v)) => format!("[Verified discount] {v}%"),
        (true, None) => "[折扣待核对]".into(),
        (false, None) => "[Discount unconfirmed]".into(),
    };
    let n = usize::from(out[0]["found"] == 0);
    out[n]["evidenceNote"] = json!(format!("{note}\n"));
    Ok(Some(out))
}
pub(super) fn describe(values: &[Value]) -> Value {
    let mut check = json!({"scopeRole":"discount","unit":"%","result":null});
    if let [a, b] = values
        && a["unit"] == b["unit"]
        && !s(a, "receipt").is_empty()
        && a["receipt"] == b["receipt"]
        && let Some(base) = number(s(a, "amount"))
        && let Some(paid) = number(s(b, "amount"))
        && base > 0
        && paid <= base
        && let Some(saved) = (base - paid).checked_mul(100 * SCALE)
        && saved % base == 0
    {
        check["result"] = json!(display(saved / base))
    }
    check
}
pub(super) fn amount(p: &Value, answer: &str) -> bool {
    let re = if p["quantity"]["index"] == 0 {
        rx!(
            r"(?i)(?:originally priced at|original price (?:of [^,]+ )?was|原价[是为]?)\s*([$€£¥₹]?[\d,.]+(?:\s*元)?)"
        )
    } else {
        rx!(r"(?i)(?:bought [^,]+? for|paid|实付|实际支付了?)\s*([$€£¥₹]?[\d,.]+(?:\s*元)?)")
    };
    let mut found = false;
    for m in re.captures_iter(answer) {
        let amounts = proof::amounts(&m[1]);
        if amounts.len() != 1
            || display(amounts[0].amount) != p["quantityProof"]["amount"]
            || amounts[0].unit != p["quantityProof"]["unit"]
        {
            return false;
        }
        found = true
    }
    found
}
pub(super) fn covered(check: &Value, answer: &str) -> bool {
    let mut found = false;
    for (a, b) in proof::pieces(answer) {
        let t = &answer[a..b];
        if !rx!(r"(?i)discount|折扣").is_match(t) || unsure(t) {
            continue;
        }
        for m in rx!(r"(\d+(?:\.\d+)?)\s*[%％]").captures_iter(t) {
            if number(&m[1]).map(display).as_deref() != check["result"].as_str() {
                return false;
            }
            found = true
        }
    }
    found
}

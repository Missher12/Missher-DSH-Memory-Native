//! Preserve the physical dimension. Bits and bytes, base 1000 and 1024,
//! display diagonals and storage must not stand in for one another.
use super::*;
fn values<'a>(kind: &str, t: &'a str) -> Vec<i128> {
    let units = match kind {
        "speed" => rx!(r"\b(\d+(?:\.\d+)?)\s*(Gbps|Mbps|Kbps|kbps|bps|Gbit/s|Mbit/s)\b"),
        "storage" => rx!(r"\b(\d+(?:\.\d+)?)\s*(KiB|MiB|GiB|TiB|KB|MB|GB|TB|B)\b"),
        "screen" => rx!(r#"(?i)\b(\d+(?:\.\d+)?)[ -]*(inches|inch|in|cm|centimeters)\b"#),
        "discount" => rx!(r"\b(\d+(?:\.\d+)?)\s*(%|percent)"),
        _ => return vec![],
    };
    units
        .captures_iter(t)
        .filter_map(|c| {
            let (whole, part) = c[1].split_once('.').unwrap_or((&c[1], ""));
            if part.len() > 9 {
                return None;
            }
            let factor = match &c[2] {
                "Kbps" | "kbps" | "KB" => 1000,
                "Mbps" | "Mbit/s" | "MB" => 1_000_000,
                "Gbps" | "Gbit/s" | "GB" => 1_000_000_000,
                "TB" => 1_000_000_000_000,
                "KiB" => 1 << 10,
                "MiB" => 1 << 20,
                "GiB" => 1 << 30,
                "TiB" => 1 << 40,
                "cm" | "centimeters" => 100,
                "inches" | "inch" | "in" => 254,
                _ => 1,
            };
            let integer = format!("{whole}{part}").parse::<i128>().ok()?;
            integer
                .checked_mul(10i128.pow(9 - part.len() as u32))?
                .checked_mul(factor)
        })
        .collect()
}
pub(super) fn select(q: &str, spans: &[Fragment]) -> Option<Vec<Value>> {
    let prompt = q.trim_end_matches(['?', '？']).to_lowercase();
    let c=rx!(r"^what (?:is the |was the )?(capacity|download speed|upload speed|speed|size|discount)(?: of| is| i got on)? (?:my |the )?(.+)$").captures(&prompt)?;
    let kind = match &c[1] {
        "capacity" => "storage",
        "size" if rx!(r"\b(?:tv|monitor|screen|display)\b").is_match(&c[2]) => "screen",
        "download speed" | "upload speed" | "speed" => "speed",
        "discount" => "discount",
        _ => return None,
    };
    let words = c[2]
        .split_whitespace()
        .filter(|w| !matches!(*w, "new" | "current" | "my" | "the" | "of"))
        .collect::<Vec<_>>();
    let mut options = std::collections::BTreeMap::new();
    let mut most_recent = 0;
    for (i, span) in spans.iter().enumerate() {
        let t = span.text();
        if unsure(t)||rx!(r"(?i)\b(?:planning|plan to|expect|friend's|sister's|consider|hope|will|instead|might)\b").is_match(t){continue}
        let low = t.to_lowercase();
        let tokens = rx!(r"[a-z0-9]+")
            .find_iter(&low)
            .map(|w| w.as_str())
            .collect::<Vec<_>>();
        let own = words.iter().all(|w| tokens.contains(w));
        if c[1].contains("download") && !low.contains("download")
            || c[1].contains("upload") && !low.contains("upload")
        {
            continue;
        }
        let mut quote = *span;
        if !own {
            if kind != "speed"
                || !words
                    .iter()
                    .all(|w| matches!(*w, "internet" | "plan" | "connection"))
                || !low.starts_with("i upgraded to ")
            {
                continue;
            }
            let Some(prev) = i.checked_sub(1).and_then(|k| spans.get(k)) else {
                continue;
            };
            if prev.v["id"] != span.v["id"]
                || !rx!(r"(?i)^my (?:new )?internet (?:speed|plan|connection)\b")
                    .is_match(prev.text())
                || unsure(prev.text())
            {
                continue;
            }
            quote.start = prev.start
        }
        if kind == "discount" && !low.contains("discount") {
            continue;
        }
        let amount = values(kind, t);
        if amount.len() != 1 {
            continue;
        }
        let at = span.v["eventTime"]
            .as_i64()
            .or(span.v["at"].as_i64())
            .unwrap_or(0);
        if at < most_recent {
            continue;
        }
        if at > most_recent {
            options.clear();
            most_recent = at
        }
        options.insert(amount[0], quote.hit());
    }
    if kind == "screen" && options.is_empty() {
        return personal::adjacent(q, spans).or_else(|| Some(vec![slot(q, vec![])]));
    }
    let mut item = slot(q, vec![]);
    if options.len() == 1 {
        let (amount, hit) = options.into_iter().next()?;
        item = slot(q, vec![hit]);
        item["physicalQuantity"] = json!({"kind":kind,"value":amount.to_string()});
    }
    Some(vec![item])
}
pub(super) fn agree(expected: &Value, answer: &str) -> bool {
    let quantities = values(s(expected, "kind"), answer);
    !quantities.is_empty()
        && !unsure(answer)
        && quantities
            .into_iter()
            .all(|v| v.to_string() == expected["value"])
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn conversions() {
        for i in 1..125 {
            let n = values("speed", &format!("{i} Gbps"));
            assert_eq!(n, values("speed", &format!("{} Mbps", 1000 * i)));
            assert_ne!(n, values("speed", &format!("{i} GB/s")));
            assert_ne!(
                values("storage", &format!("{i} MB")),
                values("storage", &format!("{i} MiB"))
            );
        }
    }
}

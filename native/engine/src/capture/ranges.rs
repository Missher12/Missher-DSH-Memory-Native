//! The V2 API counts UTF-16 units while journals in SQLite bound UTF-8
//! bytes. Every split is computed on a grapheme boundary before conversion.
use super::*;
use crate::history::rx;
use unicode_segmentation::UnicodeSegmentation;
const MIN: usize = 1200;
fn units(s: &str) -> usize {
    s.encode_utf16().count()
}
fn full_stop(text: &str, k: usize) -> bool {
    let Some(c) = text[..k].chars().next_back() else {
        return false;
    };
    if c != '.' {
        return "。！？!?\n".contains(c);
    }
    if text[k..].chars().next().is_some_and(|x| !x.is_whitespace()) {
        return false;
    }
    let word = text[..k - 1]
        .rsplit(|c: char| !c.is_ascii_alphabetic())
        .next()
        .unwrap_or("");
    !(word.len() == 1 && word.as_bytes()[0].is_ascii_uppercase()
        || rx!(
            r"(?i)^(?:mr|mrs|ms|dr|prof|st|jr|sr|jan|feb|mar|apr|jun|jul|aug|sept?|oct|nov|dec)$"
        )
        .is_match(word))
}
// Return both coordinate systems. Sentence preference is bounded so that a
// missing stop in very long source text cannot turn segmentation quadratic.
fn choose(text: &str, ideal: usize, min: usize, max: usize, align: bool) -> Option<(usize, usize)> {
    let (mut pos, mut near, mut stop) = (0usize, None, None);
    for (start, cluster) in text.grapheme_indices(true) {
        pos += units(cluster);
        if pos > max {
            break;
        }
        if pos < min {
            continue;
        }
        let end = start + cluster.len();
        let dist = pos.abs_diff(ideal);
        let entry = (dist, pos, end);
        if near.is_none_or(|p| entry < p) {
            near = Some(entry)
        }
        if align && dist <= 240 && full_stop(text, end) && stop.is_none_or(|p| entry < p) {
            stop = Some(entry)
        }
        if pos > ideal.saturating_add(240) {
            break;
        }
    }
    stop.or(near).map(|(_, n, at)| (n, at))
}
pub(super) fn cut(t: &str, limit: usize, align: bool) -> (usize, usize) {
    let limit = limit.max(1);
    // The entire remaining string can fit even when its byte length exceeds
    // the limit, so prefer exact completion to a prior sentence.
    if t.encode_utf16().take(limit.saturating_add(1)).count() <= limit {
        return (units(t), t.len());
    }
    if !align {
        let mut n = 0;
        let mut last = None;
        for c in t.chars() {
            if n > limit {
                break;
            }
            if c == '\n' && n > 100 {
                last = Some(n + 1)
            }
            n += c.len_utf16()
        }
        if let Some(ideal) = last
            && let Some(p) = choose(t, ideal, 1, ideal, false)
        {
            return p;
        }
    }
    if let Some(p) = choose(t, limit, 1, limit, align) {
        return p;
    }
    // A pathological combining sequence can exceed the entire request. Keep
    // scalar boundaries and guarantee progress even at a one-unit limit.
    let mut length = 0;
    let mut end = 0;
    for c in t.chars() {
        if length > 0 && length + c.len_utf16() > limit {
            break;
        }
        length += c.len_utf16();
        end += c.len_utf8()
    }
    (length, end)
}
fn point(v: &Value, k: &str) -> Result<usize> {
    usize::try_from(
        v[k].as_u64()
            .filter(|n| *n <= 9_007_199_254_740_991)
            .context("invalid source offset")?,
    )
    .context("source offset")
}
fn split(i: &Value) -> Result<Value> {
    let entries = i["entries"].as_array().context("entries")?;
    let mut spans = vec![];
    let mut total = 0usize;
    for e in entries {
        // Invalid or missing bounds mean this receipt cannot be split.
        // Keep it visible without manufacturing a range or aborting other tasks.
        let (Ok(lo), Ok(hi)) = (point(e, "from"), point(e, "to")) else {
            return Ok(Value::Null);
        };
        if hi <= lo {
            return Ok(Value::Null);
        }
        total = total.checked_add(hi - lo).context("range overflow")?;
        spans.push((lo, hi));
    }
    if total < 2 * MIN {
        return Ok(Value::Null);
    }
    let mut target = total / 2;
    let mut start = 0;
    for (n, &(lo, hi)) in spans.iter().enumerate() {
        let end = start + (hi - lo);
        if start < target
            && target < end
            && let Some(t) = i["texts"][n].as_str()
        {
            let min = lo + MIN.saturating_sub(start);
            let max = hi.min(lo + total.saturating_sub(MIN + start));
            let Some((safe, _)) = choose(t, lo + target - start, min, max, i["align"] != false)
            else {
                return Ok(Value::Null);
            };
            target = start + (safe - lo);
            break;
        }
        start = end;
    }
    let (mut left, mut right, mut offset) = (vec![], vec![], 0);
    for (v, (lo, hi)) in entries.iter().zip(spans) {
        let pos = lo + target.saturating_sub(offset).min(hi - lo);
        if pos > lo {
            let mut a = v.clone();
            a["to"] = json!(pos);
            left.push(a)
        }
        if pos < hi {
            let mut b = v.clone();
            b["from"] = json!(pos);
            right.push(b)
        }
        offset += hi - lo
    }
    Ok(json!([left, right]))
}
fn segments(i: &Value) -> Result<Value> {
    let limit = i["limit"].as_u64().unwrap_or(8000).max(1000) as usize;
    let mut groups = vec![];
    let mut group = vec![];
    let mut used = 0usize;
    let align = i["align"] != false;
    for v in i["sources"].as_array().context("sources")? {
        let mut rest = s(v, "text");
        let mut from = 0;
        while !rest.is_empty() {
            if align
                && used > 0
                && limit.saturating_sub(used + 64) < rest.encode_utf16().take(500).count()
            {
                groups.push(std::mem::take(&mut group));
                used = 0;
            }
            let room = limit.saturating_sub(used + 64).max(500);
            let (size, k) = cut(rest, room, align);
            let text = &rest[..k];
            let label = if v["role"] == "assistant" {
                "助手".to_owned()
            } else {
                "内部上下文（unknown）".to_owned()
            };
            let width = size + units(&label) + units(s(v, "id")) + 6;
            if used > 0 && used + width > limit {
                groups.push(std::mem::take(&mut group));
                used = 0
            }
            group.push(json!({"sourceId":v["id"],"sessionId":v["sessionId"],"messageId":v["messageId"],"role":v["role"],"at":v["at"],"from":from,"to":from+size,"text":text}));
            used += width;
            from += size;
            rest = &rest[k..];
        }
    }
    if !group.is_empty() {
        groups.push(group)
    }
    Ok(json!(groups))
}
pub fn request(i: &Value) -> Result<Value> {
    match s(i, "action") {
        "segment" => segments(i),
        "split" => split(i),
        "sentence" => {
            let t = s(i, "text");
            let ideal = point(i, "ideal")?;
            let lo = point(i, "floor")?.max(ideal.saturating_sub(240));
            let hi = point(i, "ceiling")?.min(ideal + 240);
            Ok(json!(choose(t, ideal, lo, hi, true).map_or(ideal, |x| x.0)))
        }
        _ => bail!("invalid source operation"),
    }
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn chunks_partition_original_text_on_both_coordinate_systems() {
        for cluster in ["😀", "👩‍👩‍👧‍👦", "🇨🇳", "e\u{301}", "\r\n", "क्‍ष"]
        {
            let text = format!(
                "Dr. Luo published v4.1.2. {}{}。{}",
                cluster.repeat(68),
                "雨".repeat(50),
                cluster.repeat(3)
            );
            for cap in 16..64 {
                let mut rest = text.as_str();
                let mut length = 0;
                while !rest.is_empty() {
                    let (units_count, end) = cut(rest, cap, true);
                    assert!(end > 0 && units_count <= cap);
                    assert_eq!(
                        rest[..end].graphemes(true).collect::<String>(),
                        &rest[..end]
                    );
                    assert!(
                        end == rest.len() || rest.grapheme_indices(true).any(|(p, _)| p == end)
                    );
                    rest = &rest[end..];
                    length += units_count;
                }
                assert_eq!(units(&text), length)
            }
        }
    }
}

//! Parse only the number at the matched location. Unit and relation are checked
//! by the calling evidence rule, so "42 total" never implies "42 remaining".
use super::*;
pub(super) fn lexer() -> &'static Regex {
    rx!(
        r"(?i)\d+(?:\.\d+)?|[零〇一二两三四五六七八九十百千万]+(?:个?半)?|半|\b(?:(?:twenty|thirty|forty|fifty|sixty|seventy|eighty|ninety)(?:[- ](?:one|two|three|four|five|six|seven|eight|nine))?|zero|one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|thirteen|fourteen|fifteen|sixteen|seventeen|eighteen|nineteen|half)\b"
    )
}
pub(super) fn parse(t: &str) -> Option<f64> {
    if let Ok(v) = t.parse::<f64>() {
        return v.is_finite().then_some(v);
    }
    if matches!(t, "半" | "half") {
        return Some(0.5);
    }
    if t.is_ascii() {
        let small = [
            "zero",
            "one",
            "two",
            "three",
            "four",
            "five",
            "six",
            "seven",
            "eight",
            "nine",
            "ten",
            "eleven",
            "twelve",
            "thirteen",
            "fourteen",
            "fifteen",
            "sixteen",
            "seventeen",
            "eighteen",
            "nineteen",
        ];
        let tens = [
            "twenty", "thirty", "forty", "fifty", "sixty", "seventy", "eighty", "ninety",
        ];
        let low = t.to_ascii_lowercase();
        let mut parts = low.split(['-', ' ']);
        let first = parts.next()?;
        let n = if let Some(i) = small.iter().position(|w| *w == first) {
            i
        } else {
            let n = 10 * (tens.iter().position(|w| *w == first)? + 2);
            n + if let Some(last) = parts.next() {
                small[..10].iter().position(|w| *w == last)?
            } else {
                0
            }
        };
        return parts.next().is_none().then_some(n as f64);
    }
    let mut value = 0u64;
    let mut digit = None;
    let mut last = 100000;
    let frac = if t.ends_with('半') { 0.5 } else { 0.0 };
    for ch in t.trim_end_matches('半').trim_end_matches('个').chars() {
        let mult = match ch {
            '十' => 10,
            '百' => 100,
            '千' => 1000,
            '万' => 10000,
            _ => {
                let n = match ch {
                    '两' => 2,
                    '〇' => 0,
                    _ => "零一二三四五六七八九".chars().position(|c| c == ch)? as u64,
                };
                digit = Some(digit.unwrap_or(0u64).checked_mul(10)?.checked_add(n)?);
                continue;
            }
        };
        if mult >= last {
            return None;
        }
        value = value.checked_add(digit.take().unwrap_or(1).checked_mul(mult)?)?;
        last = mult;
    }
    Some(value.checked_add(digit.unwrap_or(0))? as f64 + frac)
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn forms() {
        for (raw, expected) in [
            ("半", 0.5),
            ("一个半", 1.5),
            ("十", 10.),
            ("两百零四", 204.),
            ("forty", 40.),
            ("seventy-two", 72.),
            ("Two", 2.),
        ] {
            assert_eq!(parse(raw), Some(expected))
        }
        for n in 0..1024 {
            assert_eq!(parse(&n.to_string()), Some(n as f64))
        }
    }
}

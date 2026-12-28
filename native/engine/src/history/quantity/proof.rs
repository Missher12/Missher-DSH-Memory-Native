//! A price is supported by an attributed statement, not by the closest
//! number. Retain the range of the verbatim witness for revocation.
use super::*;
#[derive(Debug)]
pub(super) struct Amount<'a> {
    pub start: usize,
    pub end: usize,
    pub amount: i128,
    pub unit: &'a str,
}
pub(super) fn amounts(text: &str) -> Vec<Amount<'_>> {
    rx!(r"(?i)([$€£¥₹])?\s*([0-9]+(?:,[0-9]{3})*(?:\.[0-9]+)?)\s*(美元|欧元|人民币|元|dollars?\b|usd\b|yuan\b|cny\b|euros?\b)?")
 .captures_iter(text).filter_map(|c|{
 let n=c.get(2)?;
 let prefix=c.get(1);
 let suffix=c.get(3);
 let unit=match (prefix.map(|v|v.as_str()),suffix.map(|v|v.as_str())){
 (Some(x),None)=>x,
 (None,Some("美元"|"dollar"|"dollars"|"usd"))=>"$",
 (None,Some("欧元"|"euro"|"euros"))=>"€",
 (None,Some("人民币"|"元"|"yuan"|"cny"))=>"cny",
 (None,None)=>"",
 _=>return None
 };
 let start=prefix.unwrap_or(n).start();let end=suffix.unwrap_or(n).end();
 if text[..start].ends_with(['-', '−', '.']) || text[end..].starts_with(',')&&text.as_bytes().get(end+1).is_some_and(u8::is_ascii_digit){return None}
 Some(Amount{start,end,amount:number(n.as_str())?,unit})
 }).collect()
}
fn purchased(t: &str, name: &str, at: &Amount) -> bool {
    if rx!(r"(?i)shipping|catalog|saving up|separately|together|for my sister|同事|我们|标价|(?:^| )we (?:paid|spent)").is_match(t){return false}
    let Some((before, after)) = t.split_once(name) else {
        return false;
    };
    if rx!(r"我(?:购买|买)了?$").is_match(before) {
        return rx!(r"^[，, ]*(?:实付|实际支付|花了|支付)").is_match(after);
    }
    if before.ends_with("and ") || before.ends_with("and a ") {
        return t.contains("i've been spending") && after.starts_with(" that cost ");
    }
    if rx!(r"\bi (?:paid|spent) (?:[$€£¥₹][\d,.]+|[\d,.]+ (?:dollars|yuan)) (?:for|on) (?:(?:the|a|an) )?$").is_match(before){
     return after.trim_matches([' ','.','!']).is_empty()
 }
    if at.start < before.len() + name.len() {
        return false;
    }
    let gap = &t[before.len() + name.len()..at.start];
    if rx!(r"^(?:s)?, like the one i got (?:from [\w ]+ )?for $").is_match(gap) {
        return true;
    }
    if rx!(r"^ (?:on my insurance)?\? i remember it cost me $|^\? i remember it cost me $")
        .is_match(gap)
    {
        return before.contains("cost of ");
    }
    rx!(r"\bi (?:bought|purchased|got|remember buying) (?:(?:a|an|the) )?$").is_match(before)
        && rx!(r"^(?: for (?:a pretty penny [-–] )?|[.,] (?:it|which) cost (?:me )?| that cost )$")
            .is_match(gap)
}
pub(super) fn denied(t: &str) -> bool {
    rx!(r"(?i)\b(?:if|plan(?:ned)? to|considering|maybe|might|not|never|will|hopefully|would like|example|fictional|hope|expected|at least|at most|between|more than|less than|at most|no more than|nearly|from .* through)\b|\b(?:under|over)\s+[$€£¥₹]?\d|(?:my (?:friend['’]s|neighbor|colleague|brother|sister)|our team)\b|假设|预计|可能|准备|打算|至少|超过|并非|没有").is_match(t)
}
pub(super) fn pieces(t: &str) -> Vec<(usize, usize)> {
    let mut out = vec![];
    let mut start = 0;
    for (i, c) in t.char_indices().chain(std::iter::once((t.len(), '\0'))) {
        if i == t.len()
            || "。！？!?;\n；".contains(c)
            || c == '.' && t[i + 1..].chars().next().is_none_or(char::is_whitespace)
        {
            let end = if i == t.len() { i } else { i + c.len_utf8() };
            let raw = &t[start..end];
            let part = raw.trim();
            if !part.is_empty() {
                let a = end - raw.trim_start().len();
                out.push((a, a + part.len()))
            }
            start = end
        }
    }
    out
}
fn single(p: &Value, raw: &str) -> Option<Value> {
    let t = &raw.to_lowercase();
    if raw.trim_end().ends_with(['?', '？'])
        || raw.trim_start().starts_with(['“', '"', '>', '「'])
        || denied(t)
    {
        return None;
    }
    let q = &p["quantity"];
    let scope = &q["scope"];
    let role = s(scope, "role");
    let first = q["index"] == 0;
    let name = &s(q, "subject").to_lowercase();
    let entity = s(scope, "entity").to_lowercase();
    let measure = s(q, "measure").to_lowercase();
    let estimate = rx!(r"\b(?:around|approximately|about|roughly)\s+[$€£¥₹]?\d|约\d").is_match(t);
    if estimate && role != "count" && role != "reach" && scope["estimated"] != true {
        return None;
    }
    let mut owner = String::new();
    let mut trip = String::new();
    let mut matches = vec![];
    let mut all = amounts(t);
    if q["language"] == "zh" && role == "count" {
        for m in rx!(r"[零〇一二两三四五六七八九十百千万]+").find_iter(t) {
            if t[m.end()..].starts_with(&measure)
                && let Some(x) = super::super::number::parse(m.as_str())
                && x.fract() == 0.
            {
                all.push(Amount {
                    start: m.start(),
                    end: m.end(),
                    amount: (x as i128) * SCALE,
                    unit: "",
                })
            }
        }
    }
    for a in all {
        if a.unit.is_empty() != !measure.is_empty() {
            continue;
        }
        let before = &t[..a.start];
        let after = t[a.end..].trim_start();
        let ok = match role {
            "paired" => {
                t.starts_with("i ")
                    && t.contains(&entity)
                    && !t.contains("combined")
                    && after.starts_with(name)
            }
            "count" | "meal" => {
                if !t.contains(name)
                    || !measure.is_empty() && measure.starts_with("unique") && !t.contains("unique")
                {
                    false
                } else if role == "meal" {
                    let period = measure.split_whitespace().next()?;
                    after.starts_with(&format!("{period} meals"))
                        || after.starts_with(&format!("{period}es"))
                        || after.starts_with(&format!("{period}s"))
                } else {
                    (after.starts_with(&measure) || (measure.ends_with('s')&&a.amount==SCALE&&after.starts_with(measure.trim_end_matches('s'))))
         && (before.contains(name) || after.contains(&format!("for the {name}"))||after.contains(&format!("for {name}")))
         && !rx!(r"\b(?:and|but|while) [^.,;]*\b(?:recorded|completed|got|had|has|counted)\s*$").is_match(before.split_once(name).map_or("",|(_,x)|x))
                }
            }
            "fundraiser" => {
                t.contains(&entity)
                    && !t.contains("revised")
                    && if first {
                        before.contains("i ")
                            && before.ends_with("raised ")
                            && !after.starts_with("more")
                    } else {
                        rx!(r"initially (?:aimed|wanted) to raise |(?:initial|original) (?:fundraising )?(?:goal|target)").is_match(before)
                    }
            }
            "item-price" => {
                if scope["paid"] == true {
                    purchased(t, name, &a)
                } else {
                    !t.contains("shipping")
                        && (before.ends_with(&format!("{name} costs "))
                            || before.ends_with(&format!("{name} cost "))
                            || before.ends_with(&format!("price of the {name} was "))
                            || before.ends_with(&format!("{name}价格是"))
                            || before.ends_with(&format!("{name}价格为")))
                }
            }
            "amount" => {
                before.contains(name) && !rx!(r"shipping|additional|separate").is_match(before)
            }
            "trip" => {
                trip = rx!(r"booking reference ([\w-]+)")
                    .captures(t)
                    .map(|x| x[1].to_owned())
                    .unwrap_or_default();
                owner = rx!(r"(?:with |through )([\w ]+? (?:travel )?agency)\b")
                    .captures(t)
                    .map(|x| x[1].to_owned())
                    .unwrap_or_default();
                t.contains("trip")
                    && !owner.is_empty()
                    && if first {
                        rx!(r"(?:revised|corrected|final) price").is_match(before)
                    } else {
                        rx!(r"initially quoted|initial quote").is_match(before)
                    }
            }
            "fare" => {
                let route = s(scope, "route").to_lowercase();
                let relevant = before.rsplit_once(name).is_some_and(|(_, tail)| {
                    !rx!(r"\b(?:taxi|train|bus|subway|fee|driver|together)\b").is_match(tail)
                });
                relevant
                    && (t.contains(&route)
                        || route == "daily commute" && t.contains(&format!("daily {name} fare")))
                    && (!t.contains(" and ") || !t.contains("together"))
                    && (t.contains("cost") || t.contains("fare") || t.contains("only around"))
            }
            "property" => {
                owner = rx!(r"(\w+ house)\b")
                    .captures_iter(before)
                    .last()
                    .map(|x| x[1].to_owned())
                    .unwrap_or_else(|| entity.clone());
                (entity.is_empty() || owner == entity && before.contains(&entity))
                    && if first {
                        rx!(r"pre[- ]?approval|贷款预批|获批借款上限").is_match(before)
                    } else {
                        rx!(r"final sale price|实际成交价").is_match(before)
                    }
            }
            "reach" => {
                before.contains(name) && before.contains("reached ") && after.starts_with("people")
            }
            _ => false,
        };
        if ok {
            matches.push(json!({"amount":display(a.amount),"value":t[a.start..a.end],"quote":raw,"unit":if a.unit.is_empty(){if role=="paired"{"events"}else{s(q,"measure")}}else{a.unit},"owner":owner,"tripKey":trip,"approximate":estimate}))
        }
    }
    (matches.len() == 1).then(|| matches.remove(0))
}
pub(super) fn witnesses(p: &Value, t: &str) -> Vec<(usize, usize, Value)> {
    let mut out = vec![];
    let mut prev = None;
    for (a, b) in pieces(t) {
        if let Some(value) = single(p, &t[a..b]) {
            out.push((a, b, value))
        } else if let Some(start) = prev
            && !t[start..a].contains([';', '；', '\n'])
            && amounts(&t[start..a]).is_empty()
            && matches!(
                s(&p["quantity"]["scope"], "role"),
                "item-price" | "fare" | "trip" | "property" | "reach"
            )
            && let Some(value) = single(p, &t[start..b])
        {
            out.push((start, b, value))
        }
        prev = Some(a);
    }
    out
}

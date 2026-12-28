//! Keep the full subject and its qualifiers. Only split coordinated
//! quantities if a single operation and a meaningful field can be identified.
use super::*;
fn clean(x: &str) -> String {
    rx!(r"(?i)^(?:(?:my|the|a|an|your)\s+)+")
        .replace(x.trim(), "")
        .trim()
        .to_owned()
}
fn items(t: &str) -> Vec<String> {
    let t = rx!(r"(?i)\s+(?:i (?:bought|purchased)|in total|altogether)$").replace(t, "");
    if t.contains(',') {
        t.split(',')
            .map(|x| clean(x.trim().trim_start_matches("and ")))
            .collect()
    } else {
        rx!(r"(?i) and |和|以及|与|、")
            .split(&t)
            .map(clean)
            .collect()
    }
}
pub(super) fn plan(query: &str) -> Vec<Value> {
    let raw = query
        .split(['?', '？'])
        .next()
        .unwrap_or("")
        .trim()
        .trim_end_matches(['.', '。']);
    if !rx!(r"(?i)\b(?:total|difference|more|save|sum|spend)\b|合计|一共|高多少|总共").is_match(raw)
    {
        return vec![];
    }
    let zh = rx!(r"[\p{Han}]").is_match(raw);
    let mut role = "count";
    let mut op = "sum";
    let mut measure = None;
    let mut route = String::new();
    let mut entity = String::new();
    let mut paid = false;
    let mut actual = false;
    let mut estimated = false;
    let subjects:Vec<String>=if let Some(c)=rx!(r"(?i)how much more (?:money )?did i raise than my (?:initial|original) (?:fundraising )?goal (?:in|at|for) (.+)$").captures(raw){
   role="fundraiser"; op="difference";entity=clean(&c[1]);
   vec!["amount raised".into(),"initial goal".into()]
 }else if let Some(c)=rx!(r"(?i)how much (?:will|would) i save by taking (?:a |the )?(\w+) (from .+? to .+?) instead of (?:a |the )?(\w+)$").captures(raw){
   role="fare";op="difference";estimated=true;route=c[2].to_string();vec![clean(&c[3]),clean(&c[1])]
 }else if let Some(c)=rx!(r"(?i)(?:for my (.+?), )?how much more expensive was (.+?) (?:compared to|than) (.+)$").captures(raw){
   role="fare";op="difference";route=c.get(1).map_or("",|m|m.as_str()).to_string();
   [&c[2],&c[3]].map(|a|clean(a.trim_end_matches(" ride").trim_end_matches(" fare"))).to_vec()
 }else if rx!(r"(?i)how much more did i have to pay for the (?:trip|flight) after the initial quote").is_match(raw){
   role="trip";op="difference";vec!["corrected price".into(),"initial quote".into()]
 }else if let Some(c)=rx!(r"(?i)how much more was (.+?) than (.+)$|^(.+?)比(.+?)高多少(?:钱|元)$").captures(raw){
    op="difference";
    let i=if c.get(1).is_some(){1}else{3};
    let left=clean(&c[i]);let right=clean(&c[i+1]);
    role="amount";
    if rx!(r"(?i)pre[- ]?approval|贷款预批").is_match(&left)&&rx!(r"(?i)final sale price|成交价").is_match(&right){
       role="property";
       entity=if zh{left.split("贷款").next().unwrap().to_owned()}else{left.split_once(" for ").map_or(String::new(),|(_,x)|clean(x))};
    }else if !rx!(r"(?i)\b(?:price|budget|cost|expense|charge|fee)\b|价格|预算|费用|成本").is_match(&left){return vec![]}
    vec![left,right]
 }else if let Some(c)=rx!(r"(?i)total number of (\w+) and (\w+) (?:i have|i recorded) (?:in|for) (.+)$").captures(raw){
    role="paired";entity=clean(&c[3]);vec![c[1].to_string(),c[2].to_string()]
 }else if let Some(c)=rx!(r"(?i)(?:total number|total|sum) of (.+?)(?: (?:recorded|completed))? (?:on|for|from|by|in) (.+)$").captures(raw){
    let m=c[1].trim();
    if m.len()>64||rx!(r"(?i)\b(?:days?|hours?|minutes?|time|distance|years?)\b").is_match(m){return vec![]}
    measure=Some(m.to_owned());
    if rx!(r"(?i)unique|distinct|different|people reached").is_match(m){op="nonadditive"}
    if rx!(r"(?i)lunch|breakfast|dinner").is_match(m){role="meal"}
    if rx!(r"(?i)people reached|reported reach counts").is_match(m){role="reach";measure=Some("people".to_owned())}
    if let Some(a)=rx!(r"(?i)^my (most popular|latest) videos on (.+)$").captures(&c[2]){
       items(&a[2]).iter().map(|x|format!("{} {x} video",&a[1])).collect()
    }else{items(&c[2])}
 }else if let Some(c)=rx!(r"^(.+?)(?:合计|一共|总共)(?:有|完成了?)?多少([次条个项场份只笔张本台件].+)$").captures(raw){
    measure=Some(c[2].to_string());items(&c[1])
 }else if let Some(c)=rx!(r"(?i)(?:difference in price between|total cost of|total price of|total amount i spent on|how much did i spend on) (.+)$|^(?:我买|我购买)?(.+?)(?:合计|一共|总共)(?:花了?)?多少钱$").captures(raw){
   role="item-price";
   actual=rx!(r"(?i)spent|spend|花了|^我买").is_match(raw);
   paid=actual||rx!(r"(?i)i (?:purchased|bought)").is_match(raw);
   if rx!(r"(?i)difference in price").is_match(raw){op="absolute-difference"}
   items(c.get(1).or_else(||c.get(2)).unwrap().as_str())
 }else{return vec![]};
    if subjects.is_empty()
        || subjects.len() < 2 && !actual
        || subjects.iter().any(|x| x.is_empty() || x.len() > 300)
    {
        return vec![];
    }
    subjects.iter().enumerate().map(|(i,x)|{
   let mut p=slot(x,vec![]);
   let measure=if role=="paired"{Some(x.clone())}else{measure.clone()};
   p["quantity"]=json!({"operation":op,"index":i,"subject":x,"measure":measure,"language":if zh{"zh"}else{"en"},"scope":{"entity":entity,"role":role,"route":route,"paid":paid,"spender":actual,"estimated":estimated}});
   p
 }).collect()
}

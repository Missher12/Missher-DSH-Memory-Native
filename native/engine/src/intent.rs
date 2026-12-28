//! Resolve the requested validity interval independently of observation time.
use super::*;
use chrono::{Local, NaiveDate, TimeZone};
static DATE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"(\d{4})[年/-](\d{1,2})[月/-](\d{1,2})日?").unwrap());
static AGO: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"(\d{1,4}|[一二三四五六七八九十两])(天|周|星期)前").unwrap());
static OBJECT: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"([\p{Han}A-Za-z0-9_-]+?(?:设备|路由器|服务器|传感器|机房|数据库|集群|服务实例))的?(?:温度|湿度|电压|功率|容量|压力|转速|电流)").unwrap()
});
pub fn time(q: String) -> Result<(String, Option<i64>)> {
    time_at(q, now())
}
pub fn time_at(mut q: String, clock: i64) -> Result<(String, Option<i64>)> {
    let mut instant = None;
    if q.contains(['年', '/', '-'])
        && let Some(m) = DATE.captures(&q)
    {
        let d = NaiveDate::from_ymd_opt(m[1].parse()?, m[2].parse()?, m[3].parse()?)
            .context("invalid date")?;
        instant = Some(
            Local
                .from_local_datetime(&d.and_hms_opt(12, 0, 0).unwrap())
                .earliest()
                .context("local date")?
                .timestamp_millis(),
        );
        q = DATE.replace(&q, "").into_owned();
    } else if q.contains("前")
        && let Some(m) = AGO.captures(&q)
    {
        let count = match &m[1] {
            "两" => 2,
            x => x.parse::<i64>().unwrap_or_else(|_| {
                "一二三四五六七八九十"
                    .chars()
                    .position(|c| x.starts_with(c))
                    .unwrap_or(0) as i64
                    + 1
            }),
        };
        instant = clock.checked_sub(count * if &m[2] == "天" { 1 } else { 7 } * 86400000);
        q = AGO.replace(&q, "").into_owned();
    }
    Ok((
        q.replace("按之前的约定", "按约定")
            .replace("按之前约定", "按约定")
            .replace("约定的网关", "网关"),
        instant,
    ))
}
pub fn object(text: &str) -> Option<String> {
    OBJECT.captures(text).map(|m| {
        m[1].trim_start_matches("请问")
            .trim_start_matches("请查询")
            .to_owned()
    })
}
pub fn compact(q: &str) -> bool {
    q.chars().count() <= 240
        && ((q.contains('和') || q.contains('与') || q.contains('、'))
            && [
                "版本", "依赖", "湿度", "温度", "端口", "超时", "容量", "功率", "期限", "电压",
            ]
            .iter()
            .any(|w| q.contains(w))
            || [
                "请查",
                "查一下",
                "注明",
                "补到",
                "按约定",
                "按之前",
                "告诉我",
                "回忆",
                "请列出",
            ]
            .iter()
            .any(|w| q.contains(w))
                && ["端口", "超时", "版本", "上限", "规格", "阈值", "期限"]
                    .iter()
                    .any(|x| q.contains(x)))
}
pub fn valid_at(v: &Value, when: Option<i64>, old: bool) -> bool {
    if when.is_none() && old {
        return true;
    }
    let instant = when.unwrap_or_else(now);
    if when.is_some() && v["validFrom"].is_null() && v["validTo"].is_null() {
        return false;
    }
    v["validFrom"].as_i64().is_none_or(|start| start <= instant)
        && v["validTo"].as_i64().is_none_or(|end| end > instant)
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn interval_is_half_open() {
        for n in 1..300 {
            let v = json!({"validFrom":n,"validTo":n+2,"observedAt":n+4});
            for i in n - 1..n + 4 {
                assert_eq!(valid_at(&v, Some(i), true), (n..n + 2).contains(&i))
            }
        }
    }
}

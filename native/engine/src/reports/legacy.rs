//! The V2 panel consumes structured proof plans. Project the verified V3
//! result at the wire boundary only. Never re-search, re-authorize a source,
//! infer a missing value, or replace the native report stored in SQLite.
use super::*;
use crate::history::rx;

// Keep the small set of fields whose types differ in the two protocols.
// Only the stateless V3 answer readers need to invert this projection.
fn replace(obj: &mut Value, key: &str, alt: &str, value: Value) {
    if obj[key] != value && obj.get(alt).is_none() {
        if let Some(old) = obj.get(key).cloned() {
            obj[alt] = old;
        }
        obj[key] = value;
    }
}
fn restore(obj: &mut Value, key: &str, alt: &str) {
    if let Some(value) = obj.as_object_mut().and_then(|m| m.remove(alt)) {
        obj[key] = value
    }
}
pub(crate) fn read_count(c: &mut Value) {
    restore(c, "scope", "nativeScope");
    restore(c, "measure", "nativeMeasure");
    restore(c, "action", "nativeAction");
}
pub(crate) fn read_question(p: &mut Value) {
    restore(p, "detail", "nativeDetail");
    if p["declaredCount"].is_object() {
        read_count(&mut p["declaredCount"])
    }
    if p["eventCount"].is_object() {
        restore(&mut p["eventCount"], "topic", "nativeTopic")
    }
    if p["quantity"].is_object() {
        restore(&mut p["quantity"], "subject", "nativeSubject");
        restore(&mut p["quantity"], "scope", "nativeScope");
    }
}
pub(crate) fn read_check(c: &mut Value) {
    restore(c, "scopeRole", "nativeScopeRole")
}

fn words(text: &str) -> Vec<String> {
    let t = text.to_lowercase().replace('’', "'");
    let clean = rx!(r"(\pL)'s\b").replace_all(&t, "$1");
    rx!(r"[\pL\pN_-]+")
        .find_iter(&clean)
        .map(|m| {
            let w = m.as_str();
            if let Some(base) = w.strip_suffix("ies") {
                return format!("{base}y");
            }
            if let Some(base) = w.strip_suffix("es")
                && ["ch", "sh", "x", "ss", "zz"]
                    .iter()
                    .any(|s| base.ends_with(s))
            {
                return base.to_string();
            }
            if !w.ends_with("ss")
                && let Some(base) = w.strip_suffix('s')
            {
                return base.to_string();
            }
            w.to_string()
        })
        .filter(|t| !t.is_empty())
        .collect()
}
fn terms(raw: &str) -> Vec<String> {
    words(raw)
        .into_iter()
        .filter(|t| {
            !matches!(
                t.as_str(),
                "at" | "any"
                    | "in"
                    | "on"
                    | "for"
                    | "the"
                    | "a"
                    | "an"
                    | "my"
                    | "our"
                    | "with"
                    | "currently"
                    | "now"
                    | "right"
                    | "so"
                    | "far"
            )
        })
        .collect()
}
fn count(c: &mut Value) {
    if c["scope"].is_array() {
        return;
    }
    let action = s(c, "action").to_string();
    let raw = s(c, "scope").to_owned();
    let measure = s(c, "measure").to_owned();
    let zh = matches!(s(c, "actor"), "我" | "我们");
    let mut units = words(&measure);
    let mut scope = terms(&raw);
    if c.get("actor").is_none() {
        c["actor"] = json!("i")
    }
    c["language"] = json!(if zh { "zh" } else { "en" });
    let role = match action.as_str() {
        "need" => {
            if let Some((goal, program)) = raw.split_once(" in ") {
                c["threshold"] = json!({"goal":terms(goal),"scope":terms(program)});
            }
            "required"
        }
        "redeem" => "redeemable",
        "remaining-pages" => {
            replace(c, "action", "nativeAction", json!("read"));
            let han = rx!(r"\p{Han}").is_match(&raw);
            if han {
                c["language"] = json!("zh");
                scope = vec![raw.clone()];
            }
            c["measure"] = json!(if han { "页" } else { "pages" });
            c["title"] = json!(raw);
            units = vec!["page".into()];
            "remaining"
        }
        "age" => {
            c["measure"] = json!("years old");
            c["prospective"] = json!(false);
            units = words("years old");
            scope = terms(&raw)
                .into_iter()
                .filter(|w| w != "me" && w != "i")
                .collect();
            "age-at-event"
        }
        "education" => {
            units = vec!["year".into()];
            c["measure"] = json!("years");
            c["educationYears"] = json!(true);
            scope = words("formal education");
            c["boundaries"] = json!([
                words(s(c, "from")),
                words(&format!("completion of {raw} degree"))
            ]);
            if let Some(rows) = c["periods"].as_array().filter(|v| v.len() > 1) {
                let periods = rows
                    .iter()
                    .enumerate()
                    .map(|(i, r)| {
                        let role = if i == 0 {
                            "start"
                        } else if i + 1 == rows.len() {
                            "end"
                        } else {
                            "period"
                        };
                        json!({"role":role,"from":r["start"],"to":r["end"],"label":r["place"]})
                    })
                    .collect::<Vec<_>>();
                c["educationPeriods"] = json!(periods);
            }
            "completed-span"
        }
        "tried" => {
            let mut objects = units.join(" ");
            if !raw.is_empty() {
                objects.push_str(&format!(" in {}", words(&raw).join(" ")))
            }
            c["objects"] = json!(objects);
            scope.clear();
            "tried"
        }
        "series" => {
            if let Some((author, topic)) = raw.split_once("'s ") {
                c["series"] = json!({"author":terms(author),"topic":terms(topic.trim_end_matches(" series")),"kind":"series"});
                scope.clear();
            }
            "series"
        }
        "completed" | "finished" | "written" | "added" => {
            if action == "written" {
                c["writing"] = json!(true)
            }
            if action == "added" {
                c["collection"] = json!(true)
            }
            let activity = rx!(r"^(?:(?:i|we) )?start(?:ing|ed) ").replace(&raw, "start ");
            scope = terms(&activity);
            "progress"
        }
        "stock" => {
            if let Some(m) = rx!(r"(?:^| )(in|at|on) (.+)$").captures(&raw) {
                scope = vec![m[1].to_string()];
                scope.extend(terms(&m[2]).into_iter().map(|w| {
                    if w == "fridge" {
                        "refrigerator".to_owned()
                    } else {
                        w
                    }
                }));
                if units.get(1).is_some_and(|t| t == "of") {
                    units.remove(1);
                }
                "stock"
            } else {
                "owned"
            }
        }
        "audience" => {
            c["audience"] = json!({"scope":scope,"units":units});
            let label = format!("{raw} {measure}");
            units = words(&label);
            replace(c, "measure", "nativeMeasure", json!(label));
            scope.clear();
            "owned"
        }
        _ if c["role"] == "observed-species" => {
            scope = vec!["in".into()];
            scope.extend(terms(s(c, "place")));
            units = vec!["species".into(), "bird".into()];
            c["measure"] = json!("species of birds");
            "observed-species"
        }
        _ => return,
    };
    c["role"] = json!(role);
    c["units"] = json!(units);
    replace(c, "scope", "nativeScope", json!(scope));
}

fn role(r: &str) -> &str {
    match r {
        "fare" => "fare-comparison",
        "trip" => "trip-quote",
        "fundraiser" => "fundraising-comparison",
        _ => r,
    }
}
fn operand(p: &mut Value, subjects: &[Value]) {
    let q = &mut p["quantity"];
    if q.get("otherSubjects").is_some() {
        return;
    }
    let mut scope = q["scope"].clone();
    let label = s(q, "subject").to_owned();
    let first = q["index"] == 0;
    let kind = s(&scope, "role").to_owned();
    let mut others = vec![];
    let subject = match kind.as_str() {
        "fare" => {
            scope["entity"] = json!(label);
            if scope["estimated"] != true && !s(&scope, "route").is_empty() {
                scope["context"] = scope["route"].take()
            }
            format!("{label} fare")
        }
        "fundraiser" => {
            scope["stage"] = json!(if first { "raised" } else { "initial" });
            scope["actor"] = json!("i");
            let what = if first {
                "Actual amount raised"
            } else {
                "Initial fundraising goal"
            };
            format!("{what} for {}", s(&scope, "entity"))
        }
        "trip" => {
            scope["stage"] = json!(if first { "revised" } else { "initial" });
            if first {
                "Corrected price for the trip".into()
            } else {
                "Initial quote for the trip".into()
            }
        }
        _ => {
            others = subjects
                .iter()
                .filter(|x| x.as_str() != Some(&label))
                .cloned()
                .collect();
            if kind == "item-price" {
                scope["entity"] = json!(label);
                if scope["spender"] == true {
                    scope["spender"] = json!("i")
                }
            }
            label
        }
    };
    if matches!(kind.as_str(), "count" | "amount") {
        scope = Value::Null
    } else if scope.is_object() {
        scope["role"] = json!(role(&kind))
    }
    replace(q, "subject", "nativeSubject", json!(subject));
    replace(q, "scope", "nativeScope", scope);
    q["otherSubjects"] = json!(others);
    let detail = if q["measure"].is_string() {
        "count-operand"
    } else {
        "money-operand"
    };
    if p["detail"].is_null() {
        p["detail"] = json!(detail)
    }
}
fn quantity_total(c: &mut Value) {
    let kind = s(c, "scopeRole").to_owned();
    if kind.is_empty() {
        return;
    }
    match kind.as_str() {
        "fare" => c["fareModes"] = c["subjects"].clone(),
        "fundraiser" => {
            c["fundraisingEvent"] = c["entity"].clone();
            c["fundraisingActor"] = json!("i");
            c["fundraisingAmounts"] = c["equation"]["operands"].clone();
        }
        "item-price" if c["spender"] == true => {
            c["spending"] = json!(true);
            c["spendingSubjects"] = c["subjects"].clone()
        }
        _ => {}
    }
    replace(c, "scopeRole", "nativeScopeRole", json!(role(&kind)))
}
fn routine(q: &mut Value) {
    let m = &q["timeMeasure"];
    let scope = &m["scope"];
    let subject = if s(scope, "activity").is_ascii() {
        format!(
            "{} with my friends at {}",
            s(scope, "activity"),
            s(scope, "venue")
        )
    } else {
        format!("和朋友在{}打{}", s(scope, "venue"), s(scope, "activity"))
    };
    let frequency = match s(m, "value") {
        "weekly" => "1/1 week",
        "fortnightly" => "1/2 week",
        "twice-weekly" => "2/1 week",
        "daily" => "1/1 day",
        _ => return,
    };
    q["timeMeasurePeriod"] = json!(if m["period"] == "earlier" {
        "previous"
    } else {
        "current"
    });
    q["timeMeasureSubject"] = json!(subject);
    if let Some(hits) = q["injected"].as_array_mut() {
        for h in hits.iter_mut().filter(|h| h["verified"] == true) {
            h["timeMeasureValues"] = json!([frequency])
        }
    }
}
fn age(v: &mut Value) {
    if let Some(days) = v["days"].as_u64() {
        v["parts"] = match s(v, "unit") {
            "weeks" if days >= 7 && days % 7 != 0 => json!([[days / 7, "week"], [days % 7, "day"]]),
            "weeks" if days >= 7 => json!([[days / 7, "week"]]),
            "months" if v["months"].is_u64() => json!([[v["months"], "month"]]),
            _ => json!([[days, "day"]]),
        };
        v["projected"] = json!(true);
    }
}
fn journeys(t: &mut Value) {
    let Some(trips) = t["trips"].as_array() else {
        return;
    };
    let Some(total) = t["hours"].as_u64().and_then(|n| n.checked_mul(3600)) else {
        return;
    };
    let mut times = vec![];
    let mut places = vec![];
    for trip in trips {
        let Some(seconds) = trip[0].as_u64().and_then(|n| n.checked_mul(3600)) else {
            return;
        };
        let Some(place) = trip[1].as_str() else {
            return;
        };
        times.push(seconds);
        places.push(place.trim_start_matches("the ").replace('.', ""));
    }
    t["drivingTimes"] = json!(times);
    t["drivingPlaces"] = json!(places);
    t["drivingSeconds"] = json!(total);
}
fn proceeds(q: &mut Value) {
    let Some(total) = q["total"].as_str() else {
        return;
    };
    let subtotal=q["receipts"].as_array().into_iter().flatten().map(|v|{
        let market=s(v,"market").replace(['’','\''],"");
        json!({"market":market,"goods":v.get("goods").unwrap_or(&v["product"]),"count":v["quantity"].to_string(),"amount":format!("${}",s(v,"value"))})
    }).collect::<Vec<_>>();
    q["marketSales"] = json!({"total":format!("${total}"),"subtotal":subtotal})
}

pub(crate) fn project(r: &mut Value) {
    let subjects = r["quantityCheck"]["subjects"]
        .as_array()
        .cloned()
        .unwrap_or_default();
    if r["quantityCheck"].is_object() {
        quantity_total(&mut r["quantityCheck"])
    }
    let Some(rows) = r.get_mut("questions").and_then(Value::as_array_mut) else {
        return;
    };
    for p in rows.iter_mut().filter(|p| p.is_object()) {
        if p["declaredCount"].is_object() {
            count(&mut p["declaredCount"]);
            if p["detail"].is_null() {
                p["detail"] = json!("declared-count")
            }
        }
        if p["eventCount"]["topic"] == "births" {
            replace(
                &mut p["eventCount"],
                "topic",
                "nativeTopic",
                json!("babies"),
            );
            p["eventCount"]["births"] = json!(true)
        }
        if p["timeMeasure"]["kind"] == "routine" {
            routine(p)
        }
        if p["quantity"].is_object() {
            operand(p, &subjects)
        }
        if p["eventAge"].is_object() {
            age(&mut p["eventAge"])
        }
        if p["eventLocation"].is_object() {
            p["eventLocation"]["type"] = p["eventLocation"]["kind"].clone();
            p["eventLocation"]["language"] =
                json!(if s(p, "query").is_ascii() { "en" } else { "zh" });
            p["detail"] = json!("event-location");
        }
        // Only an inferred acquisition needs the extra object qualifier.
        // A directly dated purchase or completed task has no such restriction.
        if p["durationAtEvent"]["conditional"] == true && p["durationAtEvent"]["short"].is_string()
        {
            p["durationAtEvent"]["acquisitionObject"] = p["durationAtEvent"]["short"].clone();
        }
        if p["elapsed"].is_object() {
            journeys(&mut p["elapsed"])
        }
        match s(p, "detail") {
            "market-sales" => proceeds(p),
            "personal-total" => {
                if let Some(total) = p["total"].as_str() {
                    p["personalFundraising"] = json!({"total":format!("${total}")})
                }
                replace(p, "detail", "nativeDetail", json!("personal-fundraising"));
            }
            _ => {}
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn acquisition_qualifier_is_reserved_for_conditional_events() {
        for label in ["keyboard", "迁移", "kiln"] {
            for conditional in [true, false] {
                let duration =
                    json!({"projected":true,"days":28,"short":label,"conditional":conditional});
                let mut r = json!({"questions":[{"durationAtEvent":duration}]});
                project(&mut r);
                let actual = &r["questions"][0]["durationAtEvent"];
                assert_eq!(
                    actual["acquisitionObject"].as_str(),
                    conditional.then_some(label)
                );
                assert_eq!(actual["days"], 28);
                if !conditional {
                    assert_eq!(actual, &duration);
                }
            }
        }
    }

    #[test]
    fn count_plan_keeps_identity_amount_and_revoked_evidence() {
        for (action, scope) in [
            ("remaining-pages", "the quiet atlas"),
            ("remaining-pages", "蓝色图鉴"),
            ("stock", "stored in our east cabinet"),
            ("audience", "birdwatch"),
            ("need", "to unlock silver in the rewards program"),
            ("series", "lee reed's design series"),
            ("written", "i started writing regularly"),
            ("education", "chemistry"),
            ("age", "my aunt called"),
        ] {
            for value in [
                Value::Null,
                json!("0"),
                json!("19"),
                json!("9007199254740991"),
            ] {
                let original = json!({"actor":"i","action":action,"scope":scope,"value":value,"measure":"boxes of lamps"});
                let mut r =
                    json!({"questions":[{"declaredCount":original,"injected":[],"hits":[]}]});
                project(&mut r);
                let once = r.clone();
                project(&mut r);
                assert_eq!(r, once);
                let q = &mut r["questions"][0];
                assert!(q["declaredCount"]["scope"].is_array());
                assert!(q["declaredCount"]["units"].is_array());
                assert_eq!(q["injected"], json!([]));
                read_question(q);
                for field in ["actor", "action", "scope", "value"] {
                    assert_eq!(q["declaredCount"][field], original[field]);
                }
            }
        }
    }

    #[test]
    fn quantities_retain_distinct_operands_and_never_create_a_total() {
        for role in [
            "fare",
            "trip",
            "fundraiser",
            "count",
            "amount",
            "item-price",
        ] {
            for estimated in [true, false] {
                let labels = ["a", "b"];
                let slots:Vec<_>=labels.iter().enumerate().map(|(i,name)|json!({"quantity":{"subject":name,"index":i,
                    "scope":{"role":role,"entity":"fund","route":"commute","estimated":estimated,"spender":true}},
                    "injected":[]})).collect();
                let mut r = json!({"questions":slots,"quantityCheck":{"subjects":labels,"scopeRole":role,"result":null}});
                project(&mut r);
                let once = r.clone();
                project(&mut r);
                assert_eq!(r, once);
                read_check(&mut r["quantityCheck"]);
                assert_eq!(r["quantityCheck"]["scopeRole"], role);
                assert!(r["quantityCheck"]["result"].is_null());
                for (i, slot) in slots.iter().enumerate() {
                    let q = &mut r["questions"][i];
                    read_question(q);
                    for key in ["index", "subject", "scope"] {
                        assert_eq!(q["quantity"][key], slot["quantity"][key])
                    }
                }
            }
        }
    }
    #[test]
    fn mixed_unit_parts_sum_to_the_recorded_days() {
        for days in 0..=400 {
            let mut v = json!({"days":days,"unit":"weeks"});
            age(&mut v);
            let parts = v["parts"].as_array().unwrap();
            let exact: i64 = parts
                .iter()
                .map(|part| part[0].as_i64().unwrap() * if part[1] == "week" { 7 } else { 1 })
                .sum();
            assert_eq!(exact, days);
        }
    }
}

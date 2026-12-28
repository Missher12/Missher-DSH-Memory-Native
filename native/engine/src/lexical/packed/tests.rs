use super::*;
use std::collections::BTreeMap;

fn check(index: &Index) {
    assert_eq!(index.slots.len(), index.docs.len());
    assert_eq!(index.slots.len(), index.fields.len());
    let mut total = 0;
    for (s, slot) in index.slots.iter().enumerate() {
        let row = &index.docs[&slot.id];
        assert_eq!(row.slot as usize, s);
        let mut length = 0;
        for (r, link) in slot.links.iter().enumerate() {
            let item = &index.postings.get(link.term)[link.offset as usize];
            assert_eq!((item.slot as usize, item.reverse as usize), (s, r));
            assert!(item.frequency > 0);
            length += item.frequency;
        }
        assert_eq!(length, index.fields[s].length);
        total += length as usize;
    }
    assert_eq!(total, index.length);
    for (name, &term) in &index.postings.ids {
        let ps = index.postings.get(term);
        assert!(!ps.is_empty());
        let mut seen = HashSet::new();
        for (offset, post) in ps.iter().enumerate() {
            assert!(seen.insert(post.slot));
            let link = &index.slots[post.slot as usize].links[post.reverse as usize];
            assert_eq!((link.term, link.offset as usize), (term, offset));
        }
        assert_eq!(index.idf_of(name), Some(idf(index.docs.len(), ps.len())));
    }
}

#[test]
fn swapping_records_and_reusing_words_matches_an_independent_rebuild() -> Result<()> {
    let mut state = 42u32;
    let mut next = || {
        state = state.wrapping_mul(1664525).wrapping_add(1013904223);
        state >> 9
    };
    let mut table = BTreeMap::new();
    let mut idx = Index::default();
    for step in 0..512 {
        let id = format!("row{}", next() % 37);
        let key = if next() % 2 == 0 { "A" } else { "B" };
        let t = format!("word{}", next() % 11);
        let topic = format!("channel{}", next() % 5);
        let record = json!({
            "id":id,"content":format!("shared {t} {t} 发布 项目{step}"),
            "topic":topic,"tags":["shared", t],
            "scope":if next()%3 == 0 {"global"}else{"project"},"projectKey":key,
            "kind":if next()%2==0 {"fact"}else{"decision"},
            "status":if next()%4==0 {"candidate"}else{"active"},
            "updatedAt":next()%6,"validFrom":next()%3,"validTo":3+next()%5
        });
        match next() % 6 {
            0 => {
                idx.remove(&id);
                table.remove(&id);
            }
            1 => {
                idx.upsert(&json!({"id":id,"status":"deleted"}))?;
                table.remove(&id);
            }
            _ => {
                idx.upsert(&record)?;
                table.insert(id.clone(), record);
            }
        }
        check(&idx);
        let mut clean = Index::default();
        for record in table.values().rev() {
            clean.upsert(record)?;
        }
        let mut opt = json!({"now":next()%9,"limit":1+next()%8,"offset":next()%5,
                           "projectKey":key,"excludeIds":[id]});
        match step % 7 {
            0 => opt["statuses"] = json!(["candidate", "active"]),
            1 => opt["kinds"] = json!(["decision"]),
            2 => opt["scopes"] = json!(["global"]),
            3 => opt["requiredSubject"] = json!(t),
            4 => opt["topic"] = json!(topic),
            5 => opt["includeExpired"] = json!(true),
            _ => {}
        }
        let q = if step % 3 == 0 {
            t.as_str()
        } else {
            "shared 发布"
        };
        let actual = idx.page(q, &opt);
        assert_eq!(actual, clean.page(q, &opt), "operation {step}");
        for hit in actual["hits"].as_array().unwrap() {
            let rec = &hit["record"];
            assert_ne!(rec["id"], id);
            assert!(rec["scope"] == "global" || rec["projectKey"] == key);
            let when = opt["now"].as_i64().unwrap();
            assert!(rec["validFrom"].as_i64().unwrap() <= when);
            assert!(opt["includeExpired"] == true || rec["validTo"].as_i64().unwrap() > when);
        }
    }
    for key in table.keys() {
        idx.remove(key)
    }
    check(&idx);
    assert!(idx.labels.ids.is_empty() && idx.postings.ids.is_empty());
    assert!(
        idx.labels
            .entries
            .iter()
            .all(|(name, n)| name.is_empty() && *n == 0)
    );
    assert!(
        idx.postings
            .entries
            .iter()
            .all(|(name, p)| name.is_empty() && p.is_empty())
    );
    Ok(())
}

#[test]
fn failed_replacement_and_bad_batch_do_not_discard_current_records() -> Result<()> {
    let mut all = Workspaces::default();
    let original = json!({"id":"x","content":"tulip","kind":"fact","scope":"project","projectKey":"p","status":"active"});
    let bad = json!({"id":"x","projectKey":{},"status":"active"});
    let op = |method: &str| json!({"method":method,"workspace":7});
    let mut start = op("rebuild");
    start["records"] = json!([original]);
    assert_eq!(all.consume(&mut start)?, 1);
    let mut input = op("upsert");
    input["record"] = bad.clone();
    assert!(all.handle(&input).is_err());
    input = op("rebuild");
    input["records"] = json!([{"id":"y"},bad]);
    assert!(all.consume(&mut input).is_err());
    assert_eq!(all.handle(&op("snapshot"))?, json!({"records":[original]}));
    Ok(())
}

#[test]
fn common_terms_do_not_cache_visibility_or_revive_removed_data() -> Result<()> {
    let mut index = Index::default();
    for i in 0..640 {
        let key = if i % 2 == 0 { "a" } else { "b" };
        index.add(json!({"id":format!("r{i}"),"content":format!("alpha beta key{i} alpha"),"topic":"one",
            "kind":"fact","scope":"project","projectKey":key,"status":"active","validFrom":2,"validTo":30,
            "updatedAt": i%3}))?;
    }
    let mut opts = json!({"projectKey":"a","now":2,"limit":5});
    for order in ["key22 alpha beta", "alpha beta key22", "alpha key22 beta"] {
        let hit = index.page(order, &opts);
        assert_eq!(hit["total"], 320);
        assert_eq!(hit["hits"][0]["record"]["id"], "r22");
        let top = &hit["hits"][0];
        assert_eq!(
            top["score"].as_f64().unwrap(),
            top["termScores"]
                .as_array()
                .unwrap()
                .iter()
                .map(|v| v["value"].as_f64().unwrap())
                .sum::<f64>()
        );
        assert_eq!(index.common.borrow().scores.len(), 640);
        let mut denied = opts.clone();
        denied["excludeIds"] = json!(["r22"]);
        let masked = index.page(order, &denied);
        assert_eq!(masked["total"], 319);
        assert!(!masked.to_string().contains("key22"));
        denied["projectKey"] = json!("b");
        assert_eq!(index.page(order, &denied)["total"], 320);
        for instant in [1, 30, 31] {
            denied["now"] = json!(instant);
            assert_eq!(index.page(order, &denied)["total"], 0);
        }
    }
    opts["now"] = json!(8);
    // Move the last slot into the center, then append a new document.
    index.remove("r22");
    assert!(index.common.borrow().scores.is_empty());
    index.add(
        json!({"id":"new","content":"alpha beta keynew","scope":"project","kind":"decision",
        "projectKey":"b","status":"active"}),
    )?;
    check(&index);
    assert_eq!(index.page("key22 alpha beta", &opts)["total"], 319);
    assert_eq!(index.page("keynew alpha beta", &opts)["total"], 319);
    opts["projectKey"] = json!("b");
    assert_eq!(
        index.page("keynew alpha beta", &opts)["hits"][0]["record"]["id"],
        "new"
    );
    assert_eq!(
        index.page("alpha beta key639", &opts)["hits"][0]["record"]["id"],
        "r639"
    );
    let full = index.page(
        "alpha beta",
        &json!({"now":10,"projectKey":"b","limit":1000}),
    );
    for (start, limit) in [(0, 1), (10, 30), (32, 40), (315, 20), (500, 10), (0, 0)] {
        opts["offset"] = json!(start);
        opts["limit"] = json!(limit);
        let page = index.page("alpha beta", &opts);
        let expected = full["hits"]
            .as_array()
            .unwrap()
            .iter()
            .skip(start)
            .take(limit)
            .collect::<Vec<_>>();
        assert_eq!(page["hits"], json!(expected));
        for k in ["kindCounts", "topicCounts", "total"] {
            assert_eq!(page[k], full[k])
        }
    }
    Ok(())
}

#[test]
fn legacy_pages_handle_missing_limits_scopes_unknown_kinds_and_utf16_ties() -> Result<()> {
    let mut index = Index::default();
    let add = |idx: &mut Index, id: &str, scope: &str, kind: &str, updated: Value| {
        idx.add(
            json!({"id":id,"status":"active","scope":scope,"projectKey":"a",
            "kind":kind,"updatedAt":updated,"content":"older results"}),
        )
    };
    for n in 0..60 {
        add(
            &mut index,
            &format!("row{n}"),
            "project",
            "fact",
            json!(n + 1),
        )?;
    }
    add(&mut index, "z", "unknown", "fact", json!(500))?;
    add(&mut index, "x", "global", "adhoc", json!(400))?;
    for limit in [Value::Null, json!(0), json!(-1), json!(2.5)] {
        let page = index.search("results", &json!({"projectKey":"a","limit":limit}));
        assert_eq!(page["hits"].as_array().unwrap().len(), 40);
        assert_eq!(page["total"], 61);
        assert_eq!(page["kindCounts"], json!({"fact":60}));
        assert_eq!(page["topicCounts"], json!({"__none__":61}));
    }
    let mut ties = Index::default();
    for (key, updated) in [
        ("Ｑ", json!(1)),
        ("𠊎", json!(1)),
        ("a", Value::Null),
        ("b", json!(0)),
        ("c", json!(-1)),
    ] {
        add(&mut ties, key, "global", "fact", updated)?;
    }
    let x = ties.page("results", &json!({}));
    let ids = x["hits"]
        .as_array()
        .unwrap()
        .iter()
        .map(|v| s(&v["record"], "id"))
        .collect::<Vec<_>>();
    assert_eq!(ids, ["𠊎", "Ｑ", "a", "b", "c"]);
    Ok(())
}

#[test]
fn repeated_rankings_keep_the_same_members_as_unshared_rebuilds() -> Result<()> {
    let mut index = Index::default();
    let mut seed = 127u32;
    let mut random = || {
        seed = seed.wrapping_mul(1664525).wrapping_add(1013904223);
        seed >> 8
    };
    let doc = |i: u32, rev: u32| {
        json!({"id":format!("id{i}"),"scope":"project","projectKey":if i%2==0 {"a"}else{"b"},
      "status":if i%11==0 {"candidate"}else{"active"},"revision":rev,
      "kind":if i%7==0 {"decision"}else{"fact"},"topic":format!("topic{}",i%8),
      "validFrom":i%4,"validTo":(i%8)+6,"updatedAt":i+rev,"content":format!("fixture public key{} row{rev}",i%26)})
    };
    for n in 0..640 {
        index.add(doc(n, 1))?;
    }
    // An empty exclusion list forces a full scan at the same instant.
    for trial in 0..200 {
        let id = random() % 640;
        if trial % 29 == 0 {
            index.add(doc(id, trial + 2))?;
        }
        if trial % 37 == 0 {
            index.remove(&format!("id{id}"));
        }
        let now = (random() % 18) as i64 - 2;
        let q = format!("fixture public key{}", random() % 26);
        let mut opt = json!({"now":now,"projectKey":"a","offset":3,"limit":13});
        for j in 0..8 {
            if j == 2 {
                opt["projectKey"] = json!("b")
            }
            if j == 3 {
                opt["now"] = json!(now + 1)
            }
            if j == 4 {
                opt["now"] = json!(now - 2)
            }
            if j == 5 {
                opt["offset"] = json!(0);
                opt["limit"] = json!(16);
            }
            if j == 6 {
                opt["includeExpired"] = json!(true)
            }
            if j == 7 {
                opt["statuses"] = json!(["candidate"])
            }
            let mut uncached = opt.clone();
            uncached["excludeIds"] = json!([]);
            let expected = index.page(&q, &uncached);
            assert_eq!(index.page(&q, &opt), expected, "trial {trial} case {j}");
        }
    }
    check(&index);
    Ok(())
}

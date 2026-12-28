//! The caller may update a workspace between any two queries. Document slots
//! and posting offsets are private, never persisted or sent over the wire.
use super::*;

// Every live string is stored once in the dictionary and once as a reverse
// lookup. Empty entries are recycled. No deleted term is kept as a cache key.
#[derive(Default)]
pub(super) struct Dictionary<T> {
    ids: HashMap<String, u32>,
    entries: Vec<(String, T)>,
    free: Vec<u32>,
}

impl<T: Default> Dictionary<T> {
    fn intern(&mut self, name: &str) -> u32 {
        if let Some(&id) = self.ids.get(name) {
            return id;
        }
        let entry = (name.to_owned(), T::default());
        let id = if let Some(id) = self.free.pop() {
            self.entries[id as usize] = entry;
            id
        } else {
            let id = self.entries.len() as u32;
            self.entries.push(entry);
            id
        };
        self.ids.insert(name.to_owned(), id);
        id
    }
    fn release(&mut self, id: u32) {
        let (name, _) = std::mem::take(&mut self.entries[id as usize]);
        self.ids.remove(&name);
        self.free.push(id);
    }
    fn find(&self, key: &str) -> Option<u32> {
        self.ids.get(key).copied()
    }
    fn get(&self, id: u32) -> &T {
        &self.entries[id as usize].1
    }
    fn get_mut(&mut self, id: u32) -> &mut T {
        &mut self.entries[id as usize].1
    }
    #[cfg(test)]
    pub(super) fn len(&self) -> usize {
        self.ids.len()
    }
}

const MISSING: u32 = u32::MAX;
const UNKNOWN: u32 = u32::MAX - 1;
type Labels = Dictionary<u32>;

impl Labels {
    fn acquire(&mut self, text: &str) -> u32 {
        let id = self.intern(text);
        *self.get_mut(id) += 1;
        id
    }
    fn drop_label(&mut self, id: u32) {
        if id == MISSING {
            return;
        }
        let count = self.get_mut(id);
        *count -= 1;
        if *count == 0 {
            self.release(id)
        }
    }
    fn key(&self, text: &str) -> u32 {
        self.find(text).unwrap_or(UNKNOWN)
    }
    fn selection(&self, v: &Value) -> Option<Vec<u32>> {
        v.as_array()
            .map(|list| list.iter().filter_map(|x| self.find(x.as_str()?)).collect())
    }
    fn counts(&self, values: &[usize]) -> Value {
        Value::Object(
            values
                .iter()
                .copied()
                .enumerate()
                .filter(|(_, n)| *n > 0)
                .map(|(k, n)| (self.entries[k].0.clone(), Value::from(n)))
                .collect(),
        )
    }
}

pub(super) struct Row {
    pub(super) record: Value,
    slot: u32,
}

pub(super) struct Posting {
    slot: u32,
    frequency: u32,
    reverse: u32,
}
struct Link {
    term: u32,
    offset: u32,
}
struct Slot {
    id: String,
    links: Vec<Link>,
}

// Local search metadata only. This caller-owned workspace never grants
// access to history or replaces the durable source permission checks.
struct Fields {
    from: Option<i64>,
    until: Option<i64>,
    updated: i64,
    scope: u32,
    project: u32,
    status: u32,
    kind: u32,
    topic: u32,
    length: u32,
}

// A bounded set of numeric rankings for an unchanged caller-owned index.
// Only default filters participate. Query text, records, source references,
// callbacks and any decisions about delivered memories stay outside.
// The same mutation that invalidates term IDs drops all the rankings.
struct Ranking {
    project: u32,
    end: usize,
    terms: Vec<u32>,
    ranks: Vec<(usize, f64)>,
    counts: Vec<usize>,
    topics: Vec<usize>,
    total: usize,
}

#[derive(Default)]
struct Rankings {
    pages: std::collections::VecDeque<Ranking>,
    since: i64,
    until: Option<i64>,
}
impl Rankings {
    fn at(&mut self, t: i64, fields: &[Fields]) {
        if self.pages.is_empty() || t < self.since || self.until.is_some_and(|end| t >= end) {
            self.pages.clear();
            self.since = t;
            // The entire index must stay in the same visibility interval.
            // Include rows that have not yet become visible and clock reversals.
            self.until = fields
                .iter()
                .flat_map(|f| [f.from, f.until])
                .flatten()
                .filter(|v| *v > t)
                .min();
        }
    }
    fn push(&mut self, ranking: Ranking) {
        if self.pages.len() == 16 {
            self.pages.pop_front();
        }
        self.pages.push_back(ranking);
    }
}

// Also reuse at most one numeric vector per workspace for partially
// overlapping queries. This is independent of the ranking filters.
#[derive(Default)]
struct CommonScores {
    rankings: Rankings,
    terms: Vec<u32>,
    scores: Vec<f64>,
}
#[derive(Default)]
pub(super) struct Index {
    common: std::cell::RefCell<CommonScores>,
    scratch: std::cell::RefCell<Vec<f64>>,
    pub(super) docs: HashMap<String, Row>,
    slots: Vec<Slot>,
    fields: Vec<Fields>,
    pub(super) postings: Dictionary<Vec<Posting>>,
    labels: Labels,
    pub(super) length: usize,
}

impl Index {
    pub(super) fn remove(&mut self, id: &str) {
        let Some(row) = self.docs.remove(id) else {
            return;
        };
        *self.common.get_mut() = CommonScores::default();
        let pos = row.slot as usize;
        let meta = self.fields.swap_remove(pos);
        self.length -= meta.length as usize;
        for key in [meta.scope, meta.project, meta.status, meta.kind, meta.topic] {
            self.labels.drop_label(key);
        }
        // Delete one posting per distinct term. A moved posting has one reverse
        // link. Fix it before moving the last document into this document's slot.
        for link in std::mem::take(&mut self.slots[pos].links) {
            let list = self.postings.get_mut(link.term);
            let offset = link.offset as usize;
            list.swap_remove(offset);
            if let Some(moved) = list.get(offset) {
                self.slots[moved.slot as usize].links[moved.reverse as usize].offset = link.offset;
            }
            if list.is_empty() {
                self.postings.release(link.term);
            }
        }
        self.slots.swap_remove(pos);
        if let Some(moved) = self.slots.get(pos) {
            self.docs.get_mut(&moved.id).expect("indexed document").slot = row.slot;
            for link in &moved.links {
                self.postings.get_mut(link.term)[link.offset as usize].slot = row.slot;
            }
        }
    }
    pub(super) fn upsert(&mut self, row: &Value) -> Result<()> {
        self.add(row.clone())
    }
    pub(super) fn add(&mut self, row: Value) -> Result<()> {
        let id = s(&row, "id");
        ensure!(!id.is_empty(), "record id");
        if row["status"] == "deleted" {
            self.remove(id);
            return Ok(());
        }
        // One 64 MiB IPC frame cannot overflow any of the per-row counters.
        // Check cumulative slot and dictionary sizes before narrowing.
        let text_bytes = s(&row, "content").len()
            + s(&row, "topic").len()
            + row["tags"]
                .as_array()
                .into_iter()
                .flatten()
                .filter_map(Value::as_str)
                .map(str::len)
                .sum::<usize>();
        ensure!(
            self.docs.len() < UNKNOWN as usize
                && self.labels.ids.len() + 5 < UNKNOWN as usize
                && self.postings.ids.len() + text_bytes * 20 < UNKNOWN as usize,
            "workspace too large"
        );
        ensure!(
            row["projectKey"].is_null() || row["projectKey"].is_string(),
            "invalid project key"
        );
        self.remove(id);
        *self.common.get_mut() = CommonScores::default();
        let slot = self.slots.len() as u32;
        let mut links = Vec::new();
        let mut length = 0u32;
        let all = std::iter::once(s(&row, "content"))
            .chain(std::iter::once(s(&row, "topic")))
            .chain(
                row["tags"]
                    .as_array()
                    .into_iter()
                    .flatten()
                    .filter_map(Value::as_str),
            );
        for token in all.flat_map(|part| search::tokenize(part, false)) {
            let term = self.postings.intern(&token);
            let list = self.postings.get_mut(term);
            if let Some(last) = list.last_mut().filter(|last| last.slot == slot) {
                last.frequency += 1;
            } else {
                list.push(Posting {
                    slot,
                    frequency: 1,
                    reverse: links.len() as u32,
                });
                links.push(Link {
                    term,
                    offset: (list.len() - 1) as u32,
                });
            }
            length += 1;
        }
        let topic = row["topic"]
            .as_str()
            .filter(|n| !n.trim().is_empty())
            .unwrap_or("__none__");
        self.fields.push(Fields {
            from: row["validFrom"].as_i64(),
            until: row["validTo"].as_i64(),
            updated: row["updatedAt"].as_i64().unwrap_or(0),
            length,
            scope: self.labels.acquire(s(&row, "scope")),
            project: row["projectKey"]
                .as_str()
                .map_or(MISSING, |key| self.labels.acquire(key)),
            status: self.labels.acquire(s(&row, "status")),
            kind: self.labels.acquire(s(&row, "kind")),
            topic: self.labels.acquire(topic),
        });
        self.length += length as usize;
        self.slots.push(Slot {
            id: id.to_owned(),
            links,
        });
        self.docs.insert(id.to_owned(), Row { record: row, slot });
        Ok(())
    }
    pub(super) fn idf_of(&self, t: &str) -> Option<f64> {
        let term = self.postings.find(t)?;
        Some(idf(self.docs.len(), self.postings.get(term).len()))
    }

    // The historical search API treats every non-positive or missing limit
    // as a page of forty. Internal callers may still explicitly request only
    // counts by using a zero-width page.
    pub(super) fn search(&self, query: &str, i: &Value) -> Value {
        let limit = i["limit"].as_u64().filter(|n| *n > 0).unwrap_or(40);
        self.ranked(query, i, limit as usize)
    }

    pub(super) fn page(&self, query: &str, i: &Value) -> Value {
        self.ranked(query, i, i["limit"].as_u64().unwrap_or(40) as usize)
    }

    fn ranked(&self, query: &str, i: &Value, limit: usize) -> Value {
        let n = self.slots.len();
        let terms = search::tokenize(query, true)
            .into_iter()
            .filter_map(|text| {
                let term = self.postings.find(&text)?;
                let list = self.postings.get(term);
                Some((text, term, idf(n, list.len()), list))
            })
            .collect::<Vec<_>>();
        if terms.is_empty() {
            return json!({"hits":[],"total":0,"kindCounts":{},"topicCounts":{}});
        }
        let labels = &self.labels;
        let required = s(i, "requiredSubject");
        let rejected: HashSet<_> = i["excludeIds"]
            .as_array()
            .into_iter()
            .flatten()
            .filter_map(Value::as_str)
            .collect();
        let at = i["now"].as_i64().unwrap_or_else(now);
        let expired = i["includeExpired"] == true;
        let active = labels.key("active");
        let statuses = labels.selection(&i["statuses"]);
        let scopes = labels.selection(&i["scopes"]);
        let project = labels.key("project");
        let global = labels.key("global");
        let key = match &i["projectKey"] {
            Value::Null => MISSING,
            Value::String(text) => labels.key(text),
            _ => UNKNOWN,
        };
        let kind = (!i["kind"].is_null()).then(|| labels.key(s(i, "kind")));
        let kinds = labels.selection(&i["kinds"]);
        let topic = (!s(i, "topic").is_empty()).then(|| labels.key(s(i, "topic")));

        let avg = self.length.max(1) as f64 / n as f64;
        let contribution = |entry: &Posting, weight: f64| {
            let freq = entry.frequency as f64;
            let len = self.fields[entry.slot as usize].length as f64;
            weight * ((freq * 2.2) / (freq + 1.2 * (0.25 + 0.75 * len / avg)))
        };
        // Postings are compact. A broad query scans each matching slot's
        // permissions once. A selective one visits only its touched slots.
        let volume: usize = terms.iter().map(|x| x.3.len()).sum();
        let sparse = volume < n / 4;
        // Recomputing exceptional rows should touch at most one in 32
        // entries. Treat every longer list as part of the reusable sum.
        let uncommon = |size: usize| size <= n / 32;
        let rare: usize = terms
            .iter()
            .filter(|x| uncommon(x.3.len()))
            .map(|x| x.3.len())
            .sum();
        let start = i["offset"].as_u64().unwrap_or(0) as usize;
        let stop = start.saturating_add(limit);
        let render = |ranks: &[(usize, f64)], total: usize, counts: &[usize], topics: &[usize]| {
            let mut hits = Vec::new();
            for &(slot, score) in ranks.iter().skip(start) {
                let row = &self.slots[slot];
                let mut matched = Vec::new();
                let mut detail = Vec::new();
                for (text, term, w, list) in &terms {
                    if let Some(link) = row.links.iter().find(|l| l.term == *term) {
                        matched.push(text);
                        detail.push(json!({"term":text,"idf":w,"value":contribution(&list[link.offset as usize],*w)}))
                    }
                }
                let mut hit = json!({"score":score,"matched":matched});
                hit["record"] = self.docs[&row.id].record.clone();
                hit["termScores"] = Value::Array(detail);
                hits.push(hit);
            }
            let mut page = json!({"total":total});
            page["hits"] = Value::Array(hits);
            page["kindCounts"] = Value::Object(
                ["fact", "decision", "episode", "preference"]
                    .into_iter()
                    .filter_map(|name| {
                        let value = counts[labels.find(name)? as usize];
                        (value > 0).then(|| (name.to_owned(), Value::from(value)))
                    })
                    .collect(),
            );
            page["topicCounts"] = labels.counts(topics);
            page
        };
        let reuse = n >= 512
            && !sparse
            && stop <= 128
            && terms.len() <= 64
            && labels.entries.len() <= 256
            && i.as_object().is_some_and(|o| {
                o.keys()
                    .all(|k| matches!(k.as_str(), "now" | "projectKey" | "offset" | "limit"))
            });
        if reuse {
            let mut prior = self.common.borrow_mut();
            prior.rankings.at(at, &self.fields);
            if let Some(hit) = prior.rankings.pages.iter().rev().find(|item| {
                item.project == key
                    && item.end == stop
                    && item.terms.iter().copied().eq(terms.iter().map(|x| x.1))
            }) {
                return render(&hit.ranks, hit.total, &hit.counts, &hit.topics);
            }
        }
        let mut touched = Vec::new();
        // Reuse allocation only. Every slot is assigned before it is read.
        let mut scores = self.scratch.borrow_mut();
        if n >= 512 && volume >= n && rare <= n / 32 && terms.len() <= 64 {
            let common = terms.iter().filter(|x| !uncommon(x.3.len()));
            let mut previous = self.common.borrow_mut();
            if !previous
                .terms
                .iter()
                .copied()
                .eq(common.clone().map(|x| x.1))
            {
                previous.terms.clear();
                previous.scores.clear();
                previous.scores.resize(n, 0.);
                for (_, term, w, list) in common {
                    previous.terms.push(*term);
                    for post in *list {
                        previous.scores[post.slot as usize] += contribution(post, *w)
                    }
                }
            }
            scores.clone_from(&previous.scores);
            // Only a rare term before the last common term can change the
            // addition order. Recompute those documents in query order so a
            // rounded score never changes rank when the vector is reused.
            let split = terms.iter().rposition(|x| !uncommon(x.3.len())).unwrap() + 1;
            let (leading, tail) = terms.split_at(split);
            for (_, _, _, list) in leading.iter().filter(|x| uncommon(x.3.len())) {
                touched.extend(list.iter().map(|p| p.slot));
            }
            touched.sort_unstable();
            touched.dedup();
            for &slot in &touched {
                let pos = slot as usize;
                let mut score = 0.;
                for (_, term, w, list) in leading {
                    if let Some(p) = list.get(pos).filter(|p| p.slot == slot) {
                        score += contribution(p, *w)
                    } else if let Some(link) =
                        self.slots[pos].links.iter().find(|l| l.term == *term)
                    {
                        score += contribution(&list[link.offset as usize], *w)
                    }
                }
                scores[pos] = score
            }
            for (_, _, w, list) in tail {
                for post in *list {
                    scores[post.slot as usize] += contribution(post, *w)
                }
            }
        } else {
            scores.clear();
            scores.resize(n, 0.);
            for (_, _, w, list) in &terms {
                for post in *list {
                    let score = &mut scores[post.slot as usize];
                    if sparse && *score == 0. {
                        touched.push(post.slot)
                    }
                    *score += contribution(post, *w);
                }
            }
        }
        let mut counts = vec![0; labels.entries.len()];
        let mut topics = vec![0; labels.entries.len()];

        let cmp = |a: &(usize, f64), b: &(usize, f64)| {
            b.1.total_cmp(&a.1)
                .then_with(|| self.fields[b.0].updated.cmp(&self.fields[a.0].updated))
                .then_with(|| {
                    let x = &self.slots[a.0].id;
                    let y = &self.slots[b.0].id;
                    if x.is_ascii() && y.is_ascii() {
                        x.cmp(y)
                    } else {
                        x.encode_utf16().cmp(y.encode_utf16())
                    }
                })
        };

        let mut total = 0usize;
        let mut ranks = Vec::with_capacity(stop.saturating_mul(2).min(n));
        let mut cutoff: Option<(usize, f64)> = None;
        let extra =
            kind.is_some() || scopes.is_some() || !rejected.is_empty() || !required.is_empty();
        let mut collect = |slot: usize, score: f64| {
            let r = &self.fields[slot];
            if (r.scope == project && r.project != key)
                || (scopes.is_none() && r.scope != project && r.scope != global)
                || !statuses
                    .as_ref()
                    .map_or(r.status == active, |list| list.contains(&r.status))
                || r.from.is_some_and(|t| t > at)
                || !expired && r.until.is_some_and(|t| t <= at)
                || extra
                    && (kind.is_some_and(|k| k != r.kind)
                        || scopes.as_ref().is_some_and(|list| !list.contains(&r.scope))
                        || !rejected.is_empty() && rejected.contains(self.slots[slot].id.as_str())
                        || !required.is_empty()
                            && !s(&self.docs[&self.slots[slot].id].record, "content")
                                .contains(required))
            {
                return;
            }
            counts[r.kind as usize] += 1;
            if kinds.as_ref().is_some_and(|list| !list.contains(&r.kind)) {
                return;
            }
            topics[r.topic as usize] += 1;
            if topic.is_none_or(|t| t == r.topic) {
                total += 1;
                let candidate = (slot, score);
                if stop == 0
                    || cutoff.as_ref().is_some_and(|last| {
                        score < last.1 || (score == last.1 && !cmp(&candidate, last).is_lt())
                    })
                {
                    return;
                }
                ranks.push(candidate);
                // Bound sorting work and space by the requested page. Count
                // all matches and facets, including those behind the cutoff.
                if ranks.len() == stop.saturating_mul(2) {
                    ranks.select_nth_unstable_by(stop - 1, cmp);
                    ranks.truncate(stop);
                    cutoff = ranks.last().copied();
                }
            }
        };
        if sparse {
            for slot in touched {
                collect(slot as usize, scores[slot as usize])
            }
        } else {
            for (slot, &score) in scores.iter().enumerate() {
                if score > 0. {
                    collect(slot, score)
                }
            }
        }
        scores.clear();
        if stop < ranks.len() {
            ranks.select_nth_unstable_by(stop, cmp);
            ranks.truncate(stop);
        }
        ranks.sort_unstable_by(cmp);
        let result = render(&ranks, total, &counts, &topics);
        if reuse {
            self.common.borrow_mut().rankings.push(Ranking {
                terms: terms.iter().map(|x| x.1).collect(),
                project: key,
                end: stop,
                total,
                ranks,
                counts,
                topics,
            });
        }
        result
    }
}

#[cfg(test)]
mod tests;

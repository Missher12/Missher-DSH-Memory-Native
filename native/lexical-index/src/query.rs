//! Reusable numeric scratch space. No document text, permissions or query strings.
use std::cell::RefCell;

#[derive(Default)]
struct Scratch {
    values: Vec<f64>,
    order: Vec<u32>,
    lengths: Vec<u32>,
    factors: Vec<f64>,
    average: f64,
    slots: Vec<u32>,
    frequencies: Vec<u32>,
    used: usize,
    times: Vec<f64>,
    offsets: [u32; 6],
}

thread_local! {
    static WORK: RefCell<Scratch> = RefCell::default();
}

// All allocation happens before the caller takes views of linear memory.
// Each term contributes at most once per slot, including removed slots.
#[unsafe(no_mangle)]
pub extern "C" fn numeric_prepare(n: usize, search: bool, rank: bool) -> *const u32 {
    WORK.with_borrow_mut(|s| {
        s.values.resize(n, 0.);
        s.order.resize(n, 0);
        if search {
            s.lengths.resize(n, 0);
            s.factors.resize(512 * 4, 0.);
            s.slots.resize(n, 0);
            s.frequencies.resize(n, 0);
            s.values.fill(0.);
        }
        if rank {
            s.times.resize(n, 0.);
        }
        s.used = 0;
        s.offsets = [
            s.values.as_ptr() as u32,
            s.order.as_ptr() as u32,
            s.lengths.as_ptr() as u32,
            s.slots.as_ptr() as u32,
            s.frequencies.as_ptr() as u32,
            s.times.as_ptr() as u32,
        ];
        s.offsets.as_ptr()
    })
}

#[inline]
fn weight(length: f64, frequency: f64, average: f64) -> f64 {
    let denominator = frequency + 1.2 * (1.0 - 0.75 + (0.75 * length) / average);
    (frequency * 2.2) / denominator
}

// Match the JS reference's evaluation order exactly, including its IDF values.
#[unsafe(no_mangle)]
pub extern "C" fn score_postings(count: usize, idf: f64, average: f64) -> usize {
    WORK.with_borrow_mut(|s| {
        // A dense query visits short documents repeatedly. The BM25 factor
        // is independent of term, scope and visibility. Keep only 16 KiB of
        // numeric weights for the most common lengths and frequencies.
        if s.average != average {
            for (i, factor) in s.factors.iter_mut().enumerate() {
                *factor = weight((i % 512) as f64, (1 + i / 512) as f64, average);
            }
            s.average = average;
        }
        for i in 0..count {
            let slot = s.slots[i] as usize;
            let frequency = s.frequencies[i];
            let length = s.lengths[slot];
            let factor = if length < 512 && (1..=4).contains(&frequency) {
                s.factors[((frequency - 1) * 512 + length) as usize]
            } else {
                weight(length as f64, frequency as f64, average)
            };
            if s.values[slot] == 0. {
                s.order[s.used] = slot as u32;
                s.used += 1;
            }
            s.values[slot] += idf * factor;
        }
        s.used
    })
}

// Use the input position as the tie breaker to preserve Map insertion order.
#[unsafe(no_mangle)]
pub extern "C" fn newest_first(take: usize) {
    WORK.with_borrow_mut(|s| {
        for (i, slot) in s.order.iter_mut().enumerate() {
            *slot = i as u32;
        }
        let times = &s.values;
        let compare = |&a: &u32, &b: &u32| {
            times[b as usize]
                .partial_cmp(&times[a as usize])
                .unwrap()
                .then(a.cmp(&b))
        };
        if take < s.order.len() {
            s.order.select_nth_unstable_by(take, compare);
        }
        s.order[..take].sort_unstable_by(compare);
    });
}

// The JS authority supplies dates for eligible rows and NaN for all others.
// Keep the entire boundary tie: JS still resolves the final ID ordering.
#[unsafe(no_mangle)]
pub extern "C" fn leading_slots(limit: usize) -> usize {
    WORK.with_borrow_mut(|s| {
        // Find the worst item in the top k with a bounded min-heap. We
        // only need a cutoff, so leave encounter order intact for JS.
        let times = &s.times;
        let values = &s.values;
        let better = |a: u32, b: u32| {
            let (i, j) = (a as usize, b as usize);
            values[i] > values[j] || values[i] == values[j] && times[i] > times[j]
        };
        let heap = &mut s.slots[..limit.min(s.used)];
        let mut filled = 0;
        for &slot in &s.order[..s.used] {
            if !times[slot as usize].is_finite() || heap.is_empty() {
                continue;
            }
            if filled < heap.len() {
                let mut i = filled;
                filled += 1;
                while i > 0 {
                    let p = (i - 1) / 2;
                    if !better(heap[p], slot) {
                        break;
                    }
                    heap[i] = heap[p];
                    i = p;
                }
                heap[i] = slot;
            } else if better(slot, heap[0]) {
                let mut i = 0;
                while i * 2 + 1 < filled {
                    let mut j = i * 2 + 1;
                    if j + 1 < filled && better(heap[j], heap[j + 1]) {
                        j += 1;
                    }
                    if !better(slot, heap[j]) {
                        break;
                    }
                    heap[i] = heap[j];
                    i = j;
                }
                heap[i] = slot;
            }
        }
        let mut n = 0;
        for i in 0..s.used {
            let slot = s.order[i];
            if times[slot as usize].is_finite() && (filled == 0 || !better(heap[0], slot)) {
                s.order[n] = slot;
                n += 1;
            }
        }
        n
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn stable_date_prefix_matches_a_complete_sort() {
        for size in [1, 31, 513, 2048] {
            for take in [1, size / 2, size] {
                numeric_prepare(size, false, false);
                let expected = WORK.with_borrow_mut(|s| {
                    for (i, time) in s.values.iter_mut().enumerate() {
                        *time = ((i * 47) % 19) as f64;
                    }
                    let mut ids: Vec<u32> = (0..size as u32).collect();
                    ids.sort_by_key(|&i| -(s.values[i as usize] as i32));
                    ids
                });
                newest_first(take);
                WORK.with_borrow(|s| assert_eq!(s.order[..take], expected[..take]));
            }
        }
    }

    #[test]
    fn ineligible_rows_drop_out_and_all_boundary_ties_survive() {
        numeric_prepare(6, true, true);
        WORK.with_borrow_mut(|s| {
            s.lengths.fill(10);
            s.slots.copy_from_slice(&[5, 2, 3, 0, 4, 1]);
            s.frequencies.copy_from_slice(&[2, 1, 2, 1, 3, 1]);
            s.times.copy_from_slice(&[3., 3., 2., 0., f64::NAN, 1.]);
        });
        assert_eq!(score_postings(6, 1., 10.), 6);
        assert_eq!(leading_slots(3), 4);
        WORK.with_borrow(|s| assert_eq!(s.order[..4], [5, 3, 0, 1]));
    }
}

#[cfg(test)]
mod properties {
    use super::*;
    #[test]
    fn cached_and_direct_weights_match_the_formula_bit_for_bit() {
        let n = 4097;
        for average in [103.0001, 103.0001, 0.01, 1., 75615.2345, 103.0001] {
            numeric_prepare(n, true, true);
            WORK.with_borrow_mut(|s| {
                for i in 0..n {
                    s.slots[i] = i as u32;
                    s.lengths[i] = ((i + 1) % 513) as u32;
                    s.frequencies[i] = [1, 2, 3, 4, 5, 65536, 100000][i % 7];
                }
            });
            for idf in [0.001, 0.51, 8.051] {
                let before = WORK.with_borrow(|s| s.values.clone());
                assert_eq!(score_postings(n, idf, average), n);
                WORK.with_borrow(|s| {
                    for (i, b) in before.iter().enumerate() {
                        let f = s.frequencies[i] as f64;
                        let length = s.lengths[i] as f64;
                        let expected = b + idf
                            * ((f * 2.2) / (f + 1.2 * (1.0 - 0.75 + (0.75 * length) / average)));
                        assert_eq!(s.values[i].to_bits(), expected.to_bits());
                    }
                });
            }
        }
    }
    #[test]
    fn ranked_frontier_is_the_full_stable_cut_in_encounter_order() {
        let mut seed = 53u64;
        let mut rand = || {
            seed = seed.wrapping_mul(6364136223846793005).wrapping_add(1);
            seed >> 32
        };
        for size in [0, 1, 2, 6, 51, 256, 1025, 8193] {
            for limit in [0, 1, 2, 11, 40, 127, 256, size + 1] {
                for variety in [0, 1, 3, 103] {
                    numeric_prepare(size, true, true);
                    let expected = WORK.with_borrow_mut(|s| {
                        s.used = size;
                        for i in 0..size {
                            s.order[i] = i as u32;
                            s.order.swap(i, rand() as usize % (i + 1));
                            s.times[i] = if variety == 0 || rand() % 7 == 0 {
                                f64::NAN
                            } else {
                                (rand() % variety) as f64
                            };
                            s.values[i] = (rand() % variety.max(1)) as f64;
                        }
                        let mut keep: Vec<u32> = s
                            .order
                            .iter()
                            .copied()
                            .filter(|&i| s.times[i as usize].is_finite())
                            .collect();
                        let key =
                            |i: u32| (s.values[i as usize] as u64, s.times[i as usize] as u64);
                        if limit > 0 && keep.len() > limit {
                            let mut full = keep.clone();
                            full.sort_by_key(|&i| std::cmp::Reverse(key(i)));
                            let bound = key(full[limit - 1]);
                            keep.retain(|&i| key(i) >= bound);
                        }
                        keep
                    });
                    let n = leading_slots(limit);
                    WORK.with_borrow(|s| assert_eq!(s.order[..n], expected));
                }
            }
        }
    }
}

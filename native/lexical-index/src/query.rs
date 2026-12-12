//! Reusable numeric scratch space. No document text, permissions or query strings.
use std::cell::RefCell;

#[derive(Default)]
struct Scratch {
    values: Vec<f64>,
    order: Vec<u32>,
    lengths: Vec<u32>,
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

// Match the JS reference's evaluation order exactly, including its IDF values.
#[unsafe(no_mangle)]
pub extern "C" fn score_postings(count: usize, idf: f64, average: f64) -> usize {
    WORK.with_borrow_mut(|s| {
        for i in 0..count {
            let slot = s.slots[i] as usize;
            let frequency = s.frequencies[i] as f64;
            let length = s.lengths[slot] as f64;
            let denominator = frequency + 1.2 * (1.0 - 0.75 + (0.75 * length) / average);
            if s.values[slot] == 0. {
                s.order[s.used] = slot as u32;
                s.used += 1;
            }
            s.values[slot] += idf * ((frequency * 2.2) / denominator);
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
        let mut n = 0;
        for i in 0..s.used {
            let slot = s.order[i];
            if s.times[slot as usize].is_finite() {
                s.slots[n] = slot;
                n += 1;
            }
        }
        s.order[..n].copy_from_slice(&s.slots[..n]);
        if n > limit && limit != 0 {
            let values = &s.values;
            let times = &s.times;
            let compare = |&a: &u32, &b: &u32| {
                let (a, b) = (a as usize, b as usize);
                values[b]
                    .partial_cmp(&values[a])
                    .unwrap()
                    .then_with(|| times[b].partial_cmp(&times[a]).unwrap())
            };
            let pivot = *s.order[..n].select_nth_unstable_by(limit - 1, compare).1;
            // Preserve encounter order even for legacy duplicated IDs.
            let candidates = n;
            n = 0;
            for i in 0..candidates {
                if !compare(&s.slots[i], &pivot).is_gt() {
                    s.order[n] = s.slots[i];
                    n += 1;
                }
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

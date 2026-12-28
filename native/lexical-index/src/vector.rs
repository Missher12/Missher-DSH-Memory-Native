//! Shared scalar policy for on-disk E5 and V2 Float32 checkpoints. Preserve
//! the query's full precision and summation order, including exact ties.
pub const D: usize = 384;
pub fn unit(v: &[f32]) -> bool {
    if v.len() != D {
        return false;
    }
    let sq = v
        .iter()
        .fold(0., |acc, &x| acc + f64::from(x) * f64::from(x));
    sq > 0.99 * 0.99 && sq < 1.01 * 1.01
}
pub fn score(doc: &[f32], query: &[f64]) -> f64 {
    if doc.len() != D || query.len() != D {
        return f64::NEG_INFINITY;
    }
    doc.iter()
        .zip(query)
        .fold(0., |s, (&x, &y)| s + f64::from(x) * y)
}
#[cfg(target_arch = "wasm32")]
mod wasm {
    use super::*;
    use std::{cell::RefCell, collections::HashMap};
    #[derive(Default)]
    struct Winners {
        by_id: HashMap<u32, usize>,
        hits: Vec<(u32, f64)>,
        order: Vec<u32>,
    }
    impl Winners {
        fn offer(&mut self, id: u32, pos: u32, value: f64) {
            if !value.is_finite() || value < 0.7 {
                return;
            }
            let index = *self.by_id.entry(id).or_insert_with(|| {
                self.hits.push((pos, value));
                self.hits.len() - 1
            });
            if value > self.hits[index].1 {
                self.hits[index] = (pos, value)
            }
        }
    }
    thread_local! {
       static DOC:RefCell<[f32;D]>=const { RefCell::new([0.;D]) };
       static Q:RefCell<[f64;D]>=const { RefCell::new([0.;D]) };
       static ROWS:RefCell<Winners>=RefCell::new(Winners::default());
    }
    #[unsafe(no_mangle)]
    pub extern "C" fn vec_doc() -> *mut f32 {
        DOC.with_borrow_mut(|d| d.as_mut_ptr())
    }
    #[unsafe(no_mangle)]
    pub extern "C" fn vec_query() -> *mut f64 {
        Q.with_borrow_mut(|q| q.as_mut_ptr())
    }
    #[unsafe(no_mangle)]
    pub extern "C" fn vec_valid() -> bool {
        DOC.with_borrow(|d| unit(d))
    }
    #[unsafe(no_mangle)]
    pub extern "C" fn vec_start() {
        ROWS.with_borrow_mut(|r| {
            r.by_id.clear();
            r.hits.clear();
            r.order.clear()
        })
    }
    #[unsafe(no_mangle)]
    pub extern "C" fn vec_offer(id: u32, pos: u32) -> f64 {
        let n = DOC.with_borrow(|d| Q.with_borrow(|q| score(d, q)));
        ROWS.with_borrow_mut(|r| r.offer(id, pos, n));
        n
    }
    #[unsafe(no_mangle)]
    pub extern "C" fn vec_finish() -> u32 {
        ROWS.with_borrow_mut(|r| {
            r.hits.sort_by(|a, b| b.1.total_cmp(&a.1));
            r.order.extend(r.hits.iter().map(|h| h.0));
            r.order.len() as u32
        })
    }
    #[unsafe(no_mangle)]
    pub extern "C" fn vec_order() -> *const u32 {
        ROWS.with_borrow(|r| r.order.as_ptr())
    }
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn f32_checkpoint_never_downcasts_query() {
        for i in 0..D {
            let mut v = [0f32; D];
            v[i] = 1.;
            let mut q = [0f64; D];
            q[i] = 0.999999999971;
            assert!(unit(&v));
            assert_eq!(score(&v, &q), q[i]);
            v[i] = f32::NAN;
            assert!(!unit(&v));
            v[i] = f32::INFINITY;
            assert!(!unit(&v));
        }
        assert!(!unit(&[0.; D]));
    }
}

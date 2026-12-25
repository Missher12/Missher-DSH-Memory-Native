//! Unsigned postings. The chosen width is part of the in-memory bridge only.
//! Incremental counts widen on overflow, never truncate a long source.
pub(super) enum Column {
    Bytes(Vec<u8>),
    Shorts(Vec<u16>),
    Words(Vec<u32>),
}

impl Column {
    pub(super) fn zeros(count: usize, max: u32) -> Self {
        match max {
            0..=255 => Self::Bytes(vec![0; count]),
            256..=65535 => Self::Shorts(vec![0; count]),
            _ => Self::Words(vec![0; count]),
        }
    }

    pub(super) fn reserve_exact(&mut self, n: usize) {
        match self {
            Self::Bytes(a) => a.reserve_exact(n),
            Self::Shorts(a) => a.reserve_exact(n),
            Self::Words(a) => a.reserve_exact(n),
        }
    }

    pub(super) fn push_one(&mut self) {
        match self {
            Self::Bytes(a) => a.push(1),
            Self::Shorts(a) => a.push(1),
            Self::Words(a) => a.push(1),
        }
    }

    pub(super) fn increment(&mut self, i: usize) {
        match self {
            Self::Bytes(a) if a[i] == u8::MAX => {
                *self = Self::Shorts(a.iter().copied().map(u16::from).collect());
                self.set(i, 256);
            }
            Self::Shorts(a) if a[i] == u16::MAX => {
                *self = Self::Words(a.iter().copied().map(u32::from).collect());
                self.set(i, 65536);
            }
            Self::Bytes(a) => a[i] += 1,
            Self::Shorts(a) => a[i] += 1,
            Self::Words(a) => a[i] = a[i].checked_add(1).expect("too many occurrences"),
        }
    }

    pub(super) fn get(&self, i: usize) -> u32 {
        match self {
            Self::Bytes(a) => a[i] as u32,
            Self::Shorts(a) => a[i] as u32,
            Self::Words(a) => a[i],
        }
    }

    pub(super) fn set(&mut self, i: usize, n: u32) {
        match self {
            Self::Bytes(a) => a[i] = n.try_into().expect("u8 column overflow"),
            Self::Shorts(a) => a[i] = n.try_into().expect("u16 column overflow"),
            Self::Words(a) => a[i] = n,
        }
    }

    pub(super) fn ptr(&self) -> u32 {
        match self {
            Self::Bytes(a) => a.as_ptr() as u32,
            Self::Shorts(a) => a.as_ptr() as u32,
            Self::Words(a) => a.as_ptr() as u32,
        }
    }

    pub(super) fn maximum(&self) -> u32 {
        match self {
            Self::Bytes(a) => a.iter().copied().max().unwrap_or(0) as u32,
            Self::Shorts(a) => a.iter().copied().max().unwrap_or(0) as u32,
            Self::Words(a) => a.iter().copied().max().unwrap_or(0),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn widening_preserves_all_prior_rows_at_each_boundary() {
        let mut c = Column::zeros(0, 0);
        for _ in 0..37 {
            c.push_one();
        }
        for value in 2..=65539 {
            c.increment(17);
            if [2, 254, 255, 256, 257, 65535, 65536, 65539].contains(&value) {
                assert_eq!(c.maximum(), value);
                let mut transposed = Column::zeros(37, value);
                for i in 0..37 {
                    transposed.set(36 - i, c.get(i));
                    assert_eq!(transposed.get(36 - i), if i == 17 { value } else { 1 });
                }
            }
        }
    }
}

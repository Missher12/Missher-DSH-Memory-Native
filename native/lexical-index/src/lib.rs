//! Disposable BM25 index tables. The host supplies already normalized text.
//! There are no host imports, filesystem paths, or storage operations.

mod column;
mod query;
mod vector;
use column::Column;

use std::cell::RefCell;
use std::collections::HashMap;

#[derive(Default)]
struct Term {
    last_slot: Option<usize>,
    last_entry: usize,
    document_frequency: u32,
}

// First-level dictionary for recurring BMP unigrams and bigrams. A collision
// only evicts an entry: the full key must match before we reuse its term ID.
const CJK_CACHE_BITS: u32 = 12;

struct Builder {
    cjk: Vec<(u32, usize)>,
    cjk_ids: HashMap<u32, usize>,
    ids: HashMap<Box<[u8]>, usize>,
    terms: Vec<Term>,
    names: Vec<u8>,
    lengths: Vec<u32>,
    offsets: Vec<u32>,
    document_terms: Vec<u32>,
    document_frequencies: Column,
    total_length: u32,
}

impl Builder {
    fn new(documents: usize) -> Self {
        let mut offsets = Vec::with_capacity(documents + 1);
        offsets.push(0);
        Self {
            cjk: vec![(0, 0); 1 << CJK_CACHE_BITS],
            ids: HashMap::new(),
            cjk_ids: HashMap::new(),
            terms: Vec::new(),
            names: Vec::new(),
            lengths: Vec::with_capacity(documents),
            offsets,
            document_terms: Vec::new(),
            document_frequencies: Column::zeros(0, 1),
            total_length: 0,
        }
    }

    fn register(&mut self, bytes: &[u8]) -> usize {
        let id = self.terms.len();
        self.terms.push(Term::default());
        self.names.extend_from_slice(bytes);
        self.names.push(0);
        id
    }

    fn term_id(&mut self, bytes: &[u8]) -> usize {
        if let Some(&id) = self.ids.get(bytes) {
            id
        } else {
            let id = self.register(bytes);
            self.ids.insert(bytes.into(), id);
            id
        }
    }

    fn add_cjk(&mut self, key: u32, bytes: &[u8], slot: usize) {
        // All supported CJK code points fit in 16 bits and none is zero.
        let at = (key.wrapping_mul(0x9e37_79b9) >> (32 - CJK_CACHE_BITS)) as usize;
        let (cached, mut id) = self.cjk[at];
        if cached != key {
            id = if let Some(&known) = self.cjk_ids.get(&key) {
                known
            } else {
                let next = self.register(bytes);
                self.cjk_ids.insert(key, next);
                next
            };
            self.cjk[at] = (key, id);
        }
        self.add_term(id, slot);
    }

    fn add_term(&mut self, id: usize, slot: usize) {
        let term = &mut self.terms[id];
        if term.last_slot == Some(slot) {
            self.document_frequencies.increment(term.last_entry);
        } else {
            term.last_slot = Some(slot);
            term.last_entry = self.document_terms.len();
            term.document_frequency += 1;
            self.document_terms.push(id as u32);
            self.document_frequencies.push_one();
        }
        self.total_length = self.total_length.checked_add(1).expect("too many tokens");
    }

    fn add_document(&mut self, text: &str) {
        let slot = self.lengths.len();
        // Estimate once after a short sample. Two large interleaved Vec
        // growth sequences otherwise leave holes in wasm linear memory.
        if slot == 64 && self.lengths.capacity() >= 1024 {
            let entries = self.document_terms.len();
            let estimate = (self.lengths.capacity() as u64 * entries as u64 / 60)
                .min(8 * 1024 * 1024) as usize;
            let extra = estimate.saturating_sub(entries);
            self.document_terms.reserve_exact(extra);
            self.document_frequencies.reserve_exact(extra);
        }
        let before = self.total_length;
        let bytes = text.as_bytes();
        let mut characters = text.char_indices().peekable();
        while let Some((start, ch)) = characters.next() {
            let mut end = start + ch.len_utf8();
            if is_cjk(ch) {
                // Match the JS order: unigrams in a run, then adjacent bigrams.
                self.add_cjk(ch as u32, &bytes[start..end], slot);
                while let Some((at, c)) = characters.next_if(|&(_, c)| is_cjk(c)) {
                    end = at + c.len_utf8();
                    self.add_cjk(c as u32, &bytes[at..end], slot);
                }
                let mut previous = start;
                let mut first = ch as u32;
                for (at, c) in text[start..end].char_indices().skip(1) {
                    let key = (first << 16) | c as u32;
                    self.add_cjk(key, &bytes[previous..start + at + c.len_utf8()], slot);
                    first = c as u32;
                    previous = start + at;
                }
            } else if is_word(ch) {
                while let Some((at, _)) = characters.next_if(|&(_, c)| is_word(c)) {
                    end = at + 1;
                }
                let id = self.term_id(&bytes[start..end]);
                self.add_term(id, slot);
            }
        }
        self.lengths.push(self.total_length - before);
        self.offsets.push(self.document_terms.len() as u32);
    }

    fn finish(self) -> PackedIndex {
        let Self {
            cjk,
            cjk_ids,
            terms,
            names,
            lengths,
            offsets,
            document_terms,
            document_frequencies,
            total_length,
            ids,
        } = self;
        drop((ids, cjk, cjk_ids));
        let mut posting_offsets = Vec::with_capacity(terms.len() + 1);
        let mut term_document_frequencies = Vec::with_capacity(terms.len());
        posting_offsets.push(0);
        for term in terms {
            let end = posting_offsets.last().unwrap() + term.document_frequency;
            posting_offsets.push(end);
            term_document_frequencies.push(term.document_frequency);
        }

        let mut cursors = posting_offsets[..term_document_frequencies.len()].to_vec();
        let mut posting_slots =
            Column::zeros(document_terms.len(), lengths.len().saturating_sub(1) as u32);
        let max_frequency = document_frequencies.maximum();
        let mut posting_frequencies = Column::zeros(document_terms.len(), max_frequency);
        for (slot, window) in offsets.windows(2).enumerate() {
            for entry in window[0] as usize..window[1] as usize {
                let cursor = &mut cursors[document_terms[entry] as usize];
                posting_slots.set(*cursor as usize, slot as u32);
                posting_frequencies.set(*cursor as usize, document_frequencies.get(entry));
                *cursor += 1;
            }
        }

        PackedIndex {
            names,
            lengths,
            offsets,
            document_terms,
            document_frequencies,
            total_length,
            posting_offsets,
            posting_slots,
            posting_frequencies,
            term_document_frequencies,
            max_frequency,
            layout: [0; 16],
        }
    }
}

fn is_cjk(ch: char) -> bool {
    matches!(ch as u32,
        0x3400..=0x4dbf | 0x4e00..=0x9fff | 0xf900..=0xfaff | 0x3040..=0x30ff | 0xac00..=0xd7af)
}

fn is_word(ch: char) -> bool {
    ch.is_ascii_alphanumeric() || ch == '_'
}

struct PackedIndex {
    names: Vec<u8>,
    lengths: Vec<u32>,
    offsets: Vec<u32>,
    document_terms: Vec<u32>,
    document_frequencies: Column,
    total_length: u32,
    posting_offsets: Vec<u32>,
    posting_slots: Column,
    posting_frequencies: Column,
    term_document_frequencies: Vec<u32>,
    max_frequency: u32,
    layout: [u32; 16],
}

impl PackedIndex {
    // Byte offsets in wasm32 memory. The arrays are live until the host copies
    // the existing snapshot layout and discards the instance.
    fn layout(&mut self) -> *const u32 {
        self.layout = [
            3,
            self.lengths.len() as u32,
            self.term_document_frequencies.len() as u32,
            self.document_terms.len() as u32,
            self.total_length,
            self.names.as_ptr() as u32,
            self.names.len() as u32,
            self.lengths.as_ptr() as u32,
            self.offsets.as_ptr() as u32,
            self.document_terms.as_ptr() as u32,
            self.document_frequencies.ptr(),
            self.posting_offsets.as_ptr() as u32,
            self.posting_slots.ptr(),
            self.posting_frequencies.ptr(),
            self.term_document_frequencies.as_ptr() as u32,
            self.max_frequency,
        ];
        self.layout.as_ptr()
    }
}

struct Rebuild {
    input: Vec<u8>,
    builder: Option<Builder>,
    result: Option<PackedIndex>,
}

thread_local! {
    static REBUILD: RefCell<Option<Rebuild>> = const { RefCell::new(None) };
}

#[unsafe(no_mangle)]
pub extern "C" fn lexical_start(documents: usize) {
    REBUILD.with_borrow_mut(|state| {
        *state = Some(Rebuild {
            input: Vec::new(),
            builder: Some(Builder::new(documents)),
            result: None,
        });
    });
}

#[unsafe(no_mangle)]
pub extern "C" fn lexical_input(bytes: usize) -> *mut u8 {
    REBUILD.with_borrow_mut(|state| {
        let input = &mut state.as_mut().unwrap().input;
        if bytes > input.len() {
            input.resize(bytes, 0);
        }
        input.as_mut_ptr()
    })
}

#[unsafe(no_mangle)]
pub extern "C" fn lexical_document(bytes: usize) {
    REBUILD.with_borrow_mut(|state| {
        let state = state.as_mut().unwrap();
        let text = std::str::from_utf8(&state.input[..bytes]).unwrap();
        state.builder.as_mut().unwrap().add_document(text);
    });
}

#[unsafe(no_mangle)]
pub extern "C" fn lexical_finish() -> *const u32 {
    REBUILD.with_borrow_mut(|state| {
        let state = state.as_mut().unwrap();
        let packed = state.builder.take().unwrap().finish();
        state.result.insert(packed).layout()
    })
}

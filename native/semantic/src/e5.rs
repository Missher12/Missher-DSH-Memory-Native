//! Pinned E5 Unigram vocabulary. IDs stay in file order, one compact sorted
//! index replaces the generic trainer, regex engine, offset maps and trie.
use anyhow::{Result, ensure};
use serde::{
    Deserialize, Deserializer,
    de::{SeqAccess, Visitor},
};
use spm_precompiled::Precompiled;
#[derive(Deserialize)]
struct File {
    model: Model,
    normalizer: Normalizer,
    added_tokens: Vec<Special>,
}
#[derive(Deserialize)]
struct Special {
    id: u32,
    content: String,
}
#[derive(Deserialize)]
struct Model {
    vocab: Vocabulary,
    unk_id: u32,
}
#[derive(Deserialize)]
struct Normalizer {
    normalizers: Vec<Map>,
}
#[derive(Deserialize)]
struct Map {
    precompiled_charsmap: Option<String>,
}
// Keep bytes once, in token ID order. Streaming the pairs avoids retaining
// 250,002 separately allocated strings or a second copy of the JSON array.
struct Vocabulary {
    bytes: Vec<u8>,
    offsets: Vec<u32>,
    scores: Vec<f64>,
}
impl Vocabulary {
    fn sorted_ids(&self) -> Vec<u32> {
        // Compare five bytes at a time. IDs occupy the low 24 bits for this
        // pinned vocabulary. Equal prefixes (including zero padding) need
        // the full byte comparison to retain exact lexicographic order.
        let mut keys = Vec::with_capacity(self.scores.len());
        for id in 0..self.scores.len() as u32 {
            let bytes = self.token(id);
            let n = bytes.len().min(5);
            let mut key = [0; 8];
            key[..n].copy_from_slice(&bytes[..n]);
            keys.push(u64::from_be_bytes(key) | u64::from(id));
        }
        keys.sort_unstable();
        let mut ids = Vec::with_capacity(keys.len());
        for group in keys.chunk_by(|a, b| a >> 24 == b >> 24) {
            let begin = ids.len();
            ids.extend(group.iter().map(|key| (key & 0xffffff) as u32));
            if group.len() > 1 {
                ids[begin..]
                    .sort_unstable_by(|&a, &b| self.token(a).cmp(self.token(b)).then(a.cmp(&b)));
            }
        }
        ids
    }
    fn token(&self, id: u32) -> &[u8] {
        let i = id as usize;
        &self.bytes[self.offsets[i] as usize..self.offsets[i + 1] as usize]
    }
}
impl<'de> Deserialize<'de> for Vocabulary {
    fn deserialize<D: Deserializer<'de>>(de: D) -> Result<Self, D::Error> {
        struct Words;
        impl<'de> Visitor<'de> for Words {
            type Value = Vocabulary;
            fn expecting(&self, f: &mut std::fmt::Formatter) -> std::fmt::Result {
                f.write_str("E5 token and score pairs")
            }
            fn visit_seq<A: SeqAccess<'de>>(self, mut input: A) -> Result<Vocabulary, A::Error> {
                let mut bytes = Vec::with_capacity(3 * 1024 * 1024);
                let mut offsets = Vec::with_capacity(250003);
                let mut scores = Vec::with_capacity(250002);
                offsets.push(0);
                while let Some((token, score)) = input.next_element::<(String, f64)>()? {
                    bytes.extend_from_slice(token.as_bytes());
                    offsets.push(u32::try_from(bytes.len()).map_err(serde::de::Error::custom)?);
                    scores.push(score);
                }
                Ok(Vocabulary {
                    bytes,
                    offsets,
                    scores,
                })
            }
        }
        de.deserialize_seq(Words)
    }
}
pub struct Tokenizer {
    vocab: Vocabulary,
    sorted: Vec<u32>,
    unknown: f64,
    specials: Vec<Special>,
    mapper: Precompiled,
}
impl Tokenizer {
    pub fn from_bytes(input: &[u8]) -> Result<Self> {
        let src: File = serde_json::from_slice(input)?;
        let vocab = src.model.vocab;
        ensure!(
            vocab.scores.len() == 250002 && src.model.unk_id == 3,
            "unexpected vocabulary"
        );
        let sorted = vocab.sorted_ids();
        let unknown = vocab.scores.iter().copied().fold(0., f64::min) - 10.;
        let bytes = base64::decode(
            src.normalizer.normalizers[0]
                .precompiled_charsmap
                .as_deref()
                .unwrap_or(""),
        )?;
        let mapper =
            Precompiled::from(&bytes).map_err(|_| anyhow::anyhow!("invalid normalization map"))?;
        Ok(Self {
            vocab,
            sorted,
            unknown,
            specials: src.added_tokens,
            mapper,
        })
    }
    fn piece(&self, word: &str, out: &mut Vec<u32>) {
        // Viterbi paths only terminate on UTF-8 boundaries. Strict comparison
        // preserves the earlier path in a tie. Consecutive unknowns form one ID.
        let mut path = vec![(f64::NEG_INFINITY, 0usize, 3u32); word.len() + 1];
        path[0].0 = 0.;
        for (i, c) in word.char_indices() {
            let score = path[i].0;
            let mut candidates = &self.sorted[..];
            let mut single = false;
            for (offset, &b) in word.as_bytes()[i..].iter().enumerate() {
                let next = |id: &u32| self.vocab.token(*id).get(offset).copied();
                let first = candidates.partition_point(|id| next(id) < Some(b));
                candidates = &candidates[first..];
                let count = candidates.partition_point(|id| next(id) == Some(b));
                candidates = &candidates[..count];
                let Some(&id) = candidates.first() else { break };
                let token = self.vocab.token(id);
                let weight = self.vocab.scores[id as usize];
                if token.len() == offset + 1 {
                    let end = i + token.len();
                    single |= token.len() == c.len_utf8();
                    if score + weight > path[end].0 {
                        path[end] = (score + weight, i, id)
                    }
                }
            }
            let end = i + c.len_utf8();
            if !single && score + self.unknown > path[end].0 {
                path[end] = (score + self.unknown, i, 3)
            }
        }
        let begin = out.len();
        let mut j = word.len();
        while j > 0 {
            let (_, prev, id) = path[j];
            if id != 3 || out.len() == begin || out.last() != Some(&3) {
                out.push(id)
            }
            j = prev;
        }
        out[begin..].reverse();
    }
    fn plain(&self, input: &str, out: &mut Vec<u32>) {
        let text = self.mapper.normalize_string(input);
        if text.is_empty() {
            return;
        }
        let mut word = String::from("▁");
        let mut first = true;
        let mut space = false;
        for ch in text.chars() {
            if ch == ' ' && space {
                continue;
            }
            space = ch == ' ';
            if ch == '▁' || space {
                if !first {
                    self.piece(&word, out);
                    word.truncate('▁'.len_utf8());
                }
            } else {
                word.push(ch)
            }
            first = false;
        }
        self.piece(&word, out);
    }
    pub fn encode(&self, input: &str) -> Vec<u32> {
        let mut ids = vec![0];
        let mut start = 0;
        for (i, _) in input.match_indices('<') {
            if let Some(s) = self
                .specials
                .iter()
                .find(|s| input[i..].starts_with(&s.content))
            {
                self.plain(&input[start..i], &mut ids);
                ids.push(s.id);
                start = i + s.content.len();
            }
        }
        self.plain(&input[start..], &mut ids);
        ids.push(2);
        ids
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn packed_order_matches_full_lexical_order_for_prefixes_and_zeroes() {
        let mut vocab = Vocabulary {
            bytes: vec![],
            offsets: vec![0],
            scores: vec![],
        };
        // Exercise truncation inside UTF-8, null padding, duplicate tokens
        // and groups sharing an entire prefix.
        let tokens = [
            "",
            "伞",
            "代码",
            "\0",
            "abc",
            "abcde",
            "abcde\0",
            "abcdefghijklmn",
            "😊",
        ];
        for suffix in tokens {
            for prefix in tokens {
                for mid in tokens {
                    for field in [prefix, mid, suffix] {
                        vocab.bytes.extend(field.as_bytes());
                    }
                    vocab.offsets.push(vocab.bytes.len() as u32);
                    vocab.scores.push(-1.);
                }
            }
        }
        let mut reference: Vec<_> = (0..vocab.scores.len() as u32).collect();
        reference.sort_by(|&a, &b| vocab.token(a).cmp(vocab.token(b)));
        assert_eq!(vocab.sorted_ids(), reference);
    }
}

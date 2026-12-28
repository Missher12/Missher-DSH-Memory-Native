//! Zero duplicate allocation of the pinned embedding matrix. The offsets below
//! are specific to the SHA-256-verified ONNX asset. No patched model is persisted.
//! The matrix remains at its original offset in model_quantized.onnx.
use crate::checksum;
use anyhow::{Result, ensure};
use std::io::Write;
use std::{fs::File, io::Read, path::Path};
pub const NAME: &str = "embeddings.word_embeddings.weight_quantized";
pub const SHAPE: [usize; 2] = [250037, 384];
fn length(buf: &mut Vec<u8>, mut value: usize) {
    while value > 127 {
        buf.push(value as u8 | 0x80);
        value >>= 7
    }
    buf.push(value as u8)
}
pub fn load(path: &Path) -> Result<Vec<u8>> {
    // ModelProto.graph (7), GraphProto.initializer (5), TensorProto.raw_data (9).
    const GRAPH: usize = 29;
    const END: usize = 118308148;
    const INIT: usize = 566383;
    const TENSOR: usize = 566388;
    const RAW_TAG: usize = 566442;
    const DATA: usize = 566447;
    const BYTES: usize = SHAPE[0] * SHAPE[1];
    let mut file = File::open(path)?;
    let mut prefix = vec![0; DATA];
    let mut digest = checksum::start()?;
    file.read_exact(&mut prefix)?;
    digest.write_all(&prefix)?;
    let mut reader = std::io::BufReader::with_capacity(512 * 1024, (&mut file).take(BYTES as u64));
    std::io::copy(&mut reader, &mut digest)?;
    drop(reader);
    ensure!(
        &prefix[RAW_TAG - NAME.len()..RAW_TAG] == NAME.as_bytes()
            && prefix[INIT] == 42
            && prefix[RAW_TAG] == 74
            && prefix[24] == 58,
        "unexpected ONNX layout"
    );
    // Preserve the original tensor dimensions, type and name. Mark its data
    // external, pointing at the original file in this worker's model directory.
    let mut tensor = prefix[TENSOR..RAW_TAG].to_vec();
    for (k, v) in [
        ("location", String::from("model_quantized.onnx")),
        ("offset", DATA.to_string()),
        ("length", BYTES.to_string()),
    ] {
        tensor.extend([106, (k.len() + v.len() + 4) as u8, 10, k.len() as u8]);
        tensor.extend(k.as_bytes());
        tensor.extend([18, v.len() as u8]);
        tensor.extend(v.as_bytes());
    }
    tensor.extend([112, 1]);
    let mut init = vec![42];
    length(&mut init, tensor.len());
    init.extend(tensor);
    // Read the trailer straight into its final allocation, including model metadata.
    const LEN: usize = 118308185;
    const TAIL: usize = LEN - DATA - BYTES;
    let mut graph = Vec::with_capacity(TAIL + DATA);
    graph.extend(&prefix[..25]);
    length(&mut graph, END - GRAPH - (DATA + BYTES - INIT) + init.len());
    graph.extend(&prefix[GRAPH..INIT]);
    graph.extend(init);
    let tail = graph.len();
    graph.resize(tail + TAIL, 0);
    file.read_exact(&mut graph[tail..])?;
    ensure!(file.read(&mut [0])? == 0, "asset mismatch");
    digest.write_all(&graph[tail..])?;
    ensure!(
        checksum::finish(digest)?
            == "f80102d3f2a1229f387d3c81909990d8945513e347b0eab049f7de3c6f98c193",
        "asset mismatch"
    );
    Ok(graph)
}

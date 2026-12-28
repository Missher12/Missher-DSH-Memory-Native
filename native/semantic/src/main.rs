//! Disposable CPU worker. Both the runtime and the model are identified by
//! digest before loading. No download, telemetry client or provider credentials.
use anyhow::{Context, Result, ensure};
use ort::{session::Session, value::Tensor};
mod checksum;
use std::{
    fs,
    io::{self, BufRead, Read, Write},
    path::PathBuf,
};
mod e5;
mod weights;
use e5::Tokenizer;
fn verify(mut file: impl Read, expected: &str) -> Result<()> {
    let mut digest = checksum::start()?;
    io::copy(&mut file, &mut digest)?;
    ensure!(checksum::finish(digest)? == expected, "asset mismatch");
    Ok(())
}
fn embed(session: &mut Session, tokenizer: &Tokenizer, input: &str) -> Result<Vec<f32>> {
    let ids = tokenizer.encode(input);
    ensure!(ids.len() > 2, "empty text");
    let mut vector = vec![0f32; 384];
    for start in (1..ids.len() - 1).step_by(448) {
        let end = (start + 510).min(ids.len() - 1);
        let window = [&ids[0..1], &ids[start..end], &ids[ids.len() - 1..]].concat();
        let n = window.len();
        let data = Tensor::from_array((
            [1, n],
            window.iter().map(|&i| i64::from(i)).collect::<Vec<i64>>(),
        ))?;
        let mask = Tensor::from_array(([1, n], vec![1i64; n]))?;
        let types = Tensor::from_array(([1, n], vec![0i64; n]))?;
        let outputs = session
            .run(ort::inputs!["input_ids"=>data,"attention_mask"=>mask,"token_type_ids"=>types])?;
        let (_, hidden) = outputs["last_hidden_state"].try_extract_tensor::<f32>()?;
        ensure!(hidden.len() == n * 384, "unexpected dimensions");
        for row in hidden.as_chunks::<384>().0 {
            for (j, &v) in row.iter().enumerate() {
                vector[j] += v / n as f32
            }
        }
        if end == ids.len() - 1 {
            break;
        }
    }
    let norm = vector.iter().map(|v| v * v).sum::<f32>().sqrt();
    ensure!(norm.is_finite() && norm > 0., "invalid embedding");
    for v in &mut vector {
        *v /= norm
    }
    Ok(vector)
}
fn main() -> Result<()> {
    let mut args = std::env::args().skip(1).map(PathBuf::from);
    let dir = args.next().context("model directory")?;
    let runtime = args.next().context("runtime")?;
    let vocab = dir.join("tokenizer.json");
    let model = dir.join("model_quantized.onnx");
    // Verified against the platform packages pinned in DSH 0.3.0-rc.4
    // (sherpa-onnx 1.13.8). Never load an unrecognized system library.
    let runtime_digest = match (std::env::consts::OS, std::env::consts::ARCH) {
        ("macos", "x86_64") => "2bf27180c09e6fd3f407c9ab25205ebf1ff95f2d53bfa35e35409b5849e0ac70",
        ("macos", "aarch64") => "b0613d0ae53199a83b05fa48e169211498e9d40d54beaa372068ebe5ec5b0929",
        ("windows", "x86_64") => "7f66f939a881baf4f46a2216496798edf4a1429878b646d12674aa62f27d8a25",
        ("linux", "x86_64") => "4b3607aebd1784b26b6f9b20e4bd974c7ab8287043e4d095cb7d2cb40b5e566e",
        _ => anyhow::bail!("unsupported embedding runtime"),
    };
    // Check the graph concurrently with the runtime and vocabulary. One
    // temporary reader, joined before loading ORT or changing directory.
    // If a thread cannot be started, keep the serial path fully functional.
    let (tokenizer, graph) = std::thread::scope(|scope| -> Result<_> {
        let load = std::thread::Builder::new().spawn_scoped(scope, || weights::load(&model));
        verify(fs::File::open(&runtime)?, runtime_digest)?;
        // Verify exactly the bytes passed to the decoder. Bound the read
        // by the pinned vocabulary length, including an extra byte for EOF.
        let tokenizer = {
            const VOCAB_BYTES: usize = 17_082_730;
            let mut bytes = Vec::with_capacity(VOCAB_BYTES + 1);
            fs::File::open(&vocab)?
                .take((VOCAB_BYTES + 1) as u64)
                .read_to_end(&mut bytes)?;
            ensure!(bytes.len() == VOCAB_BYTES, "asset mismatch");
            verify(
                bytes.as_slice(),
                "0b44a9d7b51c3c62626640cda0e2c2f70fdacdc25bbbd68038369d14ebdf4c39",
            )?;
            Tokenizer::from_bytes(&bytes)?
        };
        let graph = match load {
            Ok(handle) => handle
                .join()
                .map_err(|_| anyhow::anyhow!("weights thread failed"))??,
            Err(_) => weights::load(&model)?,
        };
        Ok((tokenizer, graph))
    })?;
    ort::init_from(runtime.to_string_lossy())
        .with_telemetry(false)
        .commit()?;
    std::env::set_current_dir(&dir)?;
    let mut session = Session::builder()?
        .with_execution_providers([
            ort::execution_providers::cpu::CPUExecutionProvider::default()
                .with_arena_allocator(false)
                .build(),
        ])?
        .with_memory_pattern(false)?
        .with_intra_threads(1)?
        .with_inter_threads(1)?
        .commit_from_memory(&graph)?;
    drop(graph);
    // The decoder, graph loader and sorted staging arrays have gone out
    // of scope. Return their unused pages before the long-lived query loop.
    #[cfg(target_os = "macos")]
    {
        unsafe extern "C" {
            fn malloc_zone_pressure_relief(zone: *mut std::ffi::c_void, goal: usize) -> usize;
        }
        // SAFETY: NULL and zero request maximal relief across malloc zones.
        unsafe {
            malloc_zone_pressure_relief(std::ptr::null_mut(), 0);
        }
    }
    #[cfg(all(target_os = "linux", target_env = "gnu"))]
    {
        unsafe extern "C" {
            fn malloc_trim(pad: usize) -> std::ffi::c_int;
        }
        // SAFETY: release only unused pages of the GNU libc allocator.
        unsafe {
            malloc_trim(0);
        }
    }
    let mut output = io::stdout().lock();
    for line in io::stdin().lock().lines() {
        let input = serde_json::from_str::<String>(&line?)?;
        let result = embed(&mut session, &tokenizer, &input)?;
        serde_json::to_writer(&mut output, &result)?;
        writeln!(output)?;
        output.flush()?;
    }
    Ok(())
}

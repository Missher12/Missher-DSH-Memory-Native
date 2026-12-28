#[path = "../src/e5.rs"]
mod e5;
use std::io::{self, BufRead};
fn main() -> anyhow::Result<()> {
    let tok = e5::Tokenizer::from_bytes(&std::fs::read(std::env::args().nth(1).unwrap())?)?;
    for line in io::stdin().lock().lines() {
        let text: String = serde_json::from_str(&line?)?;
        println!("{}", serde_json::to_string(&tok.encode(&text))?);
    }
    Ok(())
}

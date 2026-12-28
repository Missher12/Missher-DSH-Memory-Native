#!/usr/bin/env python3
"""Build the lexical WASM with the workspace lock and compare it with the release input."""
import hashlib
import os
from pathlib import Path
import subprocess

ROOT = Path(__file__).resolve().parents[1]
TARGET = "wasm32-unknown-unknown"
OUT = Path(os.environ.get("CARGO_TARGET_DIR", ROOT / "native/target")).resolve()


def main():
    subprocess.run([
        "cargo", "rustc", "--release", "--locked", "--target", TARGET,
        "--target-dir", str(OUT), "-p", "dsh-memory-lexical-index", "--",
        "-C", "strip=symbols", "-C", "link-arg=--max-memory=268435456",
    ], cwd=ROOT / "native", check=True)
    module = OUT / TARGET / "release/dsh_memory_lexical_index.wasm"
    expected = ROOT / "bridge/v2/lexical-rebuild.wasm"
    data = module.read_bytes()
    if data != expected.read_bytes():
        raise SystemExit(f"Module differs, check Rust version and flags. Output retained at {module}")
    print("Verified lexical WASM", hashlib.sha256(data).hexdigest())


if __name__ == "__main__":
    main()

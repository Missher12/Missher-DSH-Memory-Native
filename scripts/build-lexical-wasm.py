#!/usr/bin/env python3
"""Rebuild the bundled lexical-index module with Rust and wasm32-unknown-unknown."""

import subprocess
import tempfile
from pathlib import Path


ROOT = Path(__file__).resolve().parent.parent


def main() -> None:
    target = "wasm32-unknown-unknown"
    destination = ROOT / "host" / "lexical-rebuild.wasm"
    with tempfile.TemporaryDirectory(prefix="dsh-memory-lexical-build-") as build:
        subprocess.run(
            [
                "cargo", "rustc", "--locked", "--release",
                "--manifest-path", str(ROOT / "native" / "lexical-index" / "Cargo.toml"),
                "--target", target, "--target-dir", build, "--",
                "-C", "link-arg=--max-memory=268435456",
            ],
            check=True,
            cwd=ROOT,
        )
        module = Path(build) / target / "release" / "dsh_memory_lexical_index.wasm"
        with tempfile.TemporaryDirectory(dir=destination.parent) as staging:
            temporary = Path(staging) / destination.name
            temporary.write_bytes(module.read_bytes())
            temporary.chmod(0o644)
            temporary.replace(destination)
    print(destination)


if __name__ == "__main__":
    main()

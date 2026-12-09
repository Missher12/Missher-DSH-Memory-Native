#!/usr/bin/env python3
"""Build a clean plugin tarball without macOS AppleDouble/xattr members.

Usage: python3 scripts/pack-plugin.py [output.tgz]
The package list is deliberately explicit. Locale files are whitelisted by
language id so `._en.json` can never be published.
"""
from __future__ import annotations

import hashlib
import io
import json
import os
import subprocess
import sys
import tarfile
import tempfile
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
FILES = ["package.json", "index.js", "client.js", "local-server.js", "cordis.patch.yml", "icon.svg",
         "README.md", "LOCAL-SHARING.md", "THIRD_PARTY_NOTICES.md"]
HOST_SUFFIX = ".js"
LEXICAL_WASM = "host/lexical-rebuild.wasm"
LOCALE = {"en.json", "zh.json"}
WEB = {"local-sharing.html", "local-sharing.js", "local-sharing.css"}
EMBEDDING = {"ort.wasm.min.mjs", "ort-wasm-simd-threaded.mjs", "ort-wasm-simd-threaded.wasm",
             "transformers.min.mjs", "onnxruntime-LICENSE.txt", "transformers-LICENSE.txt", "README.md"}
YAML = {"vendor/yaml/parse.cjs", "vendor/yaml/LICENSE.txt"}
BAD_MAGIC = b"\x00\x05\x16\x07\x00\x02\x00\x00"


def collect() -> list[str]:
    names = list(FILES)
    host = ROOT / "host"
    for path in sorted(host.iterdir()):
        if path.is_file() and path.suffix == HOST_SUFFIX:
            names.append(f"host/{path.name}")
    names.append(LEXICAL_WASM)
    for name in sorted(LOCALE):
        if (ROOT / "locale" / name).is_file():
            names.append(f"locale/{name}")
    for name in sorted(WEB):
        names.append(f"web/{name}")
    for name in sorted(EMBEDDING):
        names.append(f"vendor/embedding/{name}")
    names.extend(sorted(YAML))
    return names


def clean_name(name: str) -> bool:
    return not (
        name.startswith("._")
        or "/._" in name
        or name.startswith("__MACOSX")
        or "/__MACOSX" in name
        or name.endswith(".DS_Store")
        or name.endswith(".tmp")
    )


def main() -> int:
    subprocess.run([sys.executable, str(ROOT / "scripts" / "build-client.py")], cwd=ROOT, check=True)
    version = json.loads((ROOT / "package.json").read_text())["version"]
    output = Path(sys.argv[1]) if len(sys.argv) > 1 else ROOT / f"dsh-memory-{version}.tgz"
    names = collect()
    with tempfile.TemporaryDirectory(prefix="dsh-memory-pack-") as stage:
        stage_path = Path(stage) / "package"
        for name in names:
            source = ROOT / name
            target = stage_path / name
            target.parent.mkdir(parents=True, exist_ok=True)
            target.write_bytes(source.read_bytes())
            os.chmod(target, 0o644)
        # USTAR has no PAX/xattr headers. Add explicit TarInfo objects so no
        # AppleDouble fork or `com.apple.provenance` can enter the archive.
        with tarfile.open(output, "w:gz", format=tarfile.USTAR_FORMAT) as archive:
            for name in ["package"] + sorted(names):
                path = stage_path / name
                if name == "package":
                    info = tarfile.TarInfo("package")
                    info.type = tarfile.DIRTYPE
                    info.mode = 0o755
                    info.size = 0
                    archive.addfile(info)
                    continue
                data = path.read_bytes()
                info = tarfile.TarInfo(f"package/{name}")
                info.size = len(data)
                info.mode = 0o644
                info.mtime = 0
                info.uid = info.gid = 0
                info.uname = info.gname = ""
                archive.addfile(info, io.BytesIO(data))
    with tarfile.open(output, "r:gz") as archive:
        members = archive.getmembers()
        for member in members:
            if not clean_name(member.name):
                raise SystemExit(f"refusing unclean member: {member.name}")
            if member.pax_headers:
                raise SystemExit(f"refusing xattr/PAX member: {member.name}")
            if member.isfile():
                data = archive.extractfile(member).read(8)
                if data == BAD_MAGIC:
                    raise SystemExit(f"refusing AppleDouble member: {member.name}")
        names_in_archive = {m.name for m in members}
        required = {"package/package.json", "package/index.js", "package/client.js", "package/local-server.js",
                    "package/LOCAL-SHARING.md", "package/THIRD_PARTY_NOTICES.md", "package/web/local-sharing.html",
                    "package/web/local-sharing.js", "package/web/local-sharing.css",
                    "package/locale/en.json", "package/locale/zh.json"}
        required.update(f"package/{name}" for name in YAML)
        required.add(f"package/{LEXICAL_WASM}")
        if not required.issubset(names_in_archive):
            raise SystemExit("package is missing required files")
        if archive.extractfile(f"package/{LEXICAL_WASM}").read(8) != b"\x00asm\x01\x00\x00\x00":
            raise SystemExit("package is missing a valid lexical WASM header")
    digest = hashlib.sha256(output.read_bytes()).hexdigest()
    print(output)
    print(f"sha256 {digest}")
    print(f"members {len(names) + 1}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())

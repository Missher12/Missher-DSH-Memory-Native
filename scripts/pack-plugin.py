#!/usr/bin/env python3
"""Build a clean plugin tarball without macOS AppleDouble/xattr members.

Usage: python3 scripts/pack-plugin.py [output.tgz]
The package list is deliberately explicit. Locale files are whitelisted by
language id so `._en.json` can never be published.
"""
from __future__ import annotations

import gzip
import hashlib
import io
import json
import subprocess
import sys
import tarfile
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
    client = subprocess.check_output(["node", "scripts/build-client.mjs", "--stdout"], cwd=ROOT)
    version = json.loads((ROOT / "package.json").read_text())["version"]
    output = Path(sys.argv[1]) if len(sys.argv) > 1 else ROOT / f"dsh-memory-{version}.tgz"
    names = collect()
    # Bare USTAR entries skip filesystem metadata, xattrs and resource forks.
    # Omit the output filename and timestamp from the gzip header as well.
    package = io.BytesIO()
    with gzip.GzipFile(fileobj=package, mode="wb", mtime=0) as compressed:
        with tarfile.open(fileobj=compressed, mode="w", format=tarfile.USTAR_FORMAT) as archive:
            directory = tarfile.TarInfo("package")
            directory.type = tarfile.DIRTYPE
            directory.mode = 0o755
            archive.addfile(directory)
            for name in sorted(names):
                data = client if name == "client.js" else (ROOT / name).read_bytes()
                info = tarfile.TarInfo(f"package/{name}")
                info.size = len(data)
                archive.addfile(info, io.BytesIO(data))
    package.seek(0)
    with tarfile.open(fileobj=package, mode="r:gz") as archive:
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
    output.write_bytes(package.getbuffer())
    digest = hashlib.sha256(package.getbuffer()).hexdigest()
    print(output)
    print(f"sha256 {digest}")
    print(f"members {len(names) + 1}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())

#!/usr/bin/env python3
"""Generate the dependency inventory from locked crate payloads. No downloads."""
from pathlib import Path
import hashlib
import json
import os
import re
import sys
import tarfile

root = Path(__file__).resolve().parents[1]
cache = Path(os.environ.get("CARGO_HOME", Path.home() / ".cargo")) / "registry" / "cache"
target = root / "THIRD_PARTY_NOTICES.md"
entries = set()
for lock in ["native/Cargo.lock", "native/semantic/Cargo.lock"]:
    for section in (root / lock).read_text(encoding="utf8").split("[[package]]")[1:]:
        dep = dict(re.findall(r'(?m)^(\w+) = "(.*)"$', section))
        if "source" in dep:
            entries.add((dep["name"], dep["version"], dep["checksum"]))

def text(value):
    return value.decode("utf-8-sig").replace("\r\n", "\n").strip()

notes = {}
inventory = []
for name, version, checksum in sorted(entries):
    folder = name + "-" + version
    candidate = next((p for p in sorted(cache.glob("*/" + folder + ".crate"))
                      if hashlib.sha256(p.read_bytes()).hexdigest() == checksum), None)
    if not candidate:
        raise RuntimeError("Missing a verified archive for " + folder)
    included = []
    with tarfile.open(candidate, "r:gz") as crate:
        metadata = text(crate.extractfile(folder + "/Cargo.toml").read())
        license_id = json.loads(re.search(r'(?m)^license = (".*")$', metadata)[1])
        for item in sorted(crate, key=lambda m: m.name):
            parent, _, leaf = item.name.rpartition("/")
            if parent != folder or not item.isfile():
                continue
            if not (re.match(r"^(COPYING|COPYRIGHT|LICENSE|LICENCE|NOTICE|UNLICENSE)", leaf, re.I)
                    or (name == "r-efi" and leaf == "AUTHORS")):
                continue
            data = text(crate.extractfile(item).read())
            if not data:
                continue
            ref = notes.setdefault(data, {"id": len(notes) + 1, "origins": []})
            ref["origins"].append(item.name)
            included.append(str(ref["id"]))
    if not included:
        raise RuntimeError("Missing license for " + folder)
    inventory.append(f"| {name} | {version} | {license_id} | {', '.join(included)} |")

prefix = target.read_text(encoding="utf8").split("\n## Locked Rust dependencies")[0].rstrip()
body = [
    prefix, "", "## Locked Rust dependencies", "",
    "This inventory covers both Cargo lockfiles, including tests, build tools and",
    "platform-specific dependencies. The ONNX Runtime library comes from the host.",
    "Language-model weights and ONNX Runtime are not distributed in the archives.",
    "Bundled SQLite is in the public domain. Crate sources are identified by the",
    "checksums in the lockfiles. Identical notices are reproduced once.", "",
    "| Crate | Version | License expression | Text |",
    "|---|---|---|---|",
    *inventory,
]
for data, note in notes.items():
    body.extend(["", "### " + str(note["id"]), "", ", ".join(note["origins"]),
                 "", "~~~~text", data, "~~~~"])
content = ("\n".join(body) + "\n").encode("utf8")
if "--write" in sys.argv:
    target.write_bytes(content)
elif target.read_bytes() != content:
    raise SystemExit("Dependency inventory is out of date")
print(len(inventory), "locked crates", len(notes), "distinct notices", len(content), "bytes")

#!/usr/bin/env python3
"""Pack one DSH platform. No npm install scripts, source trees, test inputs or profiles."""
import argparse
import gzip
import hashlib
import io
import json
import os
from pathlib import Path
import shutil
import struct
import subprocess
import sys
import tarfile

ROOT = Path(__file__).resolve().parents[1]
TARGETS = {'darwin-x64': 0x01000007, 'darwin-arm64': 0x0100000C,
           'win32-x64': 0x8664, 'linux-x64': 62}
RUNTIME = """index.js client.js host/panel-methods.js local-server.js
bridge/assets.js bridge/context.js bridge/host.js bridge/idle.js
bridge/process.js bridge/remote.js bridge/retrieval.js bridge/session.js
bridge/v2/cache-binary.js bridge/v2/cache-records.js bridge/v2/checkpoint.js
bridge/v2/embedding-worker.js bridge/v2/embedding.js bridge/v2/indexes.js
bridge/v2/lexical-rebuild.js bridge/v2/lexical-rebuild.wasm
bridge/v2/note-directory.js bridge/v2/persistence.js
bridge/v2/semantic-index.js bridge/v2/vectors.js locale/en.json locale/zh.json
web/local-sharing.css web/local-sharing.html web/local-sharing.js
cordis.patch.yml icon.svg THIRD_PARTY_NOTICES.md""".split()


def digest(data):
    return hashlib.sha256(data).hexdigest()


def require(condition, msg):
    if not condition:
        raise ValueError(msg)


def architecture(data, target):
    if target.startswith('darwin-'):
        require(data[:4] == b'\xcf\xfa\xed\xfe', 'expected 64-bit Mach-O')
        actual = struct.unpack_from('<I', data, 4)[0]
    elif target.startswith('win32-'):
        require(data[:2] == b'MZ', 'expected PE')
        header = struct.unpack_from('<I', data, 60)[0]
        require(data[header:header+4] == b'PE\0\0', 'bad PE header')
        actual = struct.unpack_from('<H', data, header+4)[0]
    else:
        require(data[:6] == b'\x7fELF\x02\x01', 'expected ELF64')
        actual = struct.unpack_from('<H', data, 18)[0]
    require(actual == TARGETS[target], 'wrong native architecture')


def read(root, name):
    path = root / name
    require(path.is_file() and path.resolve() == path, 'invalid runtime input ' + name)
    return path.read_bytes()


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument('target', choices=TARGETS)
    parser.add_argument('binaries', type=Path)
    parser.add_argument('stage', type=Path)
    parser.add_argument('output', type=Path)
    parser.add_argument('--strip', help='path to a target-compatible strip tool')
    parser.add_argument('--evidence', action='store_true', help='add a hard link for local replay')
    parser.add_argument('--compact', action='store_true', help='Use an installed zopfli module for a smaller gzip stream')
    args = parser.parse_args()
    if args.compact:
        try:
            from zopfli.gzip import compress
        except ImportError:
            parser.error('--compact requires the optional zopfli build dependency')
    target = args.target
    binaries = args.binaries.resolve(strict=True)
    stage, output = args.stage.absolute(), args.output.absolute()
    require(not any(p.exists() or p.is_symlink() for p in (stage, output)),
            'use fresh staging and output paths')
    platform, arch = target.split('-')
    meta = json.loads(read(ROOT, 'package.json'))
    require(meta['name'] == '@missher/dsh-memory' and meta['version'] == '3.0.3', 'package identity')
    meta.update(os=[platform], cpu=[arch])
    meta.pop('scripts', None)
    contents = {f: read(ROOT, f) for f in RUNTIME}
    # DSH reads the root README. Ship only the bilingual user guide.
    contents['README.md'] = read(ROOT, 'packaging/README.md')
    require(contents['bridge/v2/lexical-rebuild.wasm'][:8] == b'\0asm\x01\0\0\0', 'bad wasm')
    contents['package.json'] = (json.dumps(meta, indent=2, ensure_ascii=False) + '\n').encode()
    ext = '.exe' if platform == 'win32' else ''
    apps = ['memory-engine', 'memory-semantic']
    for app in apps:
        architecture(read(binaries, app + ext), target)
    if platform == 'darwin':
        require(sys.platform == 'darwin', 'sign the macOS binaries on macOS')
    stage.mkdir(parents=True)
    output.mkdir(parents=True)
    (stage / 'bin').mkdir()
    modes = {}
    for app in apps:
        key = 'bin/' + app + ext
        path = stage / key
        shutil.copyfile(binaries / (app + ext), path)
        path.chmod(0o755)
        if args.strip:
            option = '-x' if platform == 'darwin' else '--strip-unneeded'
            subprocess.run([args.strip, option, path], check=True)
        if platform == 'darwin':
            subprocess.run(['codesign', '--force', '--sign', '-', '--timestamp=none', path], check=True)
            subprocess.run(['codesign', '--verify', '--strict', path], check=True)
        data = read(stage, key)
        architecture(data, target)
        # Remapped registry paths are virtual, relative to 'memory'. The
        # original working tree, account name and local caches must not ship.
        paths = data.replace(b'memory/.lab/cargo/registry/src/', b'crates/')
        for prefix in (b'/Users/', b'/home/', b'\\Users\\', b'/private/var/folders/',
                       b'.lab/cargo/', b'.lab/target/'):
            require(prefix not in paths, 'unexpected private build path in ' + key)
        contents[key] = data
        modes[key] = 0o755
        contents['bin/' + app + '.sha256'] = (digest(data) + '\n').encode()
    for key, data in contents.items():
        path = stage / key
        if key not in modes:
            path.parent.mkdir(exist_ok=True, parents=True)
            with path.open('xb') as w:
                w.write(data)
            modes[key] = 0o755 if key == 'local-server.js' else 0o644
            path.chmod(modes[key])
        require(read(stage, key) == data, 'changed staging file ' + key)
    archive = output / ('dsh-memory-' + meta['version'] + '-' + target + '.tgz')
    # Both modes write the exact same tar stream. Only the release machine
    # pays the extra CPU and memory cost of an optimal Deflate pass.
    with archive.open('xb') as raw, (
        io.BytesIO() if args.compact else gzip.GzipFile(filename='', fileobj=raw, mode='wb', mtime=0)
    ) as stream:
        with tarfile.open(mode='w|', fileobj=stream, format=tarfile.USTAR_FORMAT) as tar:
            for key in sorted(contents):
                info = tarfile.TarInfo('package/' + key)
                info.mode = modes[key]
                info.size = len(contents[key])
                tar.addfile(info, io.BytesIO(contents[key]))
        if args.compact:
            data = stream.getvalue()
            packed = compress(data, numiterations=3)
            require(gzip.decompress(packed) == data, 'compressed archive mismatch')
            raw.write(packed)
    with tarfile.open(archive, 'r:gz') as t:
        require(t.getnames() == ['package/' + k for k in sorted(contents)], 'unexpected members')
        for item in t.getmembers():
            key = item.name[len('package/'):]
            require(item.isfile() and item.mode == modes[key] and
                    t.extractfile(item).read() == contents[key], 'member mismatch ' + key)
    report = dict(hash=digest(archive.read_bytes()), files={k: digest(v) for k, v in contents.items()},
                  bytes=archive.stat().st_size, target=target)
    with (output / 'package.json').open('x') as w:
        json.dump(report, w, indent=2, sort_keys=True)
    if args.evidence:
        os.link(archive, output / 'memory3-isolated.tgz')
    print(target, report['hash'], report['bytes'], len(contents))


if __name__ == '__main__':
    main()

#!/usr/bin/env python3
"""Build a host-native DSH bundle. No access to a DSH profile is required."""
import argparse
import hashlib
import json
import os
from pathlib import Path
import platform
import shutil
import subprocess
import sys

ROOT = Path(__file__).resolve().parents[1]
NATIVE = ROOT / 'native'
TARGET = Path(os.environ.get('CARGO_TARGET_DIR', NATIVE / 'target')).resolve()
CACHE = Path(os.environ.get('CARGO_HOME', Path.home() / '.cargo')).resolve()
VERSION = json.loads((ROOT / 'package.json').read_bytes())['version']
CONFIG = {
    'darwin-x64': 'x86_64-apple-darwin',
    'darwin-arm64': 'aarch64-apple-darwin',
    'win32-x64': ('x86_64-pc-windows-msvc', 'x86_64-pc-windows-gnullvm'),
    'linux-x64': 'x86_64-unknown-linux-gnu',
}


def run(*args, cwd=ROOT, env=None):
    subprocess.run([str(t) for t in args], cwd=cwd, env=env, check=True)


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument('--offline', action='store_true')
    parser.add_argument('--compact', action='store_true', help='Use the optional zopfli compressor')
    parser.add_argument('--output', type=Path,
                        help='New directory for the unpacked test tree and .tgz')
    args = parser.parse_args()
    target = subprocess.check_output(
        ['node', '-p', 'process.platform+"-"+process.arch'], text=True).strip()
    rust = subprocess.check_output(['rustc', '-vV'], text=True)
    if target not in CONFIG or not any(
            'host: ' + t in rust for t in ([CONFIG[target]] if isinstance(CONFIG[target], str)
                                           else CONFIG[target])):
        raise SystemExit('Run with matching native Node and Rust toolchains')
    dest = (args.output or ROOT / 'dist' / target).absolute()
    if dest.exists() or dest.is_symlink():
        raise SystemExit('Select a new --output directory to preserve earlier builds')
    if (ROOT / 'client.js').exists():
        run('node', 'scripts/build-client.mjs', '--check')
    else:
        run('node', 'scripts/build-client.mjs')
    env = dict(os.environ, CARGO_TARGET_DIR=str(TARGET))
    if 'RUSTFLAGS' in env or 'CARGO_ENCODED_RUSTFLAGS' in env:
        raise SystemExit('Use a clean release environment without custom Rust flags')
    # Paths can contain spaces or non-ASCII characters. Do not embed home
    # directories or the Cargo registry location in distributed panic strings.
    env['CARGO_ENCODED_RUSTFLAGS'] = '\x1f'.join(
        '--remap-path-prefix=' + str(p) + '=' + name
        # Rust takes the last matching prefix. Keep the same logical names
        # whether Cargo lives under the source tree or outside the checkout.
        for p, name in [(ROOT, 'memory'), (CACHE, 'memory/.lab/cargo'),
                        (TARGET, 'memory/.lab/target')])
    common = ['cargo', 'build', '--profile', 'dist', '--locked']
    if args.offline:
        common.append('--offline')
    run(*common, '-p', 'memory-engine', cwd=NATIVE, env=env)
    run(*common, '--manifest-path', 'semantic/Cargo.toml', cwd=NATIVE, env=env)
    strip = None if sys.platform == 'win32' else shutil.which('strip')
    run(sys.executable, 'scripts/pack-release.py', target, TARGET / 'dist',
        dest / 'plugin', dest / 'release', *(['--strip', strip] if strip else []),
        *(['--compact'] if args.compact else []))
    files = json.loads((dest / 'release/package.json').read_bytes())
    if files['hash'] != hashlib.sha256((dest / 'release' /
            f'dsh-memory-{VERSION}-{target}.tgz').read_bytes()).hexdigest():
        raise RuntimeError('archive changed')
    print(target, VERSION, files['hash'], platform.machine())
    print('Test with node scripts/test-release.mjs', dest / 'plugin')


if __name__ == '__main__':
    main()

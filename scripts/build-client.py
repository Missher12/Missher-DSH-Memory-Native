#!/usr/bin/env python3
"""Compatibility entry for existing development and verification commands."""
import subprocess
import sys
from pathlib import Path

if __name__ == "__main__":
    sys.exit(subprocess.call(["node", str(Path(__file__).with_suffix(".mjs")), *sys.argv[1:]]))

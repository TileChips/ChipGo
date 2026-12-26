"""Run verification tests with explicit, optionally mandatory prerequisites."""
import argparse
from pathlib import Path
import shutil
import sys
import tempfile
import unittest
from environment_support import docker_unavailable_reason, pdk_unavailable_reason


def main():
    tempfile.tempdir = str(Path(tempfile.gettempdir()).resolve())
    parser = argparse.ArgumentParser()
    parser.add_argument('--require-iverilog', action='store_true')
    parser.add_argument('--require-docker', action='store_true')
    parser.add_argument('--require-pdk', action='store_true')
    args = parser.parse_args()
    missing = []
    if args.require_iverilog and not all(shutil.which(tool) for tool in ('iverilog', 'vvp')):
        missing.append('Icarus Verilog and vvp are required')
    if args.require_docker and docker_unavailable_reason():
        missing.append(docker_unavailable_reason())
    if args.require_pdk and pdk_unavailable_reason():
        missing.append(pdk_unavailable_reason())
    if missing:
        parser.error('; '.join(missing))
    suite = unittest.defaultTestLoader.discover(str(Path(__file__).parent))
    result = unittest.TextTestRunner(verbosity=2).run(suite)
    return 0 if result.wasSuccessful() else 1


if __name__ == '__main__':
    sys.exit(main())

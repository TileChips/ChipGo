"""Explicit integration prerequisites; an installed CLI alone is not readiness."""
from functools import lru_cache
from pathlib import Path
import shutil
import subprocess
import sys

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from common import LOCAL_IMAGE, PDK, PINS


@lru_cache(maxsize=1)
def docker_unavailable_reason():
    if sys.platform != 'linux':
        return 'Run Docker integration tests in Linux with /proc and Linux process groups'
    if not shutil.which('docker'):
        return 'Docker CLI is unavailable'
    try:
        info = subprocess.run(['docker', 'info', '--format', '{{.OSType}}'], capture_output=True, text=True, timeout=15)
        if info.returncode or info.stdout.strip() != 'linux':
            return 'Linux Docker daemon is unavailable'
        image = subprocess.run(['docker', 'image', 'inspect', LOCAL_IMAGE], capture_output=True, timeout=15)
        if image.returncode:
            return 'Pinned ORFS image is not installed'
    except (OSError, subprocess.SubprocessError) as error:
        return 'Docker readiness probe failed: ' + type(error).__name__
    return ''


def pdk_unavailable_reason():
    reason = docker_unavailable_reason()
    if reason:
        return reason
    try:
        assets = [PDK / PINS['liberty'], PDK / PINS['drc_deck']]
        probe = subprocess.run(['docker', 'run', '--rm', '--pull=never', '--network', 'none', '--entrypoint', 'sh', LOCAL_IMAGE,
                                '-c', 'test -s "$1" && test -s "$2"', 'probe', *map(str, assets)],
                               capture_output=True, timeout=30)
    except (OSError, subprocess.SubprocessError) as error:
        return 'Nangate45 asset probe failed: ' + type(error).__name__
    return '' if probe.returncode == 0 else 'Pinned Nangate45 Liberty or FreePDK45 DRC deck is unavailable'

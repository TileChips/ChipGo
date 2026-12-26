"""Existing tools import engine from the original workspace marker."""
from pathlib import Path
import subprocess
import sys
import unittest


class WorkspaceEntryTests(unittest.TestCase):
    def test_import_from_workspace_marker(self):
        root = Path(__file__).resolve().parents[3]
        subprocess.run(
            [
                sys.executable, '-B', '-c',
                'from engine import Engine, STAGES, PHYSICAL_STAGES; '
                'from tool_runtime import HERE; '
                'assert Engine.__name__ == "Engine" and STAGES and PHYSICAL_STAGES; '
                'assert HERE.name == "chipgo_engine"',
            ],
            cwd=root / 'desktop' / 'eda',
            check=True,
        )

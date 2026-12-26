"""Compatibility entry point for existing EDA_WORKSPACE paths."""
from pathlib import Path
import runpy
import sys

_source = Path(__file__).resolve().parents[2] / 'engine' / 'chipgo_engine'
sys.path.insert(0, str(_source))
_module = runpy.run_path(str(_source / 'engine.py'))
Engine = _module['Engine']
STAGES = _module['STAGES']
PHYSICAL_STAGES = _module['PHYSICAL_STAGES']

"""Physical stage order pinned in the execution snapshot."""

import json
from pathlib import Path

DEFINITION = json.loads(Path(__file__).with_name('flow-stages.json').read_text())
STAGES = tuple(DEFINITION['stages'])
LEGACY = ('synthesis', 'floorplan', 'placement', 'route', 'extracted_sta', 'signoff')


def stages(engine):
    return STAGES if getattr(engine, 'flow_schema', 1) == DEFINITION['schema'] else LEGACY

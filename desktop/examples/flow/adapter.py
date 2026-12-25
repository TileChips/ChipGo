"""Executable interface fixture. Files carry test data, not physical design results."""

import hashlib
import json
import sys
from pathlib import Path

if sys.argv[1] == '--version':
    print('fixture-1')
    sys.exit(0)
request = json.loads(Path(sys.argv[1]).read_text())
root = Path(request['outputDir'])
artifacts = {}
for role in request['outputs']:
    file = root / (role + '.fixture')
    file.write_text(json.dumps({'test': True, 'role': role, 'producer': request['adapter']}))
    artifacts[role] = file.name
report = {'artifacts': artifacts, 'metrics': []}
if request['stage'] == 'verify':
    report['artifactHashes'] = request['artifactHashes']
    inputs = Path(request['inputDir'])
    config = json.loads((inputs / 'config.json').read_text())
    requirements = json.loads((inputs / 'task-requirements.json').read_text())['requirements']
    report['inputManifestSha256'] = hashlib.sha256(Path(request['inputManifest']).read_bytes()).hexdigest()
    report['verifiedDesign'] = dict(
        top=config['DESIGN_NAME'],
        clock=config['CLOCK_PORT'],
        periodNs=config['CLOCK_PERIOD'],
        sdc=requirements['sdc'],
    )
    (root / 'fixture-check.log').write_text('simulated measurements')
    report['checks'] = {
        k: {
            'passed': True,
            'report': 'fixture-check.log',
            'sha256': hashlib.sha256((root / 'fixture-check.log').read_bytes()).hexdigest(),
            'violations': 0,
            'slackNs': {'typical': 1.0},
        }
        for k in ('setup', 'hold', 'electrical', 'antenna', 'drc', 'lvs')
    }
(root / 'result.json').write_text(json.dumps(report))

"""Select a registered transport and inspect its preflight or checkpoint evidence."""

import json
import sys
from pathlib import Path

from adapter_evidence import artifact
from flow_contract import STAGES
from script_adapter import ScriptFlow
from tool_runtime import read, save, sha


def script_adapter(profile):
    if profile.get('runtime') == 'ssh':
        from ssh_flow import SSHFlow
        return SSHFlow(profile)
    return ScriptFlow(profile)


if __name__ == '__main__':
    if len(sys.argv) == 5 and sys.argv[1] == '--checkpoints':
        job = Path(sys.argv[2]).resolve(strict=True)
        manifest = read(job / 'manifest.json')
        adapter = script_adapter(manifest['flowProfile'])
        attempt = job / f'attempt-{int(sys.argv[3]):02d}'
        selected = sys.argv[4]
        candidates = list(reversed(STAGES[: STAGES.index(selected) + 1]))
        outcomes = {}
        from tempfile import TemporaryDirectory

        with TemporaryDirectory(prefix='checkpoint-inspection-') as temp:
            inspected = adapter.preflight(Path(temp), 90)
        for field in ('versions', 'files', 'technology'):
            if inspected.get(field) != manifest['tool_identity'].get(field):
                print(
                    json.dumps(
                        {
                            'latest': None,
                            'invalid': {selected: 'Changed checkpoint producer or technology: ' + field},
                        }
                    )
                )
                raise SystemExit(0)
        for stage in candidates:
            receipt = attempt / 'checkpoints' / (stage + '.json')
            if not receipt.exists():
                continue
            try:
                sealed = read(receipt)
                if sealed['toolIdentity'] != manifest['tool_identity'] or sealed['inputLock'] != sha(
                    attempt / 'input-lock.json'
                ):
                    raise ValueError('Checkpoint identity changed')
                for phase, digest in sealed['completedReceipts'].items():
                    if sha(artifact(attempt, phase + '-execution.json')) != digest:
                        raise ValueError('Stage receipt changed: ' + phase)
                adapter.validate_checkpoint(attempt, sealed['artifacts'])
                print(json.dumps({'latest': stage, 'invalid': outcomes}))
                break
            except (FileNotFoundError, ValueError) as error:
                outcomes[stage] = str(error)
        else:
            print(json.dumps({'latest': None, 'invalid': outcomes}))
        raise SystemExit(0)
    if len(sys.argv) != 3 or sys.argv[1] != '--preflight':
        raise SystemExit('Expected --preflight <frozen-profile.json>')
    profile_file = Path(sys.argv[2]).resolve(strict=True)
    try:
        identity = script_adapter(read(profile_file)).preflight(profile_file.parent, 90)
        save(profile_file.parent / 'identity.json', identity)
    except (OSError, TypeError, KeyError, ValueError) as error:
        raise SystemExit(str(error))

"""Controller context and input policy shared across physical tool providers."""
import json
import math
import os
import shutil
import sys
from contextlib import contextmanager
from contextvars import ContextVar
from pathlib import Path
from uuid import uuid4

from tool_runtime import HERE, publish_path, read

ACTION_PROVENANCE = ContextVar('eda_action_provenance', default={})
ROOT = Path(json.loads((HERE/'execution-root.json').read_text())['workspace']) if (HERE/'execution-root.json').is_file() else HERE.parent.parent
RUNTIME = ROOT/'desktop/eda/.runtime'


def discard_rejected_admission(job, owner, *, mirror_id=None):
    """Withdraw only our unpublished input staging. The supervisor keeps the error receipt."""
    if owner is None:
        return
    staging = {'admitted-input', 'manifest.json'}
    if mirror_id is not None:
        staging.update(('ssh-resume.json', 'ssh-status.json', 'ssh-transfer.json',
                        'ssh-artifacts.json', 'ssh-host-usage.json'))

    def unpublished(folder):
        if not os.path.samestat(owner, folder.lstat()):
            return False
        for entry in folder.iterdir():
            if entry.is_symlink() or entry.name not in staging:
                return False
            if entry.name == 'ssh-resume.json':
                record = read(entry)
                if not isinstance(record, dict) or record.get('inputId') != mirror_id or 'pending' in record:
                    return False
        return True

    try:
        if not unpublished(job):
            return
        # A control file, an already published attempt or any other evidence
        # disqualifies the directory, including one arriving during the rename.
        withdrawn = job.with_name('.rejected-'+uuid4().hex)
        publish_path(job, withdrawn)
        if unpublished(withdrawn):
            shutil.rmtree(withdrawn)
        elif not job.exists():
            publish_path(withdrawn, job)
    except (OSError, ValueError) as error:
        print(f'Admission staging cleanup failed: {error}', file=sys.stderr)


def observation(value):
    """JSON-safe observation only. Raw tool reports remain byte-for-byte intact."""
    if isinstance(value,float) and not math.isfinite(value): return str(value)
    if isinstance(value,dict): return {k:observation(v) for k,v in value.items()}
    if isinstance(value,list): return [observation(v) for v in value]
    return value


@contextmanager
def capture_stage_commands(file):
    if file is None:
        yield
        return
    key = 'CHIPGO_STAGE_COMMAND_LOG'
    previous = os.environ.get(key)
    os.environ[key] = str(file)
    try:
        yield
    finally:
        if previous is None:
            os.environ.pop(key, None)
        else:
            os.environ[key] = previous


def effective_timeout(contract, requested=None):
    declared = (contract or {}).get('timeout', 300)
    if requested is None:
        return declared
    if type(requested) is not int or not 300 <= requested <= 14400:
        raise ValueError('Functional timeout must be an integer from 300 to 14400 seconds')
    return max(declared, requested)


PHYSICAL_POLICY = 'physical-signoff'


def physical_only(directory):
    for name in ('task-requirements.json', 'implementation-policy.json'):
        file = directory / name
        if file.is_file():
            policy = read(file).get('verificationPolicy')
            if policy is not None:
                return policy == PHYSICAL_POLICY
    return False

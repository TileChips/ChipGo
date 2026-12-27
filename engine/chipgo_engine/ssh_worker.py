"""User-mode Linux worker for a frozen ChipGO run. Requests arrive on SSH stdin."""

import fcntl
import json
import os
import re
import shutil
import subprocess
import sys
import tarfile
import tempfile
import time
from pathlib import Path
from types import SimpleNamespace

from tool_runtime import copy_verified, manifest_path, read, save, sha
from script_adapter import ScriptFlow, artifact, checkpoint_handoff
from resources import host_counters


def identifier(value):
    if not isinstance(value, str) or not re.fullmatch('[a-f0-9]{32}', value):
        raise ValueError('Invalid remote job identity')
    return value


def install_inputs(base, work, request):
    expected = request['lock']

    def verify(directory):
        lock = directory / 'input-lock.json'
        if sha(lock) != expected:
            raise ValueError('Input manifest hash mismatch')
        for name, digest in read(lock).items():
            if sha(artifact(directory / 'input', name, allow_empty=True)) != digest:
                raise ValueError('Frozen input changed: ' + name)

    if work.exists():
        verify(work)
        return
    archive = artifact(base, request['archive'])
    if sha(archive) != request['archiveHash']:
        raise ValueError('Input transfer hash mismatch')
    with tempfile.TemporaryDirectory(dir=base) as temp:
        staged = Path(temp) / 'attempt'
        staged.mkdir()
        with tarfile.open(archive, 'r:') as stream:
            for member in stream:
                name = Path(member.name)
                if (
                    not member.isfile()
                    or name.is_absolute()
                    or '..' in name.parts
                    or not (name == Path('input-lock.json') or name.parts[0] == 'input')
                ):
                    raise ValueError('Invalid input archive entry')
                dest = staged / name
                dest.parent.mkdir(parents=True, exist_ok=True)
                with dest.open('xb') as out, stream.extractfile(member) as src:
                    shutil.copyfileobj(src, out)
        verify(staged)
        if request.get('donor'):
            donor = base.parent / identifier(request['donor'])
            donor_work = attempt_path(donor, request['donorAttempt'])
            for row in request['handoffs'].values():
                src = checkpoint_handoff(donor_work, row['path'])
                copy_verified(src, manifest_path(staged, row['path']), row['sha256'])
        staged.rename(work)
    archive.unlink(missing_ok=True)


def attempt_path(base, ordinal):
    if type(ordinal) is not int or ordinal < 1:
        raise ValueError('Invalid attempt')
    return base / f'attempt-{ordinal:02d}'


def downloads(work, execution, report, request):
    files = {}

    def add(name, expected=None):
        file = artifact(work, name, allow_empty=True)
        digest = sha(file)
        if expected and digest != expected:
            raise ValueError('Remote evidence hash mismatch: ' + name)
        files[name] = {'sha256': digest, 'bytes': file.stat().st_size}

    step = execution['directory']
    for file in (work / step).iterdir():
        if file.is_file() and (
            file.name in ('execution.json', 'tool.log', 'result.json', 'memory-inputs.json')
            or file.name == request['adapter'] + '-preflight.json'
            or file.name == request['adapter'] + '-preflight.log'
            or file.name in (request['adapter']+'-licenseProbe.log', request['adapter']+'-licenseProbe.json')
        ):
            add(file.relative_to(work).as_posix())
    for row in (execution.get('diagnostic') or {}).get('files', []):
        add(row['path'], row['sha256'])
    for row in execution.get('observationReports', []):
        add(row['path'], row['sha256'])
    for key in ('layoutView','postprocess'):
        if key in execution:
            row = execution[key]
            add(row['path'], row['sha256'])
    for metric in execution.get('metrics', []):
        add(metric['report'], metric['sha256'])
    if request['stage'] == 'verify' and not execution['returncode']:
        for item in report.get('checks', {}).values():
            if not isinstance(item, dict) or not item.get('report'):
                continue
            raw = artifact(work / step, item['report'])
            add(raw.relative_to(work).as_posix(), item.get('sha256'))
        if report.get('evidenceSchema') == 1:
            from signoff_protocol import MAX_OBSERVATIONS

            observations = report.get('observations')
            if not isinstance(observations, list) or len(observations) > MAX_OBSERVATIONS:
                raise ValueError('Invalid number of signoff observations')
            for row in observations:
                source = artifact(work / step, row['report'])
                name = source.relative_to(work).as_posix()
                if name not in files:
                    add(name, row['sha256'])
                elif files[name]['sha256'] != row['sha256']:
                    raise ValueError('Conflicting signoff observation source hash: ' + name)
        for role, row in request['handoffs'].items():
            raw = artifact(work, row['path'])
            if sha(raw) != row['sha256']:
                raise ValueError('Remote delivery changed: ' + role)
            if role in request['deliveryRoles']:
                add(row['path'], row['sha256'])
    return files


def execute_job(job):
    req = read(job / 'request.json')
    base = job.parent.parent
    work = attempt_path(base, req['attempt'])
    profile = read(base / 'profile.json')
    adapter = ScriptFlow(profile)
    started = time.time()
    try:
        os.environ['EDA_CANCEL_FILE'] = str(job / 'cancel')
        os.environ['CHIPGO_REMOTE_PROCESS_GROUP'] = '1'
        os.environ.pop('CHIPGO_TASK_COST', None)
        # The monitor holding runner.lock owns this process group until completion.
        if (job / 'cancel').exists():
            raise InterruptedError('Remote cancellation confirmed')
        if time.time() >= req['deadline']:
            raise TimeoutError('Remote stage deadline expired')
        execution, report = adapter.invoke(
            SimpleNamespace(job=base, work=work),
            req['stage'],
            req['adapter'],
            req['index'],
            req['handoffs'],
            time.monotonic() + max(0, req['deadline'] - time.time()),
            probe_parameters=req.get('probeParameters'),
        )
        execution['directory'] = 'steps/' + req['stage'] + '/' + str(req['index']) + '-' + req['adapter']
        files = downloads(work, execution, report, req)
        result = {'execution': execution, 'files': files}
    except Exception as error:  # noqa: BLE001 - preserve failures in the SSH protocol receipt
        cancelled = (job / 'cancel').exists()
        timed_out = time.time() >= req['deadline']
        result = {
            'execution': {
                'adapter': req['adapter'],
                'stage': req['stage'],
                'returncode': 125 if cancelled else 124 if timed_out else 1,
                'failure_category': 'cancelled'
                if cancelled
                else 'timeout'
                if timed_out
                else 'remote_evidence',
                'error': str(error),
            },
            'files': {},
        }
        directory = work / 'steps' / req['stage'] / (str(req['index']) + '-' + req['adapter'])
        if directory.is_dir():
            from adapter_evidence import diagnose

            diagnostic = diagnose(work, directory, profile['adapters'][req['adapter']], req['stage'])
            result['execution']['diagnostic'] = diagnostic
            result['files'].update(
                {
                    row['path']: {'sha256': row['sha256'], 'bytes': (work / row['path']).stat().st_size}
                    for row in diagnostic['files']
                }
            )
            if result['execution']['failure_category'] == 'remote_evidence':
                for category in (
                    'probe_timeout',
                    'license_unavailable',
                    'tool_version_mismatch',
                    'probe_command_failed',
                ):
                    if category in str(error):
                        result['execution']['failure_category'] = category
                        break
            for name in (
                'tool.log',
                'postprocess.log',
                req['adapter'] + '-preflight.log',
                req['adapter'] + '-preflight.json',
                req['adapter'] + '-licenseProbe.log',
                req['adapter'] + '-licenseProbe.json',
                'execution.json',
            ):
                p = directory / name
                if p.is_file() and not p.is_symlink():
                    result['files'][p.relative_to(work).as_posix()] = {
                        'bytes': p.stat().st_size,
                        'sha256': sha(p),
                    }
    execution = result['execution']
    execution['budget'] = req.get('budget')
    if execution.get('returncode') == 124 and req.get('budget'):
        execution['terminationLimit'] = req['budget']['limitingConstraint']
    result.update(jobId=req['jobId'], seconds=time.time() - started)
    save(job / 'result.json', result)


def dispatch(req):
    base = Path(req['root']) / 'runs' / identifier(req['owner'])
    base.mkdir(parents=True, exist_ok=True, mode=0o700)
    op = req['op']
    if op == 'preflight':
        profile = req['profile']
        file = base / 'profile.json'
        if file.exists() and read(file) != profile:
            raise ValueError('Frozen remote profile changed')
        save(file, profile)
        try:
            identity = ScriptFlow(profile).preflight(base, req['timeout'])
        except (OSError, ValueError) as error:
            file = base / 'admission-probe.json'
            return {'preflightError': str(error), 'admissionProbe': read(file) if file.exists() else None}
        manifest = base / 'manifest.json'
        if manifest.is_file() and read(manifest)['tool_identity'] != identity:
            raise ValueError('Frozen remote tool or technology identity changed')
        save(manifest, {'tool_identity': identity})
        return {**identity, 'admissionProbe': read(base/'admission-probe.json'), 'serverEpoch': time.time()}
    if not (base / 'manifest.json').is_file():
        raise ValueError('Remote run registration missing')
    if op == 'check-handoffs':
        work = attempt_path(base, req['attempt'])
        for role, row in req['handoffs'].items():
            if sha(checkpoint_handoff(work, row['path'])) != row['sha256']:
                raise ValueError('Checkpoint artifact changed: ' + role + ' ' + row['path'])
        return {'verified': True}
    if op == 'upload-info':
        filename = req['archive']
        if not re.fullmatch(r'upload-[0-9a-f]{32}\.tar', filename):
            raise ValueError('Invalid input transfer')
        part = base / filename
        work = attempt_path(base, req['attempt'])
        return {
            'installed': work.exists(),
            'bytes': part.stat().st_size if part.is_file() else 0,
        }
    if op == 'inputs':
        install_inputs(base, attempt_path(base, req['attempt']), req)
        return {'ready': True}
    job = base / 'jobs' / identifier(req['jobId'])
    job.mkdir(parents=True, exist_ok=True, mode=0o700)
    with (job / 'dispatch.lock').open('a+b') as guard:
        fcntl.flock(guard, fcntl.LOCK_EX)
        if op == 'cancel':
            (job / 'cancel').touch()
        if (job / 'result.json').exists():
            return {'state': 'finished', 'result': read(job / 'result.json')}
        file = job / 'request.json'
        if file.exists() and op == 'submit' and read(file) != req:
            raise ValueError('Remote job ID reused with different inputs')
        with (job / 'runner.lock').open('a+b') as runner:
            try:
                fcntl.flock(runner, fcntl.LOCK_EX | fcntl.LOCK_NB)
            except BlockingIOError:
                return {'state': 'running','hostCounters':host_counters()}
            if (job / 'result.json').exists():
                return {'state': 'finished', 'result': read(job / 'result.json')}
            if file.exists():
                return {
                    'state': 'unknown',
                    'error': 'Remote supervisor exited without a receipt',
                }
            if op == 'cancel':
                if req.get('acknowledged'):
                    return {
                        'state': 'unknown',
                        'error': 'Acknowledged job missing on server',
                    }
                return {'state': 'cancelled'}
            if op == 'status':
                return {'state': 'absent'}
            if op != 'submit':
                raise ValueError('Unknown remote action')
            if (job / 'cancel').exists():
                return {'state': 'cancelled'}
            save(file, req)
            with (job / 'worker.log').open('ab') as log:
                subprocess.Popen(
                    [sys.executable, __file__, '--work', str(job)],
                    stdin=subprocess.DEVNULL,
                    stdout=log,
                    stderr=log,
                    start_new_session=True,
                    pass_fds=(runner.fileno(),),
                )
            return {'state': 'running','hostCounters':host_counters()}


if __name__ == '__main__':
    os.umask(0o077)
    if sys.argv[1:2] == ['--work']:
        execute_job(Path(sys.argv[2]))
    else:
        try:
            print(
                json.dumps(
                    {'ok': True, 'value': dispatch(json.load(sys.stdin))},
                    allow_nan=False,
                )
            )
        except Exception as error:  # noqa: BLE001 - preserve failures in the SSH protocol receipt
            print(json.dumps({'ok': False, 'error': str(error)}))

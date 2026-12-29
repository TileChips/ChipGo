"""Run the ordinary ORFS bridge behind a private, durable SSH request queue."""

import hashlib
import json
import os
from pathlib import Path
import re
import shutil
import subprocess
import sys
import tarfile
import tempfile
import time
from resources import host_counters
from orfs_ssh_artifacts import catalog, get_artifact, select_outputs, toolchain_outputs


def save(path, value):
    with tempfile.NamedTemporaryFile(mode='w', encoding='utf-8', dir=path.parent, delete=False) as stream:
        json.dump(value, stream, ensure_ascii=False)
        tmp = Path(stream.name)
    tmp.replace(path)


def load(path):
    return json.loads(path.read_text(encoding='utf-8'))


def sha(file):
    digest = hashlib.sha256()
    with file.open('rb') as stream:
        for chunk in iter(lambda: stream.read(1024 * 1024), b''):
            digest.update(chunk)
    return digest.hexdigest()


def identifier(value):
    if not re.fullmatch(r'[a-zA-Z0-9_-]{1,80}', value):
        raise ValueError('Invalid SSH job identifier')
    return value


def unpack(archive, destination, digest):
    if sha(archive) != digest:
        raise ValueError('SSH upload does not match its SHA-256')
    with tempfile.TemporaryDirectory(dir=destination.parent) as tmp:
        staged = Path(tmp)
        with tarfile.open(archive) as data:
            for entry in data:
                parts = entry.name.split('/')
                if not entry.isfile() or any(p in ('', '.', '..') for p in parts) or '\\' in entry.name:
                    raise ValueError('Unexpected entry in SSH upload')
                target = staged.joinpath(*parts)
                target.parent.mkdir(parents=True, exist_ok=True)
                with data.extractfile(entry) as source, target.open('xb') as output:
                    shutil.copyfileobj(source, output)
        if not destination.exists():
            staged.rename(destination)
    archive.unlink()


def paths(root, tag):
    return root/'orfs-transport'/tag, root/'desktop/eda/.runtime/runs'/tag


def environment(root, profile):
    env = {**os.environ, 'CHIPGO_ORFS_PROFILE':identifier(profile), 'PYTHONUNBUFFERED':'1'}
    env['CHIPGO_SSH_PARALLEL'] = '1'
    resource_variables = {
        'maxCpus': ('EDA_BUILD_JOBS', 1),
        'reservedMemoryMiB': ('CHIPGO_EDA_RESERVE_MIB', 1024),
    }
    try:
        limits = load(root/'resource-policy.json')
    except FileNotFoundError:
        limits = {}
    if not isinstance(limits, dict) or limits.keys() - resource_variables.keys():
        raise ValueError('Invalid SSH resource policy: use maxCpus and reservedMemoryMiB')
    for key, value in limits.items():
        variable, minimum = resource_variables[key]
        if type(value) is not int or value < minimum:
            raise ValueError(f'Invalid SSH resource policy: {key} must be an integer of at least {minimum}')
        env[variable] = str(value)
    scratch = root/'tmp'
    scratch.mkdir(exist_ok=True)
    env['TMPDIR'] = str(scratch)
    if os.name == 'posix' and os.getuid():
        env['CHIPGO_DOCKER_USER'] = f'{os.getuid()}:{os.getgid()}'
    return env


def daemon(root, tag, profile):
    queue, job = paths(root, tag)
    env = environment(root, profile)
    with (queue/'bridge.log').open('ab') as log, subprocess.Popen(
        [sys.executable, '-X', 'utf8', str(Path(__file__).with_name('harness_bridge.py'))],
        stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=log, text=True, encoding='utf-8',
        cwd=root, env=env,
    ) as bridge:
        try:
            last = time.monotonic()
            while bridge.poll() is None:
                requests = sorted((queue/'requests').glob('*.json'))
                current = next((p for p in requests if not (queue/'responses'/p.name).exists()), None)
                if not current:
                    if (queue/'cancel').is_file() or time.monotonic() - last > 86400:
                        break
                    time.sleep(.25)
                    continue
                request = load(current)
                bridge.stdin.write(json.dumps(request, ensure_ascii=False) + '\n')
                bridge.stdin.flush()
                response = bridge.stdout.readline()
                if not response:
                    break
                save(queue/'responses'/current.name, json.loads(response))
                last = time.monotonic()
                if request['action'] in ('close', 'park'):
                    break
        finally:
            bridge.stdin.close()
            try:
                bridge.wait(timeout=45)
            except subprocess.TimeoutExpired:
                bridge.terminate()
                bridge.wait(timeout=30)
            save(queue/'stopped.json', {'exitCode':bridge.returncode})


def live_progress(job, previous):
    """Small changed receipts and a bounded tail. Never walk the artifact tree."""
    attempts = [p for p in job.glob('attempt-*') if re.fullmatch(r'attempt-\d+',p.name) and not p.is_symlink()]
    if not attempts:
        return {}
    work = max(attempts,key=lambda p:int(p.name[8:]))
    logs = work/'implementation/logs'
    records = [*work.glob('*-progress.json'), *work.glob('*-execution.json'),
               *logs.glob('*/*/base/*.json')]
    tails = [*logs.glob('*/*/base/*.log'), *work.glob('*.log'), *work.glob('verification-*/*.log')]
    cursor, changes = {}, {}
    budget = 32*1024
    def safe_file(file):
        return file.resolve() == file and file.is_file()
    for file in sorted(filter(safe_file, records),key=lambda p:p.stat().st_mtime_ns,reverse=True):
        stat = file.stat()
        name = file.relative_to(job).as_posix()
        stamp = f'{stat.st_mtime_ns}:{stat.st_size}'
        if previous.get(name) == stamp:
            cursor[name] = stamp
        elif 0 < stat.st_size <= min(budget,16384):
            try:
                raw = file.read_bytes()
                if len(raw) > min(budget,16384):
                    continue
                value = raw.decode('utf8')
                json.loads(value)
                changes[name] = value
            except (ValueError,OSError):
                continue
            budget -= len(raw)
            cursor[name] = stamp
    results = work/'implementation/results'
    outputs = {file.name:file.stat().st_mtime_ns//1_000_000 for file in results.glob('*/*/base/*')
               if re.fullmatch(r'[1-6]_[\w.-]+\.(?:odb|rtlil|v|spef|gds)',file.name)
               and safe_file(file) and file.stat().st_size}
    if outputs:
        name = work.name+'/ssh-stage-outputs.json'
        stamp = hashlib.sha256(json.dumps(outputs,sort_keys=True).encode()).hexdigest()
        cursor[name] = stamp
        if previous.get(name) != stamp:
            changes[name] = json.dumps(outputs)
    views = {}
    for stage in ('floorplan','placement','cts','route'):
        file = work/f'ssh-layout-{stage}.json.gz'
        if not safe_file(file):
            continue
        stat = file.stat()
        if not 0 < stat.st_size <= 512*1024:
            continue
        relative = file.relative_to(job).as_posix()
        stamp = f'{stat.st_mtime_ns}:{stat.st_size}'
        cursor[relative] = stamp
        if previous.get(relative) != stamp:
            views[relative] = {'stamp':stamp,'bytes':stat.st_size,'sha256':sha(file)}
    latest = max((p for p in tails if safe_file(p) and p.stat().st_size and not p.name.startswith('layout-')),
                 key=lambda p:p.stat().st_mtime_ns,default=None)
    tail = None
    if latest:
        stat = latest.stat()
        stamp = f'{latest.relative_to(job).as_posix()}:{stat.st_mtime_ns}:{stat.st_size}'
        cursor['log'] = stamp
        if previous.get('log') != stamp:
            with latest.open('rb') as stream:
                stream.seek(max(0,stat.st_size-2048))
                value = stream.read(2048).decode('utf8','replace')
            tail = {'source':latest.relative_to(work).as_posix(),'text':value}
    return {'attempt':work.name,'files':changes,'views':views,'tail':tail,'cursor':cursor}


def progress_delta(job, queue, token):
    file = queue/'live-cursor.json'
    try:
        previous = load(file) if file.is_file() else {}
        progress = live_progress(job,previous.get('cursor',{}) if token == previous.get('token') else {})
        cursor = progress.pop('cursor',{})
        digest = hashlib.sha256(json.dumps(cursor,sort_keys=True).encode()).hexdigest()
        if digest != previous.get('token'):
            save(file,{'token':digest,'cursor':cursor})
        return {**progress,'cursor':digest}
    except (OSError,ValueError):
        # Optional telemetry may rotate while being sampled.
        return {}


def checkpoint_view(root, job, attempt, stage, profile):
    from layout_view import STAGE_ODB
    from file_lock import exclusive_lock

    if not isinstance(attempt, str) or not re.fullmatch(r'attempt-[1-9]\d*|attempt-0[1-9]',attempt) or stage not in STAGE_ODB:
        raise ValueError('Invalid layout checkpoint')
    work = job/attempt
    if not work.is_dir() or work.resolve() != work:
        raise ValueError('Layout checkpoint attempt is unavailable')

    here = Path(__file__).parent
    result = subprocess.run(
        [sys.executable, str(here/'layout_view.py'), str(job), attempt, stage, 'full'],
        env=environment(root, profile), capture_output=True, text=True, timeout=1900,
    )
    detail = json.loads(result.stdout.splitlines()[-1])
    if not detail.get('ok'):
        raise ValueError(detail['error'])
    directory = detail['directory']
    source = work/directory
    bundle = work/('.'+directory+'.tar')
    with exclusive_lock(work/('.'+directory+'.lock')):
        if not bundle.is_file():
            with tempfile.NamedTemporaryFile(dir=work, delete=False) as stream:
                staged = Path(stream.name)
            try:
                with tarfile.open(staged,'w') as archive:
                    for file in sorted(source.iterdir()):
                        if file.is_symlink() or not file.is_file() or not re.fullmatch(r'(?:summary|(?:nets|instances|names)-\d+)\.json',file.name):
                            raise ValueError('Unexpected checkpoint view file')
                        archive.add(file,arcname=file.name,recursive=False)
                staged.replace(bundle)
            finally:
                staged.unlink(missing_ok=True)
    stat = (work/detail['geometry']).stat()
    stamp = f'{stat.st_mtime_ns}:{stat.st_size}'
    if detail['checkpointStamp'] != stamp:
        raise ValueError('Layout checkpoint changed. Retry after the stage completes.')
    return dict(detail=detail, checkpointStamp=stamp,
                bundle=bundle.relative_to(job).as_posix(), bytes=bundle.stat().st_size, sha256=sha(bundle))


def request(root, spec):
    import fcntl

    op = spec['op']
    if op in ('probe', 'pin', 'config', 'workload'):
        env = environment(root, spec['profile'])
        here = Path(__file__).parent
        workload_timeout = spec.get('workload_timeout',300)
        if type(workload_timeout) is not int or not 30 <= workload_timeout <= 86400:
            raise ValueError('Invalid workload timeout')
        with tempfile.TemporaryDirectory(dir=root) as tmp:
            if op in ('config','workload'):
                input_dir = Path(tmp)/'input'
                unpack(root/'incoming'/identifier(spec['upload']), input_dir, spec['digest'])
                command = ([str(here/'workload_power.py'), str(input_dir), str(workload_timeout)] if op == 'workload' else
                           [str(here/'config_probe.py'), str(input_dir/'config.json'), '--memory'])
            elif op == 'pin':
                command = [str(here/'library_bindings.py'), spec['cell'], spec['pin']]
            else:
                command = [str(here/'doctor.py'), '--managed-setup']
            result = subprocess.run([sys.executable,*command], env=env, capture_output=True, text=True,
                                    timeout={'config':140,'workload':2*workload_timeout+30,'probe':180}.get(op, 95))
        if result.returncode:
            raise ValueError((result.stdout + result.stderr)[-3000:])
        if op == 'config':
            return json.loads(next(line[16:] for line in result.stdout.splitlines() if line.startswith('EDA_CONFIG_JSON=')))
        return json.loads(result.stdout)
    tag = identifier(spec['tag'])
    queue, job = paths(root, tag)
    queue.mkdir(parents=True, exist_ok=True)
    if op == 'admit':
        with (queue/'admission.lock').open('a') as lock:
            fcntl.flock(lock, fcntl.LOCK_EX)
            admitted = queue/'admitted'
            if not admitted.exists():
                unpack(root/'incoming'/identifier(spec['upload']), admitted, spec['digest'])
            elif load(admitted/'identity.json')['uploadId'] != spec['uploadId']:
                raise ValueError('SSH frozen input differs from the admitted run')
            else:
                (root/'incoming'/identifier(spec['upload'])).unlink(missing_ok=True)
        return True
    if op == 'cancel':
        (queue/'cancel').touch()
        if job.is_dir():
            save(job/'desktop-control.json', {'action':'cancel'})
        return {'stopped':(queue/'stopped.json').is_file() or not (queue/'pid.json').exists()}
    if op == 'files':
        cost = spec.get('cost')
        project = spec.get('project')
        index = catalog(job)
        revision = hashlib.sha256(json.dumps(index).encode()).hexdigest()
        return {'run':select_outputs(job, spec.get('known', {})),
                'cost':select_outputs(root/'orfs-cost'/identifier(cost), spec.get('knownCost', {}), cost=True) if cost else {},
                'project':select_outputs(queue/'admitted/project/.chipgo/runs'/identifier(project),
                                         spec.get('knownProject', {}), project=True) if project else {},
                'toolchain':toolchain_outputs(job, spec.get('knownTools', {})),
                'catalog':{'revision':revision,'files':index} if revision != spec.get('catalogRevision') else None}
    if op == 'checkpoint-view':
        return checkpoint_view(root,job,spec['attempt'],spec['stage'],spec['profile'])
    if op == 'artifact':
        record = get_artifact(job, spec['path'])
        manifest = load(job/'manifest.json')
        identity = manifest.get('tool_identity', {})
        record['version'] = '|'.join(str(identity.get(k) or '') for k in ('image_id', 'platform'))
        return record
    if op == 'catalog':
        return catalog(job)
    if op == 'seed-cost':
        directory = root/'orfs-cost'/identifier(spec['cost'])
        directory.mkdir(parents=True, exist_ok=True)
        with tempfile.TemporaryDirectory(dir=root) as tmp:
            incoming = Path(tmp)/'cost'
            unpack(root/'incoming'/identifier(spec['upload']), incoming, spec['digest'])
            with (directory/'eda.lock').open('a') as lock:
                fcntl.flock(lock, fcntl.LOCK_EX)
                for file in incoming.iterdir():
                    if not re.fullmatch(r'(action|eda)-[a-zA-Z0-9_-]+\.json', file.name):
                        raise ValueError('Invalid cost receipt name')
                    target = directory/file.name
                    if not target.exists():
                        file.replace(target)
        return True
    if op in ('submit', 'poll'):
        key = identifier(spec['key'])
        receipt = queue/'responses'/(key+'.json')
        pending = queue/'requests'/(key+'.json')
        if receipt.is_file():
            return {'receipt':load(receipt), 'progress':progress_delta(job,queue,spec.get('cursor'))}
        if op == 'submit':
            with (queue/'dispatch.lock').open('a') as lock:
                fcntl.flock(lock, fcntl.LOCK_EX)
                queue.joinpath('requests').mkdir(exist_ok=True)
                queue.joinpath('responses').mkdir(exist_ok=True)
                if pending.is_file():
                    if load(pending) != spec['request']:
                        raise ValueError('SSH request key already belongs to another action')
                else:
                    save(pending, spec['request'])
                pid_file = queue/'pid.json'
                restart = spec['request']['action'] == 'restore' and (queue/'stopped.json').is_file()
                if not pid_file.is_file() or restart:
                    queue.joinpath('stopped.json').unlink(missing_ok=True)
                    worker = subprocess.Popen(
                        [sys.executable, __file__, '--serve', str(root), tag, identifier(spec['profile'])],
                        stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
                        start_new_session=True, cwd=root,
                    )
                    save(pid_file, {'pid':worker.pid})
        status = job/'desktop-status.json'
        return {'stopped':(queue/'stopped.json').is_file(), 'queued':pending.is_file(),
                'progress':progress_delta(job,queue,spec.get('cursor')), 'hostCounters':host_counters(),
                'status':load(status) if status.is_file() else None}
    raise ValueError('Unknown ORFS SSH operation')


if __name__ == '__main__':
    os.umask(0o077)
    if sys.argv[1] == '--serve':
        daemon(Path(sys.argv[2]), *sys.argv[3:])
    else:
        try:
            print(json.dumps({'value':request(Path(sys.argv[1]), json.load(sys.stdin))}))
        except Exception as error:
            print(json.dumps({'error':str(error)}))

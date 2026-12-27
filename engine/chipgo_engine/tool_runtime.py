"""Small standard-library runtime shared by tools, never by the verdict logic."""
import hashlib
import json
import os
from pathlib import Path, PureWindowsPath
import shutil
from uuid import uuid4
import signal
import subprocess
import time
from container_watch import merge_resource_records, MARKER
from task_cost import allocated_cores, command_budget, CostExhausted

HERE = Path(__file__).resolve().parent


def sha(path):
    # Netlists and checkpoints can be gigabytes; hashing must not duplicate
    # their entire contents in RAM alongside a running EDA tool.
    digest = hashlib.sha256()
    with Path(path).open('rb') as stream:
        for block in iter(lambda: stream.read(1024 * 1024), b''):
            digest.update(block)
    return digest.hexdigest()


def manifest_path(root, relative):
    """Resolve a portable manifest member beneath its designated directory."""
    if not isinstance(relative, str) or '\\' in relative:
        raise ValueError('Invalid manifest path: ' + str(relative))
    for part in relative.split('/'):
        if part in ('', '.', '..') or ':' in part:
            raise ValueError('Invalid manifest path: ' + relative)
        if os.name == 'nt' and (part.endswith((' ', '.')) or
                (os.path.isreserved(part) if hasattr(os.path, 'isreserved') else PureWindowsPath(part).is_reserved())):
            raise ValueError('Invalid manifest path: ' + relative)
    root = root.resolve()
    path = (root / relative).resolve()
    if not path.is_relative_to(root) or path == root:
        raise ValueError('Invalid manifest path: ' + relative)
    return path


def copy_verified(source, destination, digest):
    """Publish only the bytes matching the sealed digest, retaining their mtime."""
    destination.parent.mkdir(parents=True, exist_ok=True)
    tmp = destination.with_name('.checkpoint-' + uuid4().hex + '.tmp')
    try:
        shutil.copy2(source, tmp)
        if sha(tmp) != digest:
            raise ValueError('Checkpoint evidence changed: ' + str(source))
        publish_path(tmp, destination, replace=True)
    finally:
        tmp.unlink(missing_ok=True)

def publish_path(source, target, *, replace=False):
    """Retry transient Windows reader/antivirus sharing locks during publication."""
    publish = source.replace if replace else source.rename
    for attempt in range(12):
        try:
            return publish(target)
        except PermissionError as error:
            if getattr(error, 'winerror', None) not in (5, 32, 33) or attempt == 11:
                raise
            time.sleep(min(0.25, 0.01 * 2**attempt))


def save(path, obj):
    path = Path(path)
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.with_name('.' + path.name + '.' + uuid4().hex + '.tmp')
    try:
        tmp.write_text(json.dumps(obj, ensure_ascii=False, indent=2, allow_nan=False) + '\n', encoding='utf8')
        publish_path(tmp, path, replace=True)
    finally:
        tmp.unlink(missing_ok=True)


def read(path):
    return json.loads(Path(path).read_text(encoding='utf8'))

def command(argv, log, timeout=1800, *, monitor=None, extend_until=None, cwd=None, cores=None, prepare=None):
    """Bound execution, retain full output, and terminate the whole process group."""
    try:
        with command_budget(allocated_cores(argv) if cores is None else cores, None if extend_until else timeout) as (_, hard_stop):
            args = prepare(argv) if prepare else list(map(str, argv))
            return _command(args, log, timeout, monitor=monitor, extend_until=extend_until, hard_stop=hard_stop, cwd=cwd)
    except CostExhausted as error:
        log = Path(log)
        log.parent.mkdir(parents=True, exist_ok=True)
        log.write_text(str(error)+'\n', encoding='utf-8')
        return dict(returncode=125, seconds=0, log=str(log), failure_category='task_cost_budget_exhausted', reason=str(error))

def _command(argv, log, timeout, *, monitor, extend_until, hard_stop, cwd=None):
    if timeout is None and monitor is None:
        raise ValueError('Renewable commands require a progress monitor')
    log = Path(log)
    log.parent.mkdir(parents=True, exist_ok=True)
    started = time.time()
    wall_started = time.monotonic()
    cleanup_started = None
    interruption=None
    with log.open('w') as out:
        try:
            proc = subprocess.Popen(list(map(str, argv)), stdout=out, stderr=subprocess.STDOUT, start_new_session=True, cwd=cwd)
        except FileNotFoundError:
            out.write(f'Executable not found: {argv[0]}\n')
            return dict(argv=list(map(str,argv)),returncode=127,seconds=round(time.time()-started,3),log=str(log))
        journal = os.environ.get('CHIPGO_STAGE_COMMAND_LOG')
        if journal:
            with Path(journal).open('a', encoding='utf-8') as trace:
                trace.write(json.dumps(dict(argv=argv, cwd=str(cwd or os.getcwd()), log=str(log),
                                            started_at=started, pid=proc.pid))+'\n')
        try:
            deadline=time.monotonic()+timeout if timeout is not None else None
            while True:
                if hard_stop is not None and time.monotonic() >= hard_stop:
                    interruption=dict(failure_category='task_cost_budget_exhausted',reason='Task wall or EDA core-hour budget exhausted')
                    raise subprocess.TimeoutExpired(argv,timeout)
                cancel_file=os.environ.get('EDA_CANCEL_FILE')
                if cancel_file and Path(cancel_file).exists():
                    interruption=dict(failure_category='cancelled',reason='User cancelled')
                    raise subprocess.TimeoutExpired(argv,timeout)
                if monitor:
                    try:interruption=monitor()
                    except Exception as error:interruption=dict(failure_category='monitor_error',reason=str(error))
                    if interruption:raise subprocess.TimeoutExpired(argv,timeout)
                if deadline is not None and extend_until:
                    deadline=max(deadline, (extend_until() or 0)+35)
                remaining=1 if deadline is None else deadline-time.monotonic()
                if hard_stop is not None:
                    remaining=min(remaining,max(0,hard_stop-time.monotonic()))
                if remaining<=0:raise subprocess.TimeoutExpired(argv,timeout)
                try:
                    rc=proc.wait(timeout=min(1,remaining));break
                except subprocess.TimeoutExpired:pass
        except subprocess.TimeoutExpired:
            cleanup_started = time.monotonic()
            # Stop the daemon-side tool before releasing/killing its CLI owner.
            if list(argv[:2])==['docker','run'] and '--name' in argv:
                try:subprocess.run(['docker','kill',argv[argv.index('--name')+1]],capture_output=True,timeout=5)
                except subprocess.TimeoutExpired:pass
            try:
                if os.name=="nt": subprocess.run(["taskkill","/PID",str(proc.pid),"/T","/F"],capture_output=True,timeout=10)
                else:
                    os.killpg(proc.pid, signal.SIGTERM)
                    if os.environ.get('CHIPGO_REMOTE_PROCESS_GROUP')=='1':
                        # Keep the leader unreaped while escalating, so its group ID
                        # cannot be recycled if the wrapper exits before its children.
                        time.sleep(.5)
                        os.killpg(proc.pid, signal.SIGKILL)
            except ProcessLookupError:pass
            try:
                proc.wait(timeout=2)
            except subprocess.TimeoutExpired:
                if os.name=="nt": proc.kill()
                else: os.killpg(proc.pid, signal.SIGKILL)
                proc.wait(timeout=10)
            rc = 125 if interruption else 124
    result=dict(argv=list(map(str, argv)), returncode=rc, seconds=round(time.time()-started,3), log=str(log))
    if interruption:result.update(interruption)
    elif rc == 124: result["failure_category"] = "timeout"
    if list(argv[:2])==['docker','run'] and '--name' in argv and '--rm' not in argv:
        name=argv[argv.index('--name')+1]
        cleanup_started = cleanup_started or time.monotonic()
        try:
            if rc in (124,125):
                result['termination_reason']=interruption.get('failure_category') if interruption else 'timeout'
                result.setdefault('failure_category','timeout')
            state=subprocess.run(['docker','inspect','--format','{{json .State}}',name],capture_output=True,text=True,timeout=5)
            result['container_state']=json.loads(state.stdout) if state.returncode==0 else {'inspection_error':state.stderr}
            with log.open('rb') as stream:
                stream.seek(max(0,log.stat().st_size-65536))
                tail=stream.read().decode(errors='replace')
            evidence=None
            for line in tail.splitlines():
                if line.startswith(MARKER):
                    try:evidence=json.loads(line[len(MARKER):])
                    except ValueError:pass
            result['container_state']=merge_resource_records(result['container_state'],evidence)
        except (subprocess.TimeoutExpired, json.JSONDecodeError) as error:
            result['container_state']={'inspection_error':str(error)}
        finally:
            try:
                removed=subprocess.run(['docker','rm','-fv',name],capture_output=True,text=True,timeout=8)
                result['container_removed']=removed.returncode==0 or 'No such container' in removed.stderr
                if not result['container_removed']:result['cleanup_error']=removed.stderr.strip()
            except subprocess.TimeoutExpired:
                result['container_removed']=False
                result['cleanup_pending']=True
        result['cleanup_seconds']=round(time.monotonic()-cleanup_started,3)
    result['wall_seconds']=round(time.monotonic()-wall_started,3)
    return result

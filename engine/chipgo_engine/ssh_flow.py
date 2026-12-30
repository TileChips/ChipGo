"""OpenSSH transport for one frozen profile on one administrator-registered Linux host."""

import hashlib
import json
import os
import shlex
import subprocess
import tarfile
import tempfile
import time
from pathlib import Path
from uuid import uuid4

from tool_runtime import HERE, publish_path, read, save, sha
from file_lock import capacity_slot, exclusive_lock
from controller_runtime import RUNTIME
from script_adapter import ScriptFlow, artifact
from task_cost import CostExhausted, effective_budget, reserve_remote, settle_remote

FILES = (
    'ssh_worker.py',
    'adapter_reports.py',
    'adapter_review.py',
    'engineering.py',
    'adapter_tool.py',
    'adapter_verification.py',
    'script_adapter.py',
    'script_flow.py',
    'signoff_protocol.py',
    'tool_runtime.py',
    'resources.py',
    'container_watch.py',
    'task_cost.py',
    'file_lock.py',
    'flow_contract.py',
    'flow-stages.json',
)
# Install only content-addressed, frozen helper sources; simultaneous runs can share them.
INSTALL = """import sys,json,os,hashlib,tempfile
from pathlib import Path
os.umask(0o077)
data=json.load(sys.stdin)
files=data['files']
digest=hashlib.sha256(json.dumps(files,sort_keys=True).encode()).hexdigest()
if digest!=data['digest']:raise ValueError('Invalid helper digest')
workspace=Path(data['root'])
workspace.mkdir(parents=True,exist_ok=True,mode=0o700)
if workspace.is_symlink() or workspace.stat().st_uid!=os.getuid() or workspace.stat().st_mode & 0o022:
 raise ValueError('SSH root must be owned by the execution account and writable only by its owner')
root=workspace/'helpers'
root.mkdir(exist_ok=True)
dst=root/digest
if not dst.exists():
 with tempfile.TemporaryDirectory(dir=root) as tmp:
  d=Path(tmp)/'code'; d.mkdir()
  for name,body in files.items():
   parts=name.split('/')
   if any(not part or part in ('.','..') or not part.replace('_','').replace('-','').replace('.','').isalnum() for part in parts):
    raise ValueError('Invalid helper filename')
   if len(parts)!=1:raise ValueError('Nested helper path')
   (d/name).write_bytes(body.encode())
  try:d.rename(dst)
  except OSError:
   if not dst.is_dir():raise
for name,body in files.items():
 if (dst/name).read_bytes()!=body.encode():raise ValueError('Remote helper changed')
print(digest)
"""


class TransportError(OSError):
    pass


def transfer_failure(returncode, message, *, sftp=False):
    # Authentication and server identity failures require user intervention.
    # Never weaken host verification or keep retrying rejected credentials.
    detail = message.lower()
    if any(part in detail for part in ('permission denied', 'host key verification failed',
                                       'remote host identification has changed', 'bad configuration option',
                                       'too many authentication failures', 'no matching host key type')):
        raise ValueError(message)
    if returncode == 255 or sftp and any(part in detail for part in
                                         ('connection', 'broken pipe', 'closed', 'timed out', 'network is unreachable')):
        raise TransportError(message or 'SSH connection closed')
    raise ValueError(message or 'Remote command failed')


def sftp_path(value):
    value = str(value).replace('\\', '/')
    if any(c in value for c in '\r\n\0'):
        raise ValueError('Invalid transfer path')
    return '"' + value.replace('\\', '\\\\').replace('"', '\\"') + '"'


# Keep SFTP off the control socket even if the user's SSH config multiplexes
# the host. Windowed transfers share the same limits across all run supervisors.
SEPARATE_SOCKET = ['-o', 'ControlMaster=no', '-o', 'ControlPath=none']


class SSHFlow(ScriptFlow):
    def __init__(self, profile):
        super().__init__(profile)
        self.server = profile['sshTarget']
        self.host_sample = None
        host = hashlib.sha256(self.server['host'].casefold().encode()).hexdigest()[:24]
        self.channels = RUNTIME/'ssh-channels'/host
        self.parent_pid = int(os.environ.get('CHIPGO_SSH_SUPERVISOR_PID', '0'))
        self.root = self.server['root'].rstrip('/')
        self.options = [
            '-o',
            'BatchMode=yes',
            '-o',
            'StrictHostKeyChecking=yes',
            '-o',
            'ConnectTimeout=6',
            '-o',
            'ServerAliveInterval=10',
            '-o',
            'ServerAliveCountMax=4',
            '-o',
            'ForwardAgent=no',
        ]
        if self.server.get('configFile'):
            self.options += ['-F', self.server['configFile']]
        self.sources = {name: (HERE / name).read_text(encoding='utf8') for name in FILES}
        self.digest = hashlib.sha256(json.dumps(self.sources, sort_keys=True).encode()).hexdigest()

    def record_host_usage(self, job, counters):
        if not counters:
            return
        now = time.monotonic()
        previous = self.host_sample
        if previous and now-previous[0] < 2:
            return
        cpu = None
        if previous and now-previous[0] <= 45:
            elapsed = counters['ticks']-previous[1]['ticks']
            idle = counters['idle']-previous[1]['idle']
            if elapsed > 0 and 0 <= idle <= elapsed:
                cpu = round(100*(elapsed-idle)/elapsed,1)
        self.host_sample = (now,counters)
        try:
            save(job/'ssh-host-usage.json',{'observedAt':round(time.time()*1000),
                 'cpuPercent':cpu,'memoryPercent':counters['memoryPercent']})
        except OSError:
            # Header telemetry is optional. The job receipt owns execution status.
            pass

    def supervisor_alive(self):
        if not self.parent_pid:
            return True
        if os.name == 'nt':
            import ctypes

            handle = ctypes.windll.kernel32.OpenProcess(0x100000, False, self.parent_pid)
            if not handle and ctypes.windll.kernel32.GetLastError() == 87:
                return False
            if handle:
                exited = ctypes.windll.kernel32.WaitForSingleObject(handle, 0) == 0
                ctypes.windll.kernel32.CloseHandle(handle)
                return not exited
            return True
        return os.getppid() == self.parent_pid

    def check_supervisor(self):
        if not self.supervisor_alive():
            os._exit(131)

    def _interruptible_read(self, argv, payload, timeout, cancelled):
        # File handles avoid blocked pipe reads/writes while polling on Windows and POSIX.
        with tempfile.TemporaryFile() as batch, tempfile.TemporaryFile() as output, tempfile.TemporaryFile() as errors:
            batch.write(payload.encode())
            batch.seek(0)
            with subprocess.Popen(
                argv, stdin=batch, stdout=output, stderr=errors,
                creationflags=getattr(subprocess, 'CREATE_NO_WINDOW', 0),
            ) as child:
                deadline = time.monotonic() + timeout
                try:
                    while child.poll() is None:
                        if cancelled() or not self.supervisor_alive():
                            raise TransportError('SSH read cancelled')
                        remaining = deadline - time.monotonic()
                        if remaining <= 0:
                            raise subprocess.TimeoutExpired(argv, timeout)
                        try:
                            child.wait(timeout=min(remaining, 0.25))
                        except subprocess.TimeoutExpired:
                            pass
                finally:
                    if child.poll() is None:
                        child.kill()
                output.seek(0)
                errors.seek(0)
                return subprocess.CompletedProcess(argv, child.returncode, output.read(), errors.read())

    def process(self, argv, payload, timeout, *, cancelled=None):
        try:
            if cancelled is None:
                result = subprocess.run(
                    argv,
                    input=payload.encode(),
                    capture_output=True,
                    check=False,
                    timeout=timeout,
                    creationflags=getattr(subprocess, 'CREATE_NO_WINDOW', 0),
                )
            else:
                result = self._interruptible_read(argv, payload, timeout, cancelled)
        except subprocess.TimeoutExpired as error:
            raise TransportError('SSH transport timed out') from error
        if result.returncode:
            message = result.stderr.decode(errors='replace')[-1800:].strip()
            transfer_failure(result.returncode, message, sftp=argv[0] == 'sftp')
        return result.stdout.decode('utf8', errors='replace')

    def ssh(self, args, body, timeout=25, *, cancelled=None):
        return self.process(
            ['ssh', *(SEPARATE_SOCKET if cancelled else ()), *self.options, self.server['host'], shlex.join(args)],
            json.dumps(body),
            timeout,
            cancelled=cancelled,
        )

    def transfer(self, lines, timeout=900):
        if not lines:
            return
        with capacity_slot(self.channels, 'transfer', 2, self.check_supervisor):
            self.process(
                ['sftp', '-q', '-b', '-', *SEPARATE_SOCKET, *self.options, self.server['host']],
                '\n'.join(lines) + '\n',
                timeout,
            )

    def receive(self, remote, partial, *, cancelled, idle_timeout=120, compress=True):
        def check():
            self.check_supervisor()
            if cancelled():
                raise TransportError('SSH evidence transfer cancelled')
        with capacity_slot(self.channels, 'transfer', 2, check):
            self._receive(remote, partial, cancelled, idle_timeout, compress)

    def _receive(self, remote, partial, cancelled, idle_timeout, compress):
        compression = ['-C'] if compress else ['-o','Compression=no']
        command = 'reget' if partial.exists() else 'get'
        payload = command + ' ' + sftp_path(remote) + ' ' + sftp_path(partial) + '\n'
        with tempfile.TemporaryFile() as batch, tempfile.TemporaryFile() as errors:
            batch.write(payload.encode())
            batch.seek(0)
            # Bulk downloads must not queue supervisor polls behind a shared SSH socket.
            with subprocess.Popen(
                ['sftp', *compression, '-q', '-b', '-', *SEPARATE_SOCKET, *self.options, self.server['host']],
                stdin=batch, stdout=subprocess.DEVNULL, stderr=errors,
                creationflags=getattr(subprocess, 'CREATE_NO_WINDOW', 0),
            ) as child:
                size = partial.stat().st_size if partial.exists() else 0
                last_progress = time.monotonic()
                try:
                    while child.poll() is None:
                        if cancelled() or not self.supervisor_alive():
                            raise TransportError('SSH evidence transfer cancelled')
                        current = partial.stat().st_size if partial.exists() else 0
                        now = time.monotonic()
                        if current > size:
                            size, last_progress = current, now
                        if now - last_progress >= idle_timeout:
                            raise TransportError('SSH evidence transfer stopped making progress')
                        try:
                            child.wait(timeout=1)
                        except subprocess.TimeoutExpired:
                            pass
                finally:
                    if child.poll() is None:
                        child.kill()
                if child.returncode:
                    errors.seek(max(0, errors.seek(0, os.SEEK_END) - 1800))
                    message = errors.read().decode(errors='replace').strip()
                    transfer_failure(child.returncode, message, sftp=True)

    def binding(self, job):
        return read(job / 'ssh-binding.json')['owner']

    def rpc(self, job, op, body, timeout=25):
        value = self.ssh(
            [
                self.server['python'],
                '-X',
                'utf8',
                self.root + '/helpers/' + self.digest + '/ssh_worker.py',
            ],
            {**body, 'op': op, 'owner': self.binding(job), 'root': self.root},
            timeout,
        )
        response = json.loads(value)
        if not response['ok']:
            raise ValueError(response['error'])
        return response['value']

    def install_helper(self):
        self.ssh(
            [self.server['python'], '-X', 'utf8', '-c', INSTALL],
            {'root': self.root, 'digest': self.digest, 'files': self.sources},
        )

    def preflight(self, job, timeout):
        job.mkdir(parents=True, exist_ok=True)
        binding = job / 'ssh-binding.json'
        if not binding.exists():
            save(binding, {'owner': uuid4().hex, 'target': self.server['id']})
        self.install_helper()
        profile = {k: v for k, v in self.profile.items() if k != 'sshTarget'}
        result = self.rpc(
            job,
            'preflight',
            {'profile': profile, 'timeout': min(90, timeout)},
            min(timeout, 90) + 20,
        )
        probe = result.pop('admissionProbe')
        if probe: save(job/'admission-probe.json', probe)
        if result.get('preflightError'): raise ValueError(result['preflightError'])
        stamp = result.pop('serverEpoch')
        save(job / 'ssh-clock.json', {'clockOffset': stamp - time.time()})
        return {**result, 'sshTarget': self.server['id'], 'worker': self.digest}

    def admit(self, engine):
        work = engine.work
        lock = read(work / 'input-lock.json')
        remote = self.root + '/runs/' + self.binding(engine.job)
        with tempfile.TemporaryDirectory(dir=engine.job) as temp:
            archive = Path(temp) / 'input.tar'
            with tarfile.open(archive, 'w') as tar:
                tar.add(work / 'input-lock.json', arcname='input-lock.json')
                for name, digest in lock.items():
                    file = artifact(work / 'input', name, allow_empty=True)
                    if sha(file) != digest:
                        raise ValueError('Frozen input changed: ' + name)
                    tar.add(file, arcname='input/' + name)
            name = 'upload-' + uuid4().hex + '.tar'
            body = {
                'attempt': engine.attempt,
                'lock': sha(work / 'input-lock.json'),
                'archive': name,
                'archiveHash': sha(archive),
            }
            if (work / 'checkpoint-reuse.json').exists():
                reuse = read(work / 'checkpoint-reuse.json')
                donor = engine.job.parent / reuse['source_run']
                body.update(
                    donor=self.binding(donor),
                    donorAttempt=reuse['source_attempt'],
                    handoffs=read(work / 'handoffs.json'),
                )
            until = time.monotonic() + min(120, engine.timeout)
            while True:
                try:
                    control = engine.job / 'desktop-control.json'
                    if control.is_file() and read(control).get('action') == 'cancel':
                        raise ValueError('Input transfer cancelled')
                    info = self.rpc(
                        engine.job,
                        'upload-info',
                        {'archive': name, 'attempt': engine.attempt},
                    )
                    if not info['installed'] and info['bytes'] != archive.stat().st_size:
                        verb = 'reput ' if 0 < info['bytes'] < archive.stat().st_size else 'put '
                        self.transfer(
                            [verb + sftp_path(archive) + ' ' + sftp_path(remote + '/' + name)],
                            max(1, until - time.monotonic()),
                        )
                    self.rpc(engine.job, 'inputs', body, 120)
                    return
                except TransportError:
                    if time.monotonic() >= until:
                        raise
                    time.sleep(1)

    def compatible(self, previous, current, stage):
        return (
            previous.get('flowProfile', {}).get('sshTarget') == self.server
            and previous['tool_identity'].get('worker') == self.digest
            and super().compatible(previous, current, stage)
        )

    def validate_checkpoint(self, prior, rows):
        self.rpc(
            prior.parent, 'check-handoffs', {'attempt': int(prior.name.split('-')[-1]), 'handoffs': rows}, 120
        )
        for row in rows.values():
            if not row.get('remoteOnly'):
                super().checkpoint_artifact(prior, row)

    def local_delivery(self, engine, handoffs):
        roles = self.profile['adapters'][self.profile['verifier']]['inputs']
        return super().local_delivery(
            engine,
            {key: {k: v for k, v in handoffs[key].items() if k != 'remoteOnly'} for key in roles},
        )

    def collect(self, engine, request, result):
        if result['jobId'] != request['jobId']:
            raise ValueError('Remote receipt identity mismatch')
        files = result['files']
        diagnostic = result['execution'].get('diagnostic')
        if diagnostic and request.get('stage'):
            save(
                engine.work / (request['stage'] + '-diagnostic.json'),
                {
                    'jobId': request['jobId'],
                    'stage': request['stage'],
                    'adapter': request['adapter'],
                    'diagnostic': diagnostic,
                },
            )
        transfers = []
        staged = []
        remote = self.root + '/runs/' + self.binding(engine.job) + '/' + engine.work.name + '/'
        for name, row in files.items():
            part = Path(name)
            target = (engine.work / part).resolve()
            if (
                part.is_absolute()
                or '..' in part.parts
                or not target.is_relative_to(engine.work)
                or part.parts[0] != 'steps'
            ):
                raise ValueError('Invalid remote evidence path: ' + name)
            if target.is_file() and sha(target) == row['sha256']:
                continue
            target.parent.mkdir(parents=True, exist_ok=True)
            tmp = target.with_name(target.name + '.' + request['jobId'] + '.part')
            if tmp.exists() and tmp.stat().st_size >= row['bytes']:
                tmp.unlink()
            transfers.append(
                ('reget ' if tmp.exists() else 'get ') + sftp_path(remote + name) + ' ' + sftp_path(tmp)
            )
            staged.append((tmp, target, row))
        self.transfer(transfers)
        for tmp, target, row in staged:
            if tmp.stat().st_size != row['bytes'] or sha(tmp) != row['sha256']:
                tmp.unlink(missing_ok=True)
                raise ValueError('Downloaded evidence hash mismatch: ' + str(target))
            publish_path(tmp, target, replace=True)
        execution = result['execution']
        for row in execution.get('artifacts', {}).values():
            row['remoteOnly'] = True
        return execution, read(artifact(engine.work, execution['report'])) if execution.get('report') else {}

    def stage_deadline(self, engine, name):
        file = engine.work / 'ssh-jobs' / name / 'deadline.json'
        if not file.exists():
            save(file, {'deadline': time.time() + engine.timeout})
        return time.monotonic() + max(0, read(file)['deadline'] - time.time())

    def invoke(self, engine, stage, adapter, index, handoffs, deadline, probe_parameters=None):
        with exclusive_lock(engine.work / 'ssh-collector.lock'):
            return self._invoke(engine, stage, adapter, index, handoffs, deadline, probe_parameters)

    def _invoke(self, engine, stage, adapter, index, handoffs, deadline, probe_parameters=None):
        # The review request stays stable when a machine restarts or an acknowledgement is lost.
        if stage == 'verify':
            decision = read(engine.work / 'model-decision.json')
            index = hashlib.sha256(decision['execution_request'].encode()).hexdigest()[:16]
        directory = engine.work / 'steps' / stage / (str(index) + '-' + adapter)
        directory.mkdir(parents=True, exist_ok=True)
        journal = engine.work / 'ssh-jobs' / stage / (str(index) + '-' + adapter + '.json')
        if journal.exists():
            request = read(journal)
        else:
            key = [self.binding(engine.job), engine.attempt, stage, adapter, index]
            job_id = hashlib.sha256(json.dumps(key).encode()).hexdigest()[:32]
            cores = self.profile['adapters'][adapter].get('cores', 1)
            remaining = max(0, deadline - time.monotonic())
            if remaining <= 0:
                return {
                    'returncode': 124,
                    'adapter': adapter,
                    'failure_category': 'timeout',
                }, {}
            try:
                budget = effective_budget(cores, remaining)
                seconds = reserve_remote(job_id, cores, remaining, self.profile['adapters'][adapter].get('minimumSeconds', 0), budget)
            except CostExhausted as error:
                return {
                    'returncode': 125,
                    'adapter': adapter,
                    'error': str(error),
                    'failure_category': 'task_cost_budget_exhausted',
                    'budget': budget,
                }, {}
            request = {
                'jobId': job_id,
                'budget': {**budget, 'effectiveSeconds': seconds},
                'stage': stage,
                'adapter': adapter,
                'index': index,
                'attempt': engine.attempt,
                'handoffs': handoffs,
                'deadline': time.time() + read(engine.job / 'ssh-clock.json')['clockOffset'] + seconds,
                'probeParameters': probe_parameters,
                'deliveryRoles': list(self.profile['adapters'][self.profile['verifier']]['inputs']),
            }
            save(journal, request)
        status = engine.job / 'ssh-status.json'

        last_status = None

        def mark(state, detail=None):
            nonlocal last_status
            if (state, detail) == last_status:
                return
            save(
                status,
                {
                    'target': self.server['id'],
                    'stage': stage,
                    'adapter': adapter,
                    'jobId': request['jobId'],
                    'state': state,
                    'detail': detail,
                    'attempt': engine.attempt,
                },
            )

            last_status = (state, detail)

        acknowledged = journal.with_suffix('.ack')
        op = 'status' if acknowledged.exists() else 'submit'
        while True:
            self.check_supervisor()
            cancelling = (engine.job / 'script-cancel').exists() or (
                (engine.job / 'desktop-control.json').exists()
                and read(engine.job / 'desktop-control.json').get('action') == 'cancel'
            )
            if cancelling:
                op = 'cancel'
            try:
                if op == 'submit' or cancelling:
                    mark('cancel_pending' if cancelling else 'connecting')
                response = self.rpc(
                    engine.job,
                    op,
                    request
                    if op == 'submit'
                    else {
                        'jobId': request['jobId'],
                        'acknowledged': acknowledged.exists(),
                    },
                )
                state = response['state']
                self.record_host_usage(engine.job,response.get('hostCounters'))
                if state == 'finished':
                    result = response['result']
                    settle_remote(request['jobId'], result['seconds'])
                    output = self.collect(engine, request, result)
                    cancelled = result['execution'].get('failure_category') == 'cancelled'
                    mark('cancel_confirmed' if cancelled else 'finished')
                    return output
                if state == 'cancelled':
                    settle_remote(request['jobId'], 0)
                    mark('cancel_confirmed')
                    return {
                        'returncode': 125,
                        'adapter': adapter,
                        'failure_category': 'cancelled',
                    }, {}
                if state == 'unknown':
                    mark(
                        'cancel_pending' if cancelling else 'unknown',
                        response.get('error'),
                    )
                    op = 'status'
                    time.sleep(5)
                    continue
                if state == 'absent' and acknowledged.exists():
                    mark(
                        'cancel_pending' if cancelling else 'unknown',
                        'Acknowledged job missing on server',
                    )
                    op = 'status'
                    time.sleep(5)
                    continue
                if state == 'running':
                    acknowledged.touch(exist_ok=True)
                mark('cancel_pending' if cancelling else 'running')
                op = 'submit' if state == 'absent' else 'status'
                time.sleep(0.5)
            except TransportError as error:
                mark('cancel_pending' if cancelling else 'disconnected', str(error))
                op = 'status'
                time.sleep(2)

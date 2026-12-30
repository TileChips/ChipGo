"""Local proxy for the frozen built-in ORFS bridge running on a Linux SSH host."""

from concurrent.futures import ThreadPoolExecutor
import hashlib
import io
import json
from pathlib import Path, PureWindowsPath
import re
import random
import shutil
import sys
import tarfile
import tempfile
from threading import Event
import time
from uuid import uuid4

from common import HERE, RUNTIME, publish_path, read, save, sha
from controller_runtime import discard_rejected_admission
from file_lock import capacity_slot, exclusive_lock
from orfs_ssh_artifacts import MAX_AUTO_DELIVERY_BYTES, final_paths
from orfs_ssh_worker import identifier
from ssh_flow import SSHFlow, TransportError, sftp_path


TRANSFER_BATCH_BYTES = 16 * 1024 * 1024
FINAL_ARTIFACT = re.compile(r'attempt-\d+/input/runs/flow/final/(gds|nl|def|odb|sdc|spef|lef)/[^/]+')

BOOTSTRAP = """import hashlib,json,os,sys,tarfile,tempfile
from pathlib import Path
data=json.load(sys.stdin)
os.umask(0o077)
root=Path(data['root'])
root.mkdir(parents=True,exist_ok=True,mode=0o700)
if root.resolve()!=root or root.stat().st_uid!=os.getuid() or root.stat().st_mode & 0o022:
 raise ValueError('SSH work directory must be owned by the execution account and writable only by it')
incoming=root/'incoming'
incoming.mkdir(exist_ok=True)
helpers=root/'helpers'
helpers.mkdir(exist_ok=True)
destination=helpers/('orfs-'+data['engine'])
def sha(file):
 digest=hashlib.sha256()
 with file.open('rb') as stream:
  for chunk in iter(lambda:stream.read(1024*1024),b''):digest.update(chunk)
 return digest.hexdigest()
if 'upload' in data:
 archive=incoming/data['upload']
 if sha(archive)!=data['digest']:raise ValueError('Invalid engine transfer hash')
 with tempfile.TemporaryDirectory(dir=helpers) as temp:
  staged=Path(temp)
  with tarfile.open(archive) as bundle:
   for entry in bundle:
    if not entry.isfile() or any(p in ('','.','..') for p in entry.name.split('/')):
     raise ValueError('Unexpected packaged engine entry')
    file=staged/entry.name
    file.parent.mkdir(parents=True,exist_ok=True)
    with bundle.extractfile(entry) as source,file.open('xb') as out:
     while block:=source.read(1024*1024):out.write(block)
  (staged/'execution-root.json').write_text(json.dumps({'workspace':str(root)}))
  try:staged.rename(destination)
  except OSError:
   if not destination.is_dir():raise
 archive.unlink()
if destination.exists():
 for name,digest in data['files'].items():
  file=destination/name
  if file.resolve()!=file or sha(file)!=digest:raise ValueError('Frozen remote engine changed: '+name)
 if json.loads((destination/'execution-root.json').read_text())!={'workspace':str(root)}:
  raise ValueError('Frozen remote execution workspace changed')
print(json.dumps({'installed':destination.is_dir()}))
"""


def relative_file(value):
    if (not isinstance(value, str) or re.search(r'[\\:\r\n\0]', value)
            or any(part in ('', '.', '..') for part in value.split('/'))
            or PureWindowsPath(value).is_reserved()):
        raise ValueError('Invalid SSH evidence path')
    return Path(value)


def add_json(archive, name, data):
    content = json.dumps(data).encode()
    header = tarfile.TarInfo(name)
    header.size = len(content)
    archive.addfile(header, io.BytesIO(content))


class RemoteOrfs:
    def __init__(self, profile, tag=None, engine_directory=HERE):
        self.ssh = SSHFlow(profile)
        self.server = profile['sshTarget']
        self.profile = profile['id']
        self.toolchain = profile.get('toolchain')
        self.tag = identifier(tag) if tag else None
        self.remote = self.ssh.root
        self.local = RUNTIME/'runs'/tag if tag else None
        self.engine_directory = engine_directory
        self.worker = None
        self.live_cursor = None
        self.layout_pool = None
        self.layout_tasks = {}
        self.layout_stop = Event()

    def install(self, inventory=None):
        engine = self.engine_directory
        files = {name:sha(engine/name) for name in read(inventory)} if inventory else read(engine/'snapshot-manifest.json')['files']
        files.pop('execution-root.json', None)
        # Auxiliary probes use the same frozen lock as the supervisor's engine snapshot.
        override = None
        if self.toolchain:
            lock = self.toolchain['lock']
            if inventory:
                override = json.dumps(lock,ensure_ascii=False).encode()
                files['orfs-lock.json'] = hashlib.sha256(override).hexdigest()
            elif read(engine/'orfs-lock.json') != lock:
                raise ValueError('SSH snapshot toolchain mismatch')
        identity = hashlib.sha256(json.dumps(files, sort_keys=True).encode()).hexdigest()
        command = [self.server['python'], '-X', 'utf8', '-c', BOOTSTRAP]
        args = {'engine':identity, 'root':self.remote, 'files':files}
        if not json.loads(self.ssh.ssh(command, args))['installed']:
            with tempfile.TemporaryDirectory() as temp:
                archive = Path(temp)/'engine.tar'
                with tarfile.open(archive, 'w') as tar:
                    for name, digest in files.items():
                        if name == 'orfs-lock.json' and override:
                            header = tarfile.TarInfo(name)
                            header.size = len(override)
                            tar.addfile(header,io.BytesIO(override))
                            continue
                        file = engine/relative_file(name)
                        if sha(file) != digest:
                            raise ValueError('Frozen engine file changed: '+name)
                        tar.add(file, arcname=name, recursive=False)
                upload = self.upload(archive)
                self.ssh.ssh(command, {**args, 'upload':upload, 'digest':sha(archive)}, timeout=120)
        self.worker = f'{self.remote}/helpers/orfs-{identity}/orfs_ssh_worker.py'

    def upload(self, archive):
        name = uuid4().hex
        self.ssh.transfer(['put '+sftp_path(archive)+' '+sftp_path(f'{self.remote}/incoming/{name}')])
        return name

    def cancellation_requested(self):
        if not self.local:
            return False
        try:
            return read(self.local/'desktop-control.json').get('action') == 'cancel'
        except FileNotFoundError:
            return False

    def retry_delay(self, seconds):
        # A network outage is not a tool deadline. Keep the durable request
        # alive, with jitter across jobs and prompt local cancellation.
        until = time.monotonic() + seconds * random.uniform(0.85, 1.15)
        while time.monotonic() < until and not self.cancellation_requested():
            self.ssh.check_supervisor()
            time.sleep(min(.5, max(0, until-time.monotonic())))

    def rpc(self, op, timeout=60, **body):
        # Bound the number of readers hashing artifacts and concurrent SSH
        # handshakes. A cancellation never has to queue behind either pool.
        if op in ('poll', 'submit', 'files', 'artifact'):
            control = op in ('poll', 'submit')
            def check():
                self.ssh.check_supervisor()
                if control and self.cancellation_requested():
                    raise TransportError('SSH control requested')
            with capacity_slot(self.ssh.channels, 'control' if control else 'catalog', 3 if control else 2, check):
                return self._rpc(op, timeout, body)
        return self._rpc(op, timeout, body)

    def _rpc(self, op, timeout, body):
        options = {'cancelled':self.checkpoint_cancelled} if op == 'checkpoint-view' and self.layout_pool is not None else {}
        response = json.loads(self.ssh.ssh(
            [self.server['python'], '-X', 'utf8', self.worker, self.remote],
            {'op':op, 'tag':self.tag, 'profile':self.profile, **body}, timeout, **options))
        if response.get('error'):
            raise ValueError(response['error'])
        return response['value']

    def admit(self, request, binding):
        spec = request['arguments']
        root = Path(spec['input_dir']).resolve(strict=True)
        queue = f'{self.remote}/orfs-transport/{self.tag}'
        with tempfile.TemporaryDirectory() as temp:
            archive = Path(temp)/'input.tar'
            with tarfile.open(archive, 'w') as tar:
                add_json(tar, 'identity.json', {'uploadId':binding['inputId']})
                if spec.get('projectArtifacts'):
                    add_json(tar, 'project/identity.json', {'tag':self.tag})
                for file in sorted(root.rglob('*')):
                    if file.is_symlink():
                        raise ValueError('SSH admission cannot upload a linked input')
                    if file.is_file():
                        tar.add(file, arcname='input/'+file.relative_to(root).as_posix(), recursive=False)
            self.rpc('admit', timeout=120, upload=self.upload(archive),
                     digest=sha(archive), uploadId=binding['inputId'])
        spec['input_dir'] = queue+'/admitted/input'
        admitted = self.local/'admitted-input'
        if not admitted.exists():
            with tempfile.TemporaryDirectory(dir=self.local) as tmp:
                staged = Path(tmp)/'input'
                shutil.copytree(root,staged)
                staged.replace(admitted)
        spec['flowProfile'] = {k:v for k,v in spec['flowProfile'].items() if k not in ('runtime', 'sshTarget')}
        if spec.get('projectArtifacts'):
            binding['projectRoot'] = spec['projectArtifacts']['root']
            binding['projectRun'] = identifier(spec['projectArtifacts']['runId'])
            spec['projectArtifacts']['root'] = queue+'/admitted/project'
        spec.pop('interfaceLock', None)
        self.remote_cost(spec, binding, seed=True)

    def remote_cost(self, spec, binding, seed=False):
        if spec.get('taskCost'):
            directory = Path(spec['taskCost']['directory']).resolve()
            binding['costDirectory'] = str(directory)
            identity = hashlib.sha256(str(directory).casefold().encode()).hexdigest()
            binding['costId'] = identity
            spec['taskCost']['directory'] = f'{self.remote}/orfs-cost/{identity}'
            if seed and directory.is_dir():
                files = [p for p in directory.glob('*.json') if not p.is_symlink()
                         and re.fullmatch(r'(action|eda)-[a-zA-Z0-9_-]+\.json', p.name)]
                if files:
                    with tempfile.TemporaryDirectory() as tmp:
                        archive = Path(tmp)/'cost.tar'
                        with tarfile.open(archive, 'w') as tar:
                            for file in files:
                                tar.add(file, arcname=file.name, recursive=False)
                        self.rpc('seed-cost', cost=identity, upload=self.upload(archive), digest=sha(archive))

    def sync(self, binding):
        index = self.local/'ssh-transfer.json'
        known = read(index) if index.is_file() else {}
        for kind in ('run','cost','project','toolchain'):
            known.setdefault(kind,{})
        files = self.rpc('files', timeout=180, known=known['run'], knownCost=known['cost'], cost=binding.get('costId'),
                         knownProject=known['project'], project=binding.get('projectRun'), knownTools=known['toolchain'],
                         catalogRevision=(read(self.local/'ssh-artifacts.json').get('revision')
                                          if (self.local/'ssh-artifacts.json').is_file() else None))
        remote_job = f'{self.remote}/desktop/eda/.runtime/runs/{self.tag}'
        # The cloud verifier uses these files in place. Receiving a stage or
        # verification receipt must not depend on downloading its databases.
        catalog_file = self.local/'ssh-artifacts.json'
        catalog = files['catalog'] or (read(catalog_file) if catalog_file.is_file() else {})
        deferred = {row['path']:row for row in catalog.get('deferredFinal',[])}
        large = {}
        for name,row in list(files['run'].items()):
            if row['bytes'] > MAX_AUTO_DELIVERY_BYTES and FINAL_ARTIFACT.fullmatch(name):
                large[name] = files['run'].pop(name)
        # Read this poll's verifier receipts before applying the large-file filter.
        self.download(files['run'], remote_job, self.local, known['run'], reuse_input=True)
        accepted = final_paths(self.local,accepted=True)
        for name,row in large.items():
            if name not in accepted:
                deferred[name] = {'path':name,'kind':'final','bytes':row['bytes']}
        # Older workers only advertise large accepted files through their catalog.
        for row in catalog.get('files',[]):
            name = row['path']
            if name in accepted and 'stamp' in row and known['run'].get(name) != row['stamp']:
                large.setdefault(name,row)
        # A receipt can be published between the remote directory scans.
        # Recover missing files even if the old catalog or transfer index
        # predates acceptance. Never relax the verifier's digest.
        for name in accepted:
            if name not in large and not self.checked_destination(self.local,name).is_file():
                large[name] = self.rpc('artifact',path=name,timeout=180)
        self.download({name:{**row,'sha256':accepted[name]} for name,row in large.items() if name in accepted},
                      remote_job,self.local,known['run'])
        retained = [row for name,row in deferred.items() if name not in accepted]
        if files['catalog'] or retained != catalog.get('deferredFinal',[]):
            save(catalog_file,{**catalog,'deferredFinal':retained})
        self.cache_toolchain(files['toolchain'],remote_job,known['toolchain'])
        if files['cost']:
            self.download(files['cost'], f'{self.remote}/orfs-cost/'+binding['costId'],
                          Path(binding['costDirectory']), known['cost'])
        if files['project']:
            root = Path(binding['projectRoot']).resolve(strict=True)
            project = binding['projectRun']
            local = root/'.chipgo/runs'/project
            if local.resolve() != local:
                raise ValueError('Linked project artifact directory: '+str(local))
            remote = f'{self.remote}/orfs-transport/{self.tag}/admitted/project/.chipgo/runs/{project}'
            self.download(files['project'], remote, local, known['project'])
        save(index, known)
        return catalog

    def checked_destination(self, local, name):
        destination = local/relative_file(name)
        if not destination.resolve().is_relative_to(local.resolve()) or destination.resolve() != destination:
            raise ValueError('SSH evidence destination escapes its local directory')
        return destination

    def cache_directory(self, version):
        return RUNTIME/'ssh-toolchain-cache'/hashlib.sha256(version.encode()).hexdigest()

    def cache_toolchain(self, files, remote, known):
        if not files:
            return
        versions = {}
        for name,row in files.items():
            versions.setdefault(row['version'],{})[name] = row
        for version,items in versions.items():
            local = self.cache_directory(version)
            local.mkdir(parents=True,exist_ok=True)
            with exclusive_lock(local/'cache.lock'):
                missing = {}
                for name,row in items.items():
                    cache = self.checked_destination(local,row['sha256'])
                    if cache.is_file() and sha(cache) == row['sha256']:
                        continue
                    missing.setdefault(row['sha256'],name)
                self.download({name:items[name] for name in missing.values()}, remote,local,{},
                              content_addressed=True)
                known.update({name:row['stamp'] for name,row in items.items()})

    def reuse_local(self, name, row, destination, *, reuse_input, version):
        if destination.is_file() and destination.stat().st_size == row['bytes'] and sha(destination)==row['sha256']:
            return True
        if reuse_input:
            match = re.fullmatch(r'attempt-\d+/input/(?!runs/)(.+)',name)
            source = self.local/'admitted-input'/relative_file(match[1]) if match else None
        else:
            source = self.cache_directory(version)/row['sha256'] if version is not None else None
        if source is None or not source.is_file() or sha(source) != row['sha256']:
            return False
        destination.parent.mkdir(parents=True,exist_ok=True)
        with tempfile.TemporaryDirectory(dir=destination.parent) as tmp:
            staged = Path(tmp)/'cached'
            shutil.copyfile(source,staged)
            staged.replace(destination)
        return True

    def download(self, files, remote, local, known, *, content_addressed=False, reuse_input=False, version=None):
        if not files:
            return
        local.mkdir(parents=True, exist_ok=True)
        batch = []
        batch_bytes = 0
        for name,row in files.items():
            relative_file(name)
            destination = self.checked_destination(local,row['sha256'] if content_addressed else name)
            if self.reuse_local(name,row,destination,reuse_input=reuse_input,version=version):
                known[name] = row['stamp']
                continue
            size = row['bytes']
            if batch and (len(batch) == 80 or batch_bytes + size > TRANSFER_BATCH_BYTES):
                self.download_batch(batch,remote,local,known)
                batch, batch_bytes = [], 0
            if size > TRANSFER_BATCH_BYTES:
                self.download_file(name,row,remote,local,destination)
                known[name] = row['stamp']
            else:
                batch.append((name,row,destination))
                batch_bytes += size
        if batch:
            self.download_batch(batch,remote,local,known)

    def download_batch(self, batch, remote, local, known):
        with tempfile.TemporaryDirectory(dir=local) as temp:
            self.ssh.transfer(['get '+sftp_path(remote+'/'+name)+' '+sftp_path(Path(temp)/str(i))
                               for i,(name,_,_) in enumerate(batch)])
            for i,(name,row,destination) in enumerate(batch):
                staged = Path(temp)/str(i)
                if staged.stat().st_size != row['bytes'] or sha(staged) != row['sha256']:
                    if name == 'desktop-status.json':
                        continue  # The heartbeat can change during transfer.
                    raise TransportError('Remote evidence changed during transfer: '+name)
                destination.parent.mkdir(parents=True, exist_ok=True)
                staged.replace(destination)
                known[name] = row['stamp']

    def download_file(self, name, row, remote, local, destination):
        staging = self.checked_destination(local,'.ssh-downloads')
        staging.mkdir(mode=0o700,exist_ok=True)
        key = hashlib.sha256(destination.relative_to(local).as_posix().encode()).hexdigest()
        digest = row['sha256']
        if not re.fullmatch(r'[0-9a-f]{64}',digest):
            raise ValueError('Invalid SSH evidence digest')
        partial = self.checked_destination(staging,f'{key}-{digest}.part')
        lock = self.checked_destination(staging,key+'.lock')
        with exclusive_lock(lock):
            if self.reuse_local(name,row,destination,reuse_input=False,version=None):
                partial.unlink(missing_ok=True)
                return
            for old in staging.glob(key+'-*.part'):
                if old != partial:
                    old.unlink()
            def cancelled():
                return self.ssh.parent_pid and self.cancellation_requested()

            for attempt in range(2):
                resumed = partial.is_file()
                if not resumed or partial.stat().st_size < row['bytes']:
                    self.ssh.receive(remote+'/'+name,partial,cancelled=cancelled)
                if partial.stat().st_size == row['bytes'] and sha(partial) == digest:
                    destination.parent.mkdir(parents=True,exist_ok=True)
                    partial.replace(destination)
                    return
                partial.unlink()
                if not resumed:
                    break
            raise TransportError('Remote evidence changed during transfer: '+name)

    def fetch_artifact(self, relative):
        relative_file(relative)
        row = self.rpc('artifact', path=relative, timeout=180)
        remote = f'{self.remote}/desktop/eda/.runtime/runs/{self.tag}'
        destination = self.checked_destination(self.local,relative)
        if not self.reuse_local(relative,row,destination,reuse_input=False,version=row['version']):
            for attempt in range(3):
                try:
                    self.download_file(relative,row,remote,self.local,destination)
                    break
                except TransportError:
                    if attempt == 2:
                        raise
                    time.sleep(2)
        return {'path':relative,'sha256':row['sha256'],'bytes':row['bytes']}

    def queue_checkpoint_views(self, catalog):
        if self.layout_pool is None or not catalog:
            return
        stages = {'2_floorplan':'floorplan','3_place':'placement','4_cts':'cts','5_route':'route'}
        for row in catalog.get('files', []):
            match = re.fullmatch(r'(attempt-\d+)/implementation/results/[^/]+/[^/]+/base/(2_floorplan|3_place|4_cts|5_route)\.odb',row['path'])
            if row['kind'] != 'stage' or not match:
                continue
            key = (match[1], stages[match[2]])
            previous = self.layout_tasks.get(key)
            if previous and previous[0] == row['stamp']:
                task = previous[1]
                if not task.done() or task.exception() is None:
                    continue
            future = self.layout_pool.submit(self.cache_checkpoint_view, *key, row)
            self.layout_tasks[key] = (row['stamp'],future)

    def checkpoint_cancelled(self):
        return self.layout_stop.is_set() or (self.local/'desktop-control.json').is_file()

    def check_checkpoint_cancelled(self):
        if self.checkpoint_cancelled():
            raise TransportError('Checkpoint transfer cancelled')

    def cache_checkpoint_view(self, attempt, stage, row):
        if self.checkpoint_cancelled():
            return
        try:
            source = self.local/attempt/f'ssh-layout-{stage}-source.json'
            if source.is_file():
                receipt = read(source)
                directory = receipt.get('directory','')
                if (re.fullmatch(r'layout-data-[a-f0-9]{24}',directory)
                        and receipt.get('checkpointStamp') == row['stamp']
                        and receipt.get('exporter') == sha(self.engine_directory/'export_layout_view.py')):
                    marker = self.checked_destination(source.parent, directory) / (
                        'summary.json' if receipt.get('format') == 'json' else 'summary.json.gz')
                    if marker.is_file() and not marker.is_symlink() and marker.stat().st_size > 0:
                        return
            # At most one speculative layout export per host. It cannot occupy
            # both transfer slots or queue behind another run's control socket.
            self.ssh.channels.mkdir(mode=0o700, parents=True, exist_ok=True)
            with exclusive_lock(self.ssh.channels/'prefetch.lock', check_cancelled=self.check_checkpoint_cancelled):
                self.fetch_checkpoint_view(attempt,stage)
        except (OSError, ValueError, KeyError) as error:
            print(f'Checkpoint {attempt}/{stage}: {error}', file=sys.stderr, flush=True)
            raise

    def fetch_checkpoint_view(self, attempt, stage):
        if not re.fullmatch(r'attempt-(?:0[1-9]|[1-9]\d*)', attempt) or stage not in ('floorplan','placement','cts','route'):
            raise ValueError('Invalid layout checkpoint')
        work = self.checked_destination(self.local,attempt)
        work.mkdir(parents=True,exist_ok=True)
        with exclusive_lock(work/f'.ssh-layout-{stage}.lock', cleanup=True, check_cancelled=self.check_checkpoint_cancelled):
            return self.receive_checkpoint_view(attempt,stage,work)

    def receive_checkpoint_view(self, attempt, stage, work):
        check_cancelled = self.check_checkpoint_cancelled
        check_cancelled()
        row = self.rpc('checkpoint-view',attempt=attempt,stage=stage,timeout=1950)
        check_cancelled()
        detail = row['detail']
        directory = detail['directory']
        if not re.fullmatch(r'layout-data-[a-f0-9]{24}',directory) or row['bundle'] != f'{attempt}/.{directory}.tar':
            raise ValueError('Invalid remote checkpoint view receipt')
        target = self.checked_destination(work,directory)
        with exclusive_lock(work/('.'+directory+'.download.lock'), cleanup=True, check_cancelled=check_cancelled):
            check_cancelled()
            marker = target/('summary.json' if detail.get('format') == 'json' else 'summary.json.gz')
            if target.is_symlink() or marker.is_symlink():
                raise ValueError('Invalid checkpoint geometry destination')
            cached = marker.is_file() and marker.stat().st_size > 0
            if not cached:
                with tempfile.TemporaryDirectory(dir=work,prefix='.checkpoint-view-') as tmp:
                    staging = Path(tmp)
                    bundle = staging/'view.tar'
                    remote = f'{self.remote}/desktop/eda/.runtime/runs/{self.tag}/{row["bundle"]}'
                    for attempt_number in range(3):
                        check_cancelled()
                        try:
                            self.ssh.receive(remote,bundle,cancelled=self.checkpoint_cancelled,compress=False)
                            break
                        except TransportError:
                            if attempt_number == 2 or self.checkpoint_cancelled():
                                raise
                            self.layout_stop.wait(2)
                    check_cancelled()
                    if bundle.stat().st_size != row['bytes'] or sha(bundle) != row['sha256']:
                        raise TransportError('Checkpoint geometry changed during transfer')
                    output = staging/'view'
                    output.mkdir()
                    with tarfile.open(bundle,'r:') as archive:
                        for member in archive:
                            if (not member.isfile() or member.issparse() or member.size > row['bytes']
                                    or not re.fullmatch(r'(?:summary|(?:nets|instances|names)-\d+)\.json(?:\.gz)?',member.name)):
                                raise ValueError('Unexpected remote checkpoint geometry file')
                            with archive.extractfile(member) as source, (output/member.name).open('xb') as dest:
                                while chunk := source.read(1024*1024):
                                    check_cancelled()
                                    dest.write(chunk)
                    check_cancelled()
                    if not (output/marker.name).is_file() or not (output/marker.name).stat().st_size:
                        raise ValueError('Checkpoint geometry summary is missing')
                    if target.is_dir() and not cached:
                        # Preserve any concurrent completed export. Only retire a
                        # partial directory after the replacement has verified.
                        if not any(p.is_file() and p.stat().st_size for p in (target/'summary.json',target/'summary.json.gz')):
                            target.rename(staging/'incomplete')
                    publish_path(output,target)
        receipt = {**detail,'checkpointStamp':row['checkpointStamp'],'transferredBytes':0 if cached else row['bytes']}
        save(work/f'ssh-layout-{stage}-source.json',receipt)
        return receipt

    def status(self, state, request=None):
        request = request or {}
        stage = request.get('arguments', {}).get('name') or request.get('action')
        save(self.local/'ssh-status.json', {'state':state,'stage':stage,'jobId':self.tag,
                                          'target':self.server['id'],'adapter':self.profile})

    def drive(self, binding, pending, *, restoring=False):
        sent = restoring
        receipt = None
        failures = 0
        interval = 1.5
        while True:
            try:
                self.ssh.check_supervisor()
                if self.cancellation_requested():
                    self.cancel(binding)
                    raise SystemExit(130)
                if receipt is not None:
                    # Retrying a transfer must not re-submit or re-poll a completed action.
                    catalog = self.sync(binding)
                    self.queue_checkpoint_views(catalog)
                    self.status('finished', pending['request'])
                    return receipt
                op = 'poll' if sent else 'submit'
                # On a lost submit reply, check the durable queue by the same key
                # before considering a replay. Only a negative poll permits it.
                sent = True
                response = self.rpc(op, key=pending['key'], cursor=self.live_cursor,
                                    **({'request':pending['request']} if op == 'submit' else {}))
                self.ssh.record_host_usage(self.local,response.get('hostCounters'))
                progress = response.get('progress') or {}
                changes = progress.get('files', {})
                views = progress.get('views',{})
                if views:
                    remote_job = f'{self.remote}/desktop/eda/.runtime/runs/{self.tag}'
                    self.download(views,remote_job,self.local,{})
                tail = progress.get('tail')
                if tail:
                    changes[progress['attempt']+'/ssh-live.log'] = tail['source']+'\n'+tail['text']
                samples_published = True
                for name,value in changes.items():
                    destination = self.checked_destination(self.local,name)
                    destination.parent.mkdir(parents=True,exist_ok=True)
                    with tempfile.TemporaryDirectory(dir=destination.parent) as tmp:
                        staged = Path(tmp)/'sample'
                        staged.write_bytes(value.encode('utf8'))
                        try:
                            publish_path(staged, destination, replace=True)
                        except PermissionError as error:
                            if getattr(error, 'winerror', None) not in (5, 32, 33):
                                raise
                            # A viewer can hold a sample open. Replay the delta on the next poll.
                            samples_published = False
                if samples_published:
                    self.live_cursor = progress.get('cursor',self.live_cursor)
                interval = 4 if changes or tail else min(20,interval*1.6)
                if response.get('status'):
                    save(self.local/'desktop-status.json', response['status'])
                if 'receipt' in response:
                    receipt = response['receipt']
                    if not isinstance(receipt,dict) or receipt.get('id') != pending['request']['id']:
                        raise ValueError('SSH receipt does not match the pending request')
                    failures = 0
                    continue
                if response.get('stopped'):
                    self.status('failed', pending['request'])
                    raise ValueError('Remote ORFS process stopped without a receipt; inspect the remote bridge.log')
                if response.get('queued') is False:
                    sent = False
                self.status('running', pending['request'])
                failures = 0
            except TransportError:
                failures += 1
                self.status('reconnecting', pending['request'])
            self.retry_delay(min(60, 2 ** min(failures, 6)) if failures else interval)

    def cancel(self, binding):
        until = time.monotonic() + 45
        while time.monotonic() < until:
            try:
                if self.rpc('cancel', timeout=15)['stopped']:
                    # A completed begin already synchronized admission. No
                    # stage evidence exists to fetch on a never-started run.
                    if not binding.get('admissionOnly') or binding.get('pending'):
                        self.sync(binding)
                    self.status('cancel_confirmed')
                    return
            except TransportError:
                self.status('cancel_pending')
            time.sleep(1)
        raise SystemExit(131)

    def serve(self):
        # Only the run owner prefetches. A single transfer can overlap the next EDA stage.
        self.layout_pool = ThreadPoolExecutor(max_workers=1,thread_name_prefix='layout-transfer')
        try:
            self.serve_requests()
        except SystemExit as error:
            if error.code == 131:
                # Stop local transfers before joining. The remote run stays available for restore.
                self.layout_stop.set()
            raise
        finally:
            self.layout_pool.shutdown(wait=True, cancel_futures=self.layout_stop.is_set())
            self.layout_pool = None
            self.layout_tasks.clear()
            self.layout_stop.clear()

    def serve_requests(self):
        record = self.local/'ssh-resume.json'
        # A supervisor may restart during the outage. Bootstrap must not burn
        # through all reattachment attempts before the network comes back.
        failures = 0
        while True:
            self.ssh.check_supervisor()
            try:
                self.install()
                break
            except TransportError:
                saved = read(record) if record.is_file() else {}
                pending = saved.get('pending')
                if not pending or self.cancellation_requested():
                    raise
                failures += 1
                self.status('reconnecting', pending['request'])
                self.retry_delay(min(60, 2 ** min(failures, 6)))
            except ValueError:
                if record.is_file():
                    self.status('failed')
                raise
        try:
            self.local.mkdir(parents=True)
            owner = self.local.stat()
        except FileExistsError:
            owner = None
        binding = read(record) if record.is_file() else {'inputId':uuid4().hex}
        rejected = False
        submitted = False
        for line in sys.stdin:
            message = json.loads(line)
            action = message.get('action')
            if action == 'close' and rejected and not submitted:
                # Upload failed before any action reached the worker. Submitting
                # close would create a remote daemon just to shut it down.
                discard_rejected_admission(self.local, owner, mirror_id=binding['inputId'])
                print(json.dumps({'id':message['id'], 'result':{'closed':True}}), flush=True)
                return
            try:
                if not action:
                    raise ValueError('Missing SSH action')
                binding.pop('admissionOnly', None)
                if action == 'restore' and message['arguments'].get('remote'):
                    expected = message['arguments'].get('resumeSha256')
                    if expected and sha(record) != expected:
                        raise ValueError('Saved SSH recovery receipt changed')
                    pending = binding.pop('pending', None)
                    saved = self.drive(binding, pending, restoring=True) if pending else {}
                    state = self.drive(binding, {'key':uuid4().hex, 'request':{'action':'state', 'id':0}})
                    if not state.get('result'):
                        raise ValueError(state.get('error', 'Remote ORFS state is unavailable'))
                    result = {'restored':True, 'state':state['result']}
                    request = pending['request'] if pending else {}
                    old = request.get('provenance', {}).get('request_id')
                    if old and 'result' in saved:
                        observed = saved['result']
                        result['reconciled'] = {'request':old, 'action':observed.get('executed', {}).get('action', request['action']),
                                                'args':request.get('arguments', {}), 'result':observed.get('result', observed)}
                    response = {'id':message['id'], 'result':result}
                else:
                    if action == 'begin':
                        save(record, binding)
                        self.admit(message, binding)
                    elif action == 'restore':
                        self.remote_cost(message['arguments'], binding)
                    pending = {'key':uuid4().hex, 'request':message}
                    binding['pending'] = pending
                    save(record, binding)
                    submitted = True
                    response = self.drive(binding, pending)
                    binding.pop('pending', None)
                    if action == 'begin' and response.get('result') and owner:
                        binding['admissionOnly'] = True
                save(record, binding)
            except (OSError, ValueError, KeyError) as error:
                response = {'id':message['id'], 'error':str(error)}
            if action == 'begin':
                rejected = bool(owner and response.get('error') and not binding.get('pending'))
            elif action == 'close' and rejected and (response.get('result') or {}).get('closed'):
                discard_rejected_admission(self.local, owner, mirror_id=binding['inputId'])
            print(json.dumps(response, ensure_ascii=False), flush=True)
        if self.cancellation_requested():
            self.cancel(binding)


if __name__ == '__main__':
    if sys.argv[1] in ('--artifact', '--catalog', '--checkpoint-view'):
        proxy = RemoteOrfs(read(Path(sys.argv[2])), sys.argv[4])
        proxy.install(Path(sys.argv[3]))
        if sys.argv[1] == '--artifact':
            result = proxy.fetch_artifact(sys.argv[5])
        elif sys.argv[1] == '--checkpoint-view':
            result = proxy.fetch_checkpoint_view(sys.argv[5],sys.argv[6])
        else:
            index = proxy.local/'ssh-artifacts.json'
            cached = read(index) if index.is_file() else {}
            result = {'files':proxy.rpc('catalog', timeout=120), 'deferredFinal':cached.get('deferredFinal',[])}
            proxy.local.mkdir(parents=True,exist_ok=True)
            save(index,result)
            result = {'indexed':len(result['files'])}
        print(json.dumps(result,ensure_ascii=False))
    elif sys.argv[1] in ('--probe', '--pin', '--config', '--workload'):
        action = sys.argv[1][2:]
        proxy = RemoteOrfs(read(Path(sys.argv[2])))
        proxy.install(Path(sys.argv[3]))
        if action in ('config', 'workload'):
            root = Path(sys.argv[4])
            with tempfile.TemporaryDirectory() as tmp:
                archive = Path(tmp)/'config.tar'
                with tarfile.open(archive, 'w') as tar:
                    for file in root.rglob('*'):
                        if file.is_file() and not file.is_symlink():
                            tar.add(file, arcname=file.relative_to(root).as_posix(), recursive=False)
                seconds = int(sys.argv[5]) if action == 'workload' and len(sys.argv)>5 else 300
                result = proxy.rpc(action, timeout=2*seconds+45 if action == 'workload' else 150,
                                   workload_timeout=seconds, upload=proxy.upload(archive), digest=sha(archive))
        else:
            args = {'cell':sys.argv[4], 'pin':sys.argv[5]} if action == 'pin' else {}
            result = proxy.rpc(action, timeout=195 if action == 'probe' else 30, **args)
        print(json.dumps(result, ensure_ascii=False))
    else:
        profile = read(Path(sys.argv[1]))['begin']['flowProfile']
        engine_directory = Path(sys.argv[3]) if len(sys.argv)>3 else HERE
        RemoteOrfs(profile, sys.argv[2], engine_directory).serve()

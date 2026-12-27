"""Bounded verification and content-addressed evidence within a design run."""
import hashlib
import json
import os
import re
import subprocess
import sys
import tempfile
import time
import uuid
from contextlib import contextmanager
from pathlib import Path

from common import HERE, IMAGE, ORFS_PROFILE, command, read, save, sha
from functional import verify as functional
from resources import docker_resources, resource_policy
from verification_progress import POLICY as PROGRESS_POLICY, Lease, formal_sample, tail


POLICY = 'adaptive-pre-pnr'
FINAL_POLICY = 'progress-adaptive-post-route'
BUDGET = 900
PROOF_LIMIT = 600
# Allow for daemon cleanup even when the tool has used its entire allocation.
CLEANUP_RESERVE = 35


def task_for(work):
    path = work / 'input/task-requirements.json'
    return read(path) if path.is_file() else {}


def adaptive(work):
    return task_for(work).get('verificationPolicy') in (POLICY,PROGRESS_POLICY,FINAL_POLICY)


def renewable(work):
    return task_for(work).get('verificationPolicy') in (PROGRESS_POLICY,FINAL_POLICY)


def confined(root, relative):
    file = (root / relative).resolve()
    if not file.is_relative_to(root.resolve()) or not file.is_file():
        raise ValueError('Missing or out-of-scope verification evidence: ' + str(relative))
    return file


def identity(work, mode, candidate=None, reference=None, fixed=False):
    inputs = work / 'input'
    hashes = read(work / 'input-lock.json')
    for relative, expected in hashes.items():
        if sha(confined(inputs, relative)) != expected:
            raise ValueError('Frozen input changed: ' + relative)
    task = task_for(work)
    config = read(inputs / 'config.json')
    from orfs_flow import PARAMETERS as PHYSICAL_ONLY
    # All other config values can affect elaboration, cell models or the oracle.
    config = {k: v for k, v in config.items() if k not in PHYSICAL_ONLY}
    manifest = read(work.parent / 'manifest.json')
    model_hashes = {'image':IMAGE} if candidate else {}
    payload = dict(mode=mode, fixed=fixed, task=task.get('requirementHash'), task_id=task.get('id'),
                   task_version=task.get('version'), policy=task.get('verificationPolicy'),
                   config=config, inputs={k: v for k, v in hashes.items() if k != 'config.json'},
                   tools=manifest.get('tool_identity'), pins=manifest.get('pins'), model_hashes=model_hashes,
                   candidate=sha(candidate) if candidate else None, reference=sha(reference) if reference else None,
                   controller={p.name: sha(p) for p in HERE.glob('*.py')},
                   budget=task.get('verificationBudget',BUDGET))
    if renewable(work):
        payload['observer_driver']=sha(HERE/'chipgo_progress.c')
    return hashlib.sha256(json.dumps(payload, sort_keys=True).encode()).hexdigest()


def valid_seal(job, file, key, *, allow_timeout=False):
    try:
        seal = read(confined(job, file))
        if seal['key'] != key or seal['result'] not in seal['files']:
            return None
        if any(sha(confined(job, p)) != h for p, h in seal['files'].items()):
            return None
        verdict = read(confined(job, seal['result']))
        if verdict.get('passed') is True or (allow_timeout and verdict.get('status') in ('unproved', 'budget_exhausted','verification_stalled')):
            return seal, verdict
    except (OSError, ValueError, KeyError, TypeError):
        return None
    return None


def reuse(work, out, key, *, allow_timeout=False):
    job = work.parent
    local_seal = out / 'seal.json'
    local = valid_seal(job, local_seal, key, allow_timeout=allow_timeout)
    if local:
        return local[1]
    pattern = 'attempt-*/verification-*/gate/seal.json' if out.name=='gate' else f'attempt-*/{out.name}/seal.json'
    for seal_file in sorted(job.glob(pattern), reverse=True):
        if seal_file == local_seal:
            continue
        cached = valid_seal(job, seal_file, key, allow_timeout=allow_timeout)
        if cached:
            seal, verdict = cached
            verdict = {**verdict, 'reuse': dict(source=seal['result'], seal_sha256=sha(seal_file))}
            result = out / 'verdict.json'
            save(result, verdict)
            save(out / 'seal.json', dict(key=key, result=result.relative_to(job).as_posix(),
                                         files={**seal['files'], seal_file.relative_to(job).as_posix():sha(seal_file),
                                                result.relative_to(job).as_posix():sha(result)}))
            return verdict
    return None


def seal(work, out, key, verdict, files=()):
    result = out / 'verdict.json'
    save(result, verdict)
    job = work.parent
    save(out / 'seal.json', dict(key=key, result=result.relative_to(job).as_posix(),
                                 files={p.relative_to(job).as_posix(): sha(p) for p in {*files, result} if p.is_file()}))
    return verdict


class Progress:
    def __init__(self, work, stage):
        self.path = work / 'verification-progress.json'
        self.stage = stage
        self.started = time.monotonic()
        self.sampled = 0
        self.samples = []

    def publish(self, **fields):
        save(self.path, dict(stage=self.stage, elapsed_seconds=round(time.monotonic()-self.started, 2), **fields))

    def __call__(self, log):
        if time.monotonic()-self.sampled < 2:
            return
        self.sampled = time.monotonic()
        with log.open('rb') as stream:
            stream.seek(max(0, log.stat().st_size-16000))
            text = stream.read().decode(errors='replace')
        rows = re.findall(r'^CHIPGO_PROGRESS\s+cycles=(\d+)\s+checks=(\d+)(?:\s+total_cycles=(\d+))?', text, re.M)
        if rows:
            cycles, checks, total = rows[-1]
            cycles, checks, total = int(cycles), int(checks), int(total) if total else None
            if not self.samples or cycles != self.samples[-1][1]:
                self.samples.append((self.sampled, cycles, checks, total))
                self.samples = self.samples[-3:]
            self.publish(cycles=cycles, checks=checks, total_cycles=total)
        else:
            self.publish(log_bytes=log.stat().st_size)


def rtl(work, out, *, fixed=False, timeout=None):
    key = identity(work, 'rtl', fixed=fixed)
    cached = reuse(work, out, key)
    if cached:
        return cached
    monitor = Progress(work, 'rtl_simulation')
    monitor.publish()
    verdict = functional(work/'input', out, acceptance=fixed, execution_timeout=timeout, monitor=monitor)
    expected = verdict.get('expected_checks')
    if expected is not None and verdict.get('observed_checks') != expected:
        verdict.update(passed=False, contract_mismatch='test_count')
    monitor.publish(status='passed' if verdict.get('passed') else 'failed', checks=verdict.get('observed_checks'))
    return seal(work, out, key, verdict, out.glob('*.log'))


def checked_rtl(work, out, *, fixed=False):
    try:
        cached = valid_seal(work.parent, out/'seal.json', identity(work, 'rtl', fixed=fixed))
    except (OSError, ValueError, KeyError, TypeError):
        cached = None
    if cached:
        return cached[1]
    return dict(passed=False, error='RTL verification receipt missing, failed or changed')


from controller_runtime import PHYSICAL_POLICY as PHYSICAL_POLICY, physical_only as physical_only

def previous_timeout(work, key, *, final=False):
    """Follow the session-authorized supersession chain, never a user path."""
    job = work.parent
    seen = {job.name}
    pattern = 'attempt-*/verification-*/gate/seal.json' if final else 'attempt-*/synthesis-functional/seal.json'
    for _ in range(64):
        prior = (read(job/'manifest.json').get('harness') or {}).get('supersedes')
        if not isinstance(prior, str) or not re.fullmatch(r'dsh-\d+-[0-9a-f]+', prior) or prior in seen:
            return None
        seen.add(prior)
        job = job.parent/prior
        if not (job/'manifest.json').is_file():
            return None
        for file in job.glob(pattern):
            cached = valid_seal(job, file, key, allow_timeout=True)
            if cached and cached[1].get('status') in ('unproved','budget_exhausted','verification_stalled'):
                return dict(run=prior, source=cached[0]['result'], sha256=sha(file))
    return None


@contextmanager
def proof_mounts(out):
    # The controller wrapper already passes the host UID to Docker. Direct
    # Linux runs also need it, except on a rootless daemon which maps UID 0.
    managed = bool(os.environ.get('CHIPGO_DOCKER_USER'))
    direct = not managed and sys.platform == 'linux' and os.getuid() != 0
    if direct:
        security = json.loads(subprocess.check_output(
            ['docker', 'info', '--format', '{{json .SecurityOptions}}'], timeout=15))
        direct = 'name=rootless' not in (security or [])
    if not (direct or managed):
        yield ['--mount', 'type=volume,destination=/scratch,volume-nocopy']
        return
    # An empty Docker volume belongs to root. Give each non-root proof a
    # private, disk-backed directory, also removed on timeouts and failures.
    user = ['--user', f'{os.getuid()}:{os.getgid()}', '-e', 'HOME=/tmp'] if direct else []
    with tempfile.TemporaryDirectory(dir=out, prefix='.eqy-') as scratch:
        yield [*user, '-v', f'{scratch}:/scratch:rw']


def eqy(work, out, candidate, reference, seconds, *, group_output_buses=False, largest_partitions_first=False, cells=None):
    out.mkdir(parents=True)
    log = out / 'execution.log'
    job_dir = work.parent
    policy = resource_policy()
    name = 'chipgo-eqy-' + uuid.uuid4().hex
    argv = ['docker','run','--name',name,'--network','none','--read-only','--cap-drop=ALL',
            '--security-opt','no-new-privileges','--pids-limit','512',*docker_resources(policy),
            '--tmpfs','/tmp:rw,nosuid,size=256m',
            '-e','TMPDIR=/scratch','-e',f'CHIPGO_ORFS_PROFILE={ORFS_PROFILE}','-w','/out',
            '-v',f'{job_dir}:/job:ro','-v',f'{out}:/out:rw','-v',f'{HERE}:/repo/desktop/eda:ro',
            '--entrypoint','python3',IMAGE,'/repo/desktop/eda/formal_equivalence.py',
            '--input','/job/'+(work/'input').relative_to(job_dir).as_posix(),
            '--candidate','/job/'+candidate.resolve().relative_to(job_dir).as_posix(),
            '--output','/out','--jobs',str(policy['cpus'])]
    if reference:
        argv += ['--reference','/job/'+reference.resolve().relative_to(job_dir).as_posix()]
    if group_output_buses:
        argv += ['--group-output-buses']
    if largest_partitions_first:
        argv += ['--largest-partitions-first']
    progress = Progress(work, 'formal_equivalence')
    lease = None if cells is None else make_lease(work,out,'formal_equivalence',cells,candidate,reference=reference)
    if not lease:
        progress.publish()

    def monitor():
        if time.monotonic()-progress.sampled < 2:
            return
        progress.sampled = time.monotonic()
        current = partitions(out)
        if current['partitions_failed']:
            return dict(failure_category='formal_counterexample', reason='EQY partition produced a counterexample')
        fields=dict(log=log.relative_to(job_dir).as_posix(),**current)
        if lease:
            counters, phase=formal_sample(out,current)
            return lease.observe(counters,subphase=phase,**fields)
        progress.publish(**fields)

    with proof_mounts(out) as mounts:
        argv[2:2] = mounts
        execution = command(argv, log, timeout=seconds, monitor=monitor)
    status = read(out/'proof-result.json') if (out/'proof-result.json').is_file() else {}
    code = execution['returncode']
    witnesses = [p for pattern in ('**/trace*.vcd','**/trace.aiw') for p in (out/'proof/strategies').glob(pattern)]
    current = partitions(out)
    category = formal_outcome(execution, status, current, bool(witnesses), (out/'proof/PASS').is_file())
    result = dict(passed=category=='proved', status=category, returncode=code, seconds=execution.get('wall_seconds',execution['seconds']),
                  output_bus_grouping=group_output_buses,
                  largest_partitions_first=largest_partitions_first,
                  phase_seconds=formal_times(out, execution), container_removed=execution.get('container_removed'),
                  error=status.get('error') or execution.get('cleanup_error') or execution.get('reason'),
                  evidence=out.relative_to(job_dir).as_posix(), log=log.relative_to(job_dir).as_posix(),
                  witnesses=[p.relative_to(job_dir).as_posix() for p in witnesses],
                  candidate_sha256=sha(candidate), reference_sha256=sha(reference) if reference else None,
                  semantics='EQY ABC PDR safe replacement, single sampled clock, async2sync reset, functional models generated from the selected platform’s pinned Liberty',
                  **current)
    progress.publish(status=category, **current)
    return result


def formal_outcome(execution, verdict, partitions, witness, pass_file):
    if witness and partitions['partitions_failed']:
        return 'counterexample'
    if execution.get('container_removed') is False:
        return 'cleanup_error'
    if execution.get('failure_category') == 'cancelled':
        return 'cancelled'
    container = execution.get('container_state') or {}
    if container.get('OOMKilled') or container.get('OOMObserved'):
        return 'resource_exhausted'
    code = execution['returncode']
    if verdict.get('status') == 'tool_error' or partitions['partitions_errors']:
        return 'tool_error'
    if execution.get('failure_category') == 'verification_stalled':
        return 'verification_stalled'
    if code == 124:
        return 'timeout'
    if code == 0 and verdict.get('passed') is True and pass_file:
        return 'proved'
    if verdict.get('status') == 'unsupported':
        return 'unsupported'
    if code != 1:
        return 'tool_error'
    return 'unproved' if verdict else 'tool_error'


def formal_times(out, execution):
    """Read wall-clock milestones emitted by the pinned EQY and its driver."""
    durations = {}
    log = out/'execution.log'
    starts = {}
    if log.is_file():
        for stamp, stage, marker in re.findall(r'^EQY\s+(\d+:\d+:\d+) \[.*?\] (read_gold|read_gate|combine|partition): (starting|finished)',
                                               log.read_text(errors='replace'), re.M):
            h,m,s = map(int, stamp.split(':'))
            clock = 3600*h + 60*m + s
            if marker=='starting':
                starts[stage]=clock
            elif stage in starts:
                durations[stage]=(clock-starts[stage])%86400
    phases = out/'formal-events.jsonl'
    if phases.is_file():
        event_times = {}
        for line in phases.read_text().splitlines():
            try:
                row= json.loads(line)
                event_times[row['event']]=row['elapsed_seconds']
            except (ValueError, KeyError):
                continue
        for stage in ('setup','solve'):
            if stage+'_start' in event_times and stage+'_end' in event_times:
                durations[stage]=round(event_times[stage+'_end']-event_times[stage+'_start'],3)
    if 'cleanup_seconds' in execution:
        durations['cleanup']=execution['cleanup_seconds']
    return durations


def partitions(out):
    root = out/'proof'
    listing = root/'partition.list'
    statuses = []
    rows = out/'partition-results.jsonl'
    if rows.is_file():
        for line in rows.read_text().splitlines():
            try: statuses.append(json.loads(line)['status'])
            except (ValueError, KeyError): continue
    total = sum(bool(l.strip()) for l in listing.read_text().splitlines()) if listing.is_file() else None
    setup = out/'setup-progress.json'
    return dict(partitions_total=total, partitions_generated=total if total is not None else len(read(setup)['generated']) if setup.is_file() else 0,
                partitions_proved=statuses.count('PASS'), partitions_failed=statuses.count('FAIL'),
                partitions_errors=statuses.count('ERROR'))


def load_smoke(work):
    task = task_for(work)
    scope = (task.get('requirements') or {}).get('gateSmoke')
    if not scope:
        return None
    inputs = work/'input'
    file = confined(inputs, 'chipgo-gate-smoke.json')
    if sha(file) != scope['manifest'] or sha(confined(inputs, scope['bench_path'])) != scope['bench_sha256']:
        raise ValueError('Frozen gate smoke input changed')
    data = read(file)
    return dict(testbench=scope['bench_path'], top=data['top'], simulator='iverilog',
                pass_marker='FUNCTIONAL_PASS', expected_checks=data['expected_checks'],
                data_files=scope['data_files'], scope='Dedicated four-state gate smoke')


def cell_count(work):
    flow=work/'input/runs/flow'
    for file in flow.glob('*-demo-signoffconstraintadmission/state_out.json'):
        return int(read(file).get('metrics',{}).get('design__instance__count',0))
    return 0


def make_lease(work,out,stage,cells,candidate,*,reference=None,command_name=None):
    candidate_hash=sha(candidate)
    reference_hash=sha(reference) if reference else None
    historical=0
    job=work.parent
    current=read(job/'manifest.json') if (job/'manifest.json').is_file() else {}
    seen=set()
    while job not in seen and len(seen)<64:
        seen.add(job)
        receipts=[*job.glob('attempt-*/synthesis-functional/seal.json'),
                  *job.glob('attempt-*/verification-*/gate/seal.json')]
        for file in receipts:
            previous=valid_seal(job,file,read(file).get('key'),allow_timeout=True)
            if not previous:
                continue
            row=previous[1]
            formal=row.get('formal') or {}
            if row.get('netlist_sha256')!=candidate_hash or formal.get('reference_sha256')!=reference_hash:
                continue
            if stage=='formal_equivalence':
                observed=formal.get('phase_seconds',{}).get('setup',0)
            else:
                kind='smoke' if stage=='gate_smoke' else 'full_regression'
                report=row.get(kind) or {}
                commands=[*report.get('logs',[]),report.get('simulation_execution') or {}]
                observed=max((item.get('seconds',0) for item in commands
                              if item.get('returncode')==0 and Path(item.get('log','simulation.log')).name==command_name),default=0)
            historical=max(historical,observed)
        if not (job/'manifest.json').is_file():
            break
        prior=(read(job/'manifest.json').get('harness') or {}).get('supersedes')
        if not isinstance(prior,str) or not re.fullmatch(r'dsh-\d+-[0-9a-f]+',prior):
            break
        job=job.parent/prior
        if not (job/'manifest.json').is_file():
            break
        manifest=read(job/'manifest.json')
        if any(manifest.get(key)!=current.get(key) for key in ('inputs','tool_identity','pins','task')):
            break
    return Lease(work,out,stage,cells,historical)


def simulation_lease(work,out,stage,candidate,cells,contract=None):
    task=task_for(work)
    metadata=(task.get('requirements') or {}).get('progressObserver') or {}
    observer=metadata.get('probes',{}) if contract is None else {}
    expected=(contract or {}).get('expected_checks')
    if expected is None and contract is None:
        oracle=work/'input/verification-contract.json'
        expected=read(oracle).get('expected_checks') if oracle.is_file() else None

    def start(name):
        lease=make_lease(work,out,stage,cells,candidate,command_name=name)
        rate=[]
        sim_rate=[]

        def observe():
            now=time.monotonic()
            if now-lease.sampled<2:
                return
            lease.sampled=now
            counters,fields={},dict(subphase=Path(name).stem)
            if name=='simulation.log':
                file=out/'simulator-progress.json'
                row=read(file) if file.is_file() else {}
                for key in ('scenario','checks'):
                    if row.get(key,-1)>=0:
                        counters[key]=fields[key]=row[key]
                if row.get('outputs',-1)>=0:
                    fields['outputs']=row['outputs']
                    counters['outputs/'+str(row.get('scenario'))]=row['outputs']
                if 'ticks' in row:
                    fields['simulated_ns']=round(row['ticks']*10**(row['precision']+9),3)
                    simulated=fields['simulated_ns']
                    if not sim_rate or simulated>sim_rate[-1][1]:
                        sim_rate.append((now,simulated))
                        sim_rate[:]=sim_rate[-12:]
                    if len(sim_rate)>1:
                        fields['simulated_ns_per_second']=round((sim_rate[-1][1]-sim_rate[0][1])/(sim_rate[-1][0]-sim_rate[0][0]),2)
                    if contract is None and metadata.get('watchdog_ns') and simulated <= metadata['watchdog_ns']:
                        counters['simulation_ticks']=row['ticks']
                for cycles, checks in re.findall(r'^CHIPGO_PROGRESS\s+cycles=(\d+)\s+checks=(\d+)',tail(out/name),re.M):
                    fields.update(cycles=int(cycles),checks=int(checks))
                    counters['testbench_checks']=int(checks)
                checks=fields.get('checks')
                if checks is not None and (not rate or checks>rate[-1][1]):
                    rate.append((now,checks))
                    rate[:]=rate[-12:]
                if len(rate)>1:
                    speed=(rate[-1][1]-rate[0][1])/(rate[-1][0]-rate[0][0])
                    fields['checks_per_second']=round(speed,2)
                    if expected and 0<checks<expected and speed>0:
                        fields['estimated_remaining_seconds']=round((expected-checks)/speed)
            return lease.observe(counters,**fields)
        return observe
    return dict(lease_factory=start,observer=observer)


def gate(work, out, candidate, *, reference=None, fixed=False):
    candidate = candidate.resolve()
    key = identity(work, 'gate', candidate, reference, fixed)
    cached = reuse(work, out, key, allow_timeout=True)
    if cached:
        return cached
    dynamic=renewable(work)
    prior = previous_timeout(work,key,final=out.name=='gate') if reference is None else None
    if prior:
        return seal(work, out, key, dict(passed=False, status='verification_stalled' if dynamic else 'budget_exhausted', reuse=prior,
                                         error='Identical netlist and verification conditions previously reached a verification stop'))
    out.mkdir(parents=True, exist_ok=False)
    started = time.monotonic()
    deadline = None if dynamic else started + BUDGET - CLEANUP_RESERVE
    cells=cell_count(work) if dynamic else None
    smoke_contract = load_smoke(work)
    # RTL-to-mapped proof tends to duplicate data cones across output bits.
    # Group the declared buses and get large cones into the solver early. The
    # independent routed-netlist proof keeps its existing partition strategy.
    pre_route = reference is None
    formal = eqy(work, out/'formal', candidate, reference, None if dynamic else min(PROOF_LIMIT-CLEANUP_RESERVE, deadline-time.monotonic()),
                 group_output_buses=pre_route, largest_partitions_first=pre_route,cells=cells)
    files = [out/'formal'/p for p in ('execution.log','equivalence.eqy','proof-result.json','setup-progress.json','formal-events.jsonl','partition-results.jsonl','proof/PASS','proof/partition.list')]
    result = dict(passed=False, status=formal['status'], method='formal_and_smoke', formal=formal,
                  netlist_sha256=sha(candidate), budget_seconds=None if dynamic else BUDGET)
    if formal.get('error'):
        result['error'] = formal['error']
    if formal['passed'] and smoke_contract:
        progress = Progress(work, 'gate_smoke')
        progress.publish()
        options=simulation_lease(work,out/'smoke','gate_smoke',candidate,cells,smoke_contract) if dynamic else {}
        smoke = functional(work/'input', out/'smoke', candidate, smoke_contract=smoke_contract,
                           deadline=deadline, monitor=progress, **options)
        files += [out/'smoke/verdict.json', out/'smoke/simulation.log']
        error = smoke.get('simulation_execution',{}).get('failure_category') or smoke.get('failure_category')
        result.update(smoke=smoke, passed=smoke['passed'], status='passed' if smoke['passed'] else
                      error if error in ('cancelled','cleanup_error') else 'budget_exhausted' if error=='timeout' else 'smoke_failed')
        if not smoke['passed'] and (error=='verification_stalled' or ('simulation_execution' not in smoke and not error)):
            result['smoke_unavailable_reason'] = smoke.get('error', 'No smoke simulation execution')
            fallback(work, out, candidate, fixed, deadline, result, files)
    elif formal['status'] in ('unproved','unsupported','timeout','proved','verification_stalled'):
        fallback(work, out, candidate, fixed, deadline, result, files)
    result['elapsed_seconds'] = round(time.monotonic()-started, 2)
    Progress(work, 'netlist_verification').publish(status=result['status'], verification_seconds=result['elapsed_seconds'])
    if dynamic:
        files.extend(out.glob('*/renewals.jsonl'))
        files.extend(out.glob('*/simulator-progress.json'))
        files.extend(out.glob('formal/setup-logs/*.log'))
        files.extend(out.glob('formal/proof/strategies/*/active-pdr.log'))
    return seal(work, out, key, result, files)


def fallback(work, out, candidate, fixed, deadline, result, files):
    if deadline is None:
        options=simulation_lease(work,out/'full','gate_regression',candidate,cell_count(work))
        full=functional(work/'input',out/'full',candidate,acceptance=fixed,**options)
        files.extend([out/'full/verdict.json',out/'full/simulation.log'])
        error=(full.get('simulation_execution') or {}).get('failure_category') or full.get('failure_category')
        expected=full.get('expected_checks')
        passed=full.get('passed') is True and (expected is None or full.get('observed_checks')==expected)
        result.update(passed=passed,method='full_gate_regression',full_regression=full,
                      status='passed' if passed else error or 'gate_regression_failed')
        if passed:
            result.update({k:full[k] for k in ('observed_checks','oracle_hash','coverage_evidence') if k in full})
        return
    # Keep the same full regression running after the probe only when actual
    # progress establishes that there is time to finish. No estimates from CPU load.
    if deadline-time.monotonic() < 55:
        result.update(status='budget_exhausted', fallback_reason='Insufficient time for a bounded regression probe')
        return
    probe_started = time.monotonic()
    progress = Progress(work, 'gate_regression_probe')
    progress.publish()

    def probe(log):
        progress(log)
        if progress.stage == 'gate_regression':
            return None
        if time.monotonic()-probe_started < 45:
            return None
        if regression_fits(progress.samples, probe_started, time.monotonic(), deadline):
            progress.stage = 'gate_regression'
            return None
        return dict(failure_category='budget_exhausted', reason='Full regression lacks measured progress fitting the remaining budget')

    full = functional(work/'input', out/'full', candidate, acceptance=fixed, deadline=deadline, monitor=probe)
    files += [out/'full/verdict.json', out/'full/simulation.log']
    error = full.get('simulation_execution',{}).get('failure_category') or full.get('failure_category')
    expected = full.get('expected_checks')
    passed = full.get('passed') is True and (expected is None or full.get('observed_checks') == expected)
    result.update(passed=passed, method='full_gate_regression', full_regression=full,
                  status='passed' if passed else 'budget_exhausted' if error in ('timeout','budget_exhausted') else
                  error if error in ('cancelled','cleanup_error') else 'gate_regression_failed')
    if error=='budget_exhausted':
        result['fallback_reason'] = 'Full gate regression did not demonstrate progress fitting the remaining budget'
    if passed:
        result.update({k: full[k] for k in ('observed_checks','oracle_hash','coverage_evidence') if k in full})


def regression_fits(samples, started, now, deadline):
    if len(samples) < 2:
        return False
    earlier, current = samples[-2:]
    t, cycles, checks, total = current
    prev_t, prev_cycles, prev_checks, prev_total = earlier
    if not total or total != prev_total or not (0 <= prev_cycles < cycles <= total) or checks <= prev_checks:
        return False
    if now-t > 10:
        return False
    seconds_per_cycle = max((t-prev_t)/(cycles-prev_cycles), (t-started)/cycles)
    return 1.5*(total-cycles)*seconds_per_cycle <= deadline-now

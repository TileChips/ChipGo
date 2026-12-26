"""Persist an idle bridge and reopen its exact attempt without spending an attempt."""
import json
from pathlib import Path

from tool_runtime import HERE, read, save, sha
from controller_runtime import physical_only
from resources import configure_swap


def locked_file(root, relative, digest):
    file = root / relative
    if Path(relative).is_absolute() or not file.resolve().is_relative_to(root) or sha(file) != digest:
        raise ValueError('Idle recovery evidence changed: ' + relative)
    return file


def park(bridge):
    engine = bridge.engine
    work = engine.work
    files = {work/'input-lock.json', engine.job/'manifest.json', engine.job/'events.jsonl'}
    if getattr(engine,'adapter',None):
        files.update(p for p in (work/'steps').rglob('*') if p.is_file())
    for kind in (() if getattr(engine,'adapter',None) else ('results','logs')):
        from orfs_flow import output_path
        files.update(file for file in output_path(work,engine.config,kind).rglob('*') if file.is_file())
    files.update(file for file in work.glob('*.json') if file.is_file())
    files.update((work/'checkpoints').glob('*.json'))
    # close() may refresh a previously evaluated failure verdict. Seal afterward.
    bridge.close()
    return snapshot(bridge,files,engine.job/'idle-resume.json')

def snapshot(bridge, files, receipt, pending=None):
    engine=bridge.engine
    state = {key:getattr(engine,key) for key in
             ('attempt','stage_index','physical_stage_index','phase','failed','latest_checkpoint','started')}
    state.update(plan=bridge.plan,recovery_run=getattr(bridge,'recovery_run',False),reviewed=sorted(bridge.reviewed),repairs=sorted(bridge.repairs),
                 functional_ok=bridge.functional_ok,functional_deferred=bridge.functional_deferred,
                 frontend_feedback=bridge.frontend_feedback,verdict=bool(bridge.verdict),
                 controlled_checkpoint=getattr(engine,'controlled_checkpoint',None),
                 recovery_job=engine.recovery_job.name if engine.recovery_job else None)
    save(receipt,dict(schema=1,state=state,pending=pending,files={file.relative_to(engine.job).as_posix():sha(file)
         for file in sorted(files) if file.is_file() and file.resolve().is_relative_to(engine.job)}))
    return dict(parked=True,sha256=sha(receipt))


def remote_snapshot(bridge,pending=None):
    e=bridge.engine
    files={e.job/'manifest.json',e.job/'ssh-binding.json',e.work/'input-lock.json'}
    if pending:files.add(e.work/'model-decision.json')
    from flow_contract import stages
    for stage in stages(e)[:e.physical_stage_index]:
        files.update([e.work/(stage+'-execution.json'),e.work/'checkpoints'/(stage+'.json')])
    return snapshot(bridge,files,e.job/'ssh-resume.json',pending)

def restore(bridge, engine, job, expected, session_id, *, remote=False):
    spec=read(job/'desktop-task.json')
    if spec.get('sessionId') != session_id:
        raise ValueError('Idle recovery belongs to a different session')
    receipt = read(locked_file(job,'ssh-resume.json' if remote else 'idle-resume.json',expected))
    if receipt.get('schema')!=1:
        raise ValueError('Unsupported idle recovery receipt')
    for name,digest in receipt['files'].items():
        locked_file(job,name,digest)
    manifest = read(job/'manifest.json')
    from physical_flow import registered_adapter
    profile=manifest.get('flowProfile')
    engine.adapter=registered_adapter(profile, manifest.get('flowSchema', 1))
    if not engine.adapter:
        from common import IMAGE, PINS, PLATFORM
    if not engine.adapter and (manifest['image']!=IMAGE or manifest['pins']!=PINS or manifest['tool_identity'].get('platform')!=PLATFORM):
        raise ValueError('Pinned toolchain changed since idle release')
    for name,digest in manifest['controller'].items():
        locked_file(HERE,name,digest)
    if remote:
        if not profile or profile.get('runtime')!='ssh':raise ValueError('SSH recovery requires a frozen remote profile')
        engine.remote_reconciling=True
    elif engine.adapter:
        if engine.adapter.preflight(job,manifest['timeout_per_stage'])!=manifest['tool_identity']:raise ValueError('Adapter identity changed')
    else:
        engine.check_toolchain(manifest['tool_identity']['image_id'])
    configure_swap(spec)
    snapshot = receipt['state']
    engine.flow_schema = manifest.get('flowSchema',1)
    engine.flow_profile = manifest.get('flowProfile')
    engine.job = job
    from physical_flow import project_records
    engine.project_stages = project_records(engine.adapter, spec.get('projectArtifacts'), job)
    for name in ('attempt','stage_index','physical_stage_index','phase','failed','latest_checkpoint','started','controlled_checkpoint'):
        setattr(engine,name,snapshot.get(name))
    engine.work = job/f'attempt-{engine.attempt:02d}'
    for name,digest in read(engine.work/'input-lock.json').items():
        locked_file(engine.work/'input',name,digest)
    engine.input_dir = job/'admitted-input'
    for name,digest in manifest['inputs'].items():
        locked_file(engine.input_dir,name,digest)
    engine.config=read(engine.work/'input/config.json')
    engine.inputs=manifest['inputs']
    engine.benchmark=manifest['benchmark']
    engine.mode=manifest['mode']
    engine.timeout=manifest['timeout_per_stage']
    engine.max_attempts=manifest['max_attempts']
    engine.functional_timeout=manifest.get('functional_timeout')
    engine.physical_only=physical_only(engine.work/'input')
    engine.events=[json.loads(line) for line in (job/'events.jsonl').read_text(encoding='utf-8').splitlines()]
    engine.evidence_hashes={}
    previous=snapshot.get('recovery_job')
    engine.recovery_job=job.parent/previous if previous and Path(previous).name==previous else None
    bridge.engine=engine
    bridge.recovery_run=snapshot.get('recovery_run',False)
    bridge.plan=snapshot['plan']
    bridge.reviewed=set(snapshot['reviewed'])
    bridge.repairs=set(snapshot['repairs'])
    bridge.functional_ok=snapshot['functional_ok']
    bridge.functional_deferred=snapshot['functional_deferred']
    bridge.frontend_feedback=snapshot['frontend_feedback']
    bridge.verdict=read(engine.work/'verdict.json') if snapshot['verdict'] else None
    engine.start_desktop_worker()
    return dict(restored=True,state=bridge.state(),pending=receipt.get('pending'))

"""Sealed ORFS checkpoints and verified, isolated attempt recovery."""
from toolchain import checkpoint_names
from flow_contract import STAGES, stages
import os
import re
import time
from pathlib import Path
from types import SimpleNamespace
from common import HERE, IMAGE, ORFS_LOCK_FILES, PLATFORM, copy_verified, manifest_path, read, save, sha
from floorplan_constraints import HOOKS, TCL_HELPER
from repair_policy import CONTRACT, change_plan

BOUNDARIES = CONTRACT['orfsCheckpoints']
CANONICAL_FILES = {native:canonical for canonical,native in checkpoint_names(BOUNDARIES).items()}
ORDER = list(BOUNDARIES)


def completed(engine, name):
    phases = stages(engine)
    owner = BOUNDARIES[name]['stage']
    if owner == 'cts' and 'cts' not in phases:
        return phases.index('route')
    return phases.index(owner) + int(name == owner)


def next_step(name):
    index = ORDER.index(name) + 1
    return ORDER[index] if index < len(ORDER) else 'verify'


GENERATED_HOOKS = {
    'ANTENNA_REPAIR.tcl': ('ANTENNA_BUFFER_INSET_UM', 'ANTENNA_BUFFER_PORTS', 'ANTENNA_BUFFER_MACRO_OUTPUTS', 'ANTENNA_BUFFER_MACRO_TIES'),
    'MACRO_ROWS_HALO.tcl': ('MACRO_ROWS_HALO_X', 'MACRO_ROWS_HALO_Y'),
    'GPL_PLACE_IOS.tcl': ('GPL_PLACE_IOS',),
    'ELECTRICAL_UPSIZE.tcl': ('ELECTRICAL_UPSIZE',),
}
CHECKPOINT_FILES = {
    'synthesis-admission.json', 'design-boundary.json', 'physical-evidence.json',
    'lef-export.json', 'lef-export.log', 'implementation/GLOBAL_ROUTE_RECOVERY.tcl',
    *('implementation/' + file for file in GENERATED_HOOKS),
    *('implementation/' + file for hooks in HOOKS.values() for _, file in hooks.values()),
    *(stage + '-execution.json' for stage in STAGES),
}
CHECKPOINT_DIRS = ('implementation/results/', 'implementation/logs/', 'implementation/reports/',
                 'implementation/objects/', 'input/runs/flow/final/')


def identity():
    return {name:sha(HERE/name) for name in
            (*ORFS_LOCK_FILES,'toolchain.py','orfs_flow.py','implementation-parameters.json','synth_netlist_compat.tcl','cts_repair_budget.tcl',
             'port_antenna_repair.tcl','pdn_connectivity.tcl','pdn_connectivity.py',
             'floorplan_constraints.py',TCL_HELPER,'checkpoints.py')}


def checkpoint_path(root, relative):
    """Only restore the kinds of outputs produced by seal(), never frozen inputs or control records."""
    if relative not in CHECKPOINT_FILES and not relative.startswith(CHECKPOINT_DIRS):
        raise ValueError('Invalid checkpoint evidence path: ' + relative)
    path = manifest_path(root, relative)
    if path != root.resolve() / relative:
        raise ValueError('Invalid checkpoint evidence path: ' + relative)
    return path


def validate_boundary(manifest, stage):
    base = Path('implementation/results') / PLATFORM / manifest['config']['DESIGN_NAME'] / 'base'
    expected = (base / BOUNDARIES[stage]['files'][0]).as_posix()
    if manifest.get('stage') != stage or manifest.get('odb') != expected or expected not in manifest['files']:
        raise ValueError('Invalid checkpoint stage or ODB')
    if manifest.get('schema') == 2:
        for filename in required_files(stage, base):
            if filename not in manifest['files']:
                raise ValueError('Missing checkpoint dependency: ' + filename)


def required_files(name, base):
    files = [(base / filename).as_posix() for filename in BOUNDARIES[name]['files']]
    if name == 'final_report':
        files.append(str(base/'6_report.log').replace('implementation/results/', 'implementation/logs/'))
    return files


def boundary_inventory(marker):
    # GNU find emits NUL-separated relative path, size and seconds.nanoseconds.
    fields = marker.read_bytes().decode().split('\0')
    if fields.pop() or len(fields) % 3:
        raise ValueError('Incomplete ORFS checkpoint inventory')
    files = {}
    for path, size, timestamp in zip(fields[::3], fields[1::3], fields[2::3]):
        seconds, fraction = timestamp.split('.')
        files['implementation/'+path] = (int(size), int(seconds)*10**9 + int(fraction[:9]))
        if path.startswith('results/') and Path(path).name in CANONICAL_FILES:
            alias=Path(path).with_name(CANONICAL_FILES[Path(path).name])
            files['implementation/'+alias.as_posix()]=files['implementation/'+path]
    return files


def changed_hook(relative, baseline, current):
    keys = GENERATED_HOOKS.get(relative.removeprefix('implementation/'), ())
    return any(current.get(key) != baseline.get(key) for key in keys)


def seal(engine, stage, *, cts_only=False, controller=None, partial=False):
    base = Path('implementation/results')/PLATFORM/engine.config['DESIGN_NAME']/'base'
    marks = engine.work/'implementation/boundaries'
    names = [key for key, spec in BOUNDARIES.items() if spec['stage'] == stage]
    if stage == 'route' and 'cts' not in stages(engine):
        names = ['cts_build','cts',*names]
    if cts_only or stage == 'global_route':
        names = ['cts' if cts_only else stage]
    elif partial:
        names = [key for key in names if key != stage and (marks/key).is_file()]
    cache = {}
    scripts = script_dependencies(engine.config, engine.work/'input') if names else {}
    for name in names:
        if (engine.work/'checkpoints'/(name+'.json')).exists():
            continue
        count = completed(engine, name)
        odb = BOUNDARIES[name]['files'][0]
        if not (engine.work/base/odb).is_file():
            continue
        marker = marks/name
        if name not in (stage, 'cts') and not marker.is_file() and (
                marks.exists() or name != 'global_route'):
            continue
        inventory = boundary_inventory(marker) if marker.is_file() else None
        files = {}
        if inventory is not None:
            candidates = (checkpoint_path(engine.work, rel) for rel in inventory)
        else:
            candidates = (file for kind in ('results','logs','reports','objects')
                          for file in (engine.work/'implementation'/kind).rglob('*'))
        for file in candidates:
            if not file.is_file() or file.is_symlink():
                continue
            rel = file.relative_to(engine.work).as_posix()
            if inventory is not None:
                stat = file.stat()
                if inventory[rel] != (stat.st_size, stat.st_mtime_ns):
                    continue
            elif name == 'cts' and file.name.startswith(('congestion','5','6')):
                continue
            elif name == 'global_route' and file.name.startswith(('5_2','5_3','5_route','6')):
                continue
            if rel not in cache:
                cache[rel] = sha(file)
            files[rel] = cache[rel]
        if marks.exists() and not all(rel in files and (engine.work/rel).stat().st_size
                                      for rel in required_files(name, base)):
            continue
        for file in engine.work.glob('*-execution.json'):
            phase=file.name.removesuffix('-execution.json')
            if phase not in stages(engine)[:count]:
                continue
            files[file.relative_to(engine.work).as_posix()]=sha(file)
        for basename in ('synthesis-admission.json','design-boundary.json'):
            file=engine.work/basename
            if count and file.is_file():files[basename]=sha(file)
        for filename, keys in GENERATED_HOOKS.items():
            if ORDER.index(name) < min(ORDER.index(CONTRACT['firstUse'][key]) for key in keys):
                continue
            file = engine.work/'implementation'/filename
            if file.is_file():
                files[file.relative_to(engine.work).as_posix()] = sha(file)
        for key, boundary in (('MACRO_PLACEMENTS', 'floorplan'), ('IO_PIN_GROUPS', 'placement')):
            if list(BOUNDARIES).index(name) >= list(BOUNDARIES).index(boundary) and engine.config.get(key):
                for _, filename in HOOKS[key].values():
                    file = engine.work/'implementation'/filename
                    files[file.relative_to(engine.work).as_posix()] = sha(file)
        if name == 'global_route':
            hook = engine.work/'implementation/GLOBAL_ROUTE_RECOVERY.tcl'
            if hook.is_file():
                files[hook.relative_to(engine.work).as_posix()] = sha(hook)
        if name=='signoff':
            for file in (engine.work/'input/runs/flow/final').rglob('*'):
                if file.is_file() and not file.is_symlink():
                    files[file.relative_to(engine.work).as_posix()]=sha(file)
            physical=engine.work/'physical-evidence.json'
            if physical.is_file():files['physical-evidence.json']=sha(physical)
            for basename in ('lef-export.json','lef-export.log'):
                file=engine.work/basename
                if file.is_file():files[basename]=sha(file)
        manifest=dict(schema=2 if marks.exists() else 1,stage=name,completed=count,image=IMAGE,controller=controller or identity(),
                      config=engine.config,inputs=read(engine.work/'input-lock.json'),files=files,script_uses=scripts,
                      odb=(base/odb).as_posix())
        file=engine.work/'checkpoints'/(name+'.json')
        save(file,manifest)


def script_dependencies(config, inputs, hashes=None):
    """Earlier project hooks may refer to later options or source another hook."""
    scripts = {}
    for key in CONTRACT['orfsTcl']:
        if config.get(key):
            path = config[key].removeprefix('dir::').replace('\\', '/')
            rel = Path(path).as_posix()
            file = manifest_path(inputs, rel)
            if hashes is not None and hashes.get(rel) != sha(file):
                raise ValueError('Frozen Tcl input changed: ' + rel)
            scripts[key] = file.read_text(errors='replace')
    # Follow literal references transitively. Dynamic environment lookups
    # conservatively depend on all options visible to the project.
    dependencies = {}
    for key, text in scripts.items():
        names = set(re.findall(r'\b[A-Z][A-Z_0-9]+\b', text))
        if re.search(r'env\(\s*[\[$]|array\s+(?:get|names)\s+(?:::)?env\b', text):
            names.update(CONTRACT['firstUse'])
        for other in scripts:
            if Path(config[other]).name in text:
                names.add(other)
        dependencies[key] = names & CONTRACT['firstUse'].keys()
    uses = {}
    for key in sorted(scripts, key=lambda k: ORDER.index(CONTRACT['firstUse'][k])):
        step = uses.get(key, CONTRACT['firstUse'][key])
        pending = list(dependencies[key])
        while pending:
            ref = pending.pop()
            if ref not in uses:
                uses[ref] = step
                pending.extend(dependencies.get(ref, ()))
    return uses


def first_use(changes, config=None, scripts=None):
    uses = {key: CONTRACT['firstUse'].get(key, 'canonicalize') for key in changes}
    if config:
        if config.get('ADDITIONAL_LEFS'):
            for key in ('PLACE_DENSITY','CELL_PAD_IN_SITES_GLOBAL_PLACEMENT'):
                if key in changes:
                    uses[key] = 'macro_place'
        if config.get('IO_PIN_GROUPS') and 'IO_PIN_MIN_DISTANCE_TRACKS' in changes:
            uses['IO_PIN_MIN_DISTANCE_TRACKS'] = 'global_place_skip_io'
    for key, step in (scripts or {}).items():
        if key in uses and ORDER.index(step) < ORDER.index(uses[key]):
            uses[key] = step
    return uses


def latest_allowed(changes, config=None, scripts=None):
    first = min((ORDER.index(step) for step in first_use(changes, config, scripts).values()), default=len(ORDER))
    return ORDER[first-1] if first else None


def available(engine, changes):
    current = getattr(engine, 'config', {})
    proposed = {**current, **changes}
    scripts = script_dependencies(current, engine.work/'input') if changes and hasattr(engine,'work') else {}
    limit = latest_allowed(changes, proposed, scripts)
    plan = change_plan(changes)
    controller=identity()
    rows=[]
    excluded=[]
    for attempt in sorted(engine.job.glob('attempt-*')):
        if not attempt.name[8:].isascii() or not attempt.name[8:].isdigit() or not attempt.is_dir() or attempt.is_symlink():
            continue
        manifests=list((attempt/'checkpoints').glob('*.json'))
        if not manifests:
            excluded.append(dict(attempt=int(attempt.name[8:]),reason='No sealed checkpoint manifest; legacy outputs cannot be trusted for reuse'))
        for file in manifests:
            name=file.stem
            if name not in ORDER:
                excluded.append(dict(attempt=int(attempt.name[8:]),stage=name,reason='Invalidated by proposed changes'))
                continue
            try:
                file=manifest_path(attempt,'checkpoints/'+name+'.json')
                manifest=read(file)
                validate_boundary(manifest,name)
                current=getattr(engine,'config',manifest['config'])
                proposed={**current,**changes}
                effective={key:proposed.get(key) for key in set(proposed)|set(manifest['config'])
                           if proposed.get(key)!=manifest['config'].get(key)}
                # A script can change bytes at an unchanged path. The proposed keys
                # identify edits until re-admission supplies actual frozen digests.
                for key in plan['readmission'] + plan['unsupported'] + plan['frozen']:
                    effective[key] = proposed.get(key)
                effective_limit=latest_allowed(effective, proposed, manifest.get('script_uses', scripts))
                if effective_limit is None or ORDER.index(name)>ORDER.index(effective_limit):
                    excluded.append(dict(attempt=int(attempt.name[8:]),stage=name,reason='Invalidated by effective configuration differences'))
                    continue
                if manifest['image']!=IMAGE or manifest['controller']!=controller:
                    excluded.append(dict(attempt=int(attempt.name[8:]),stage=name,reason='Tool or script identity changed'))
                    continue
                elapsed=0
                for rel in manifest['files']:
                    if rel.endswith('-execution.json'):
                        path=checkpoint_path(attempt,rel)
                        result=read(path) if path.is_file() else {}
                        elapsed+=result.get('seconds',0)
                rows.append(dict(attempt=int(attempt.name[8:]),stage=name,sha256=sha(file),
                                 checkpoint={'baseline_attempt':int(attempt.name[8:]),'checkpoint_stage':name},
                                 resume_step=next_step(name),completed_phases=manifest['completed'],estimated_saved_seconds=elapsed,
                                 remaining_phases=[*stages(engine),'verify'][manifest['completed']:],
                                 validation='All file and input hashes are rechecked before restoration'))
            except (OSError, ValueError, KeyError, TypeError, AttributeError):
                excluded.append(dict(attempt=int(attempt.name[8:]),stage=name,reason='Invalid checkpoint manifest or execution receipt'))
    rows.sort(key=lambda row:(ORDER.index(row['stage']),row['attempt']),reverse=True)
    return dict(latest_allowed=limit, first_use=first_use(changes, proposed, scripts), readmission=plan['readmission'],
                recommended=rows[0] if rows else None,checkpoints=rows,unavailable=excluded)


def seal_published_global_route(source):
    """Recover a completed ORFS substep from a failed route's published evidence."""
    folder = source/'stages/05-routing'
    manifest = read(folder/'manifest.json')
    execution = read(folder/'execution.json')
    cts = read(source/'checkpoints/cts.json')
    config = read(source/'input/config.json')
    if (manifest.get('schema') != 2 or manifest.get('stage') != 'route' or manifest.get('image') != IMAGE
            or execution.get('stage') != 'route' or execution.get('status') != 'failed'
            or execution.get('toolchain', {}).get('image') != IMAGE
            or cts.get('stage') != 'cts' or cts.get('image') != IMAGE
            or cts.get('config') != config or cts.get('inputs') != read(source/'input-lock.json')):
        raise ValueError('Global route recovery requires published failed-route and CTS evidence')
    for name, digest in identity().items():
        if name != 'checkpoints.py' and cts['controller'].get(name) != digest:
            raise ValueError('Global route checkpoint tool or script identity changed')
    for name, digest in cts['files'].items():
        file = checkpoint_path(source,name)
        if not file.is_file() or sha(file) != digest:
            raise ValueError('CTS checkpoint evidence changed: '+name)
    substeps = execution.get('tool_commands', [])
    if (not any(step.get('stage') == '5_1_grt' and step.get('seconds', 0) > 0 for step in substeps)
            or not any(step.get('stage') == '5_2_route' for step in substeps)):
        raise ValueError('Global route completion is not recorded before detailed routing')
    base = Path('implementation/results')/PLATFORM/config['DESIGN_NAME']/'base'
    required = ('route-execution.json', 'route.log', *((base/file).as_posix() for file in
                ('5_1_grt.odb', '5_1_grt.sdc', 'route.guide')))
    published = {entry['source']: entry for name, entry in manifest['files'].items()
                 if name.startswith(('outputs/', 'scripts/'))}
    if (source/'implementation/GLOBAL_ROUTE_RECOVERY.tcl').is_file():
        required += ('implementation/GLOBAL_ROUTE_RECOVERY.tcl',)
    for name in required:
        file = source/name
        record = published.get(name, {})
        if (not file.is_file() or not file.resolve().is_relative_to(source.resolve())
                or record.get('bytes') != file.stat().st_size or record.get('sha256') != sha(file)):
            raise ValueError('Published global route evidence changed or missing: '+name)
    route_result = read(source/'route-execution.json')
    if route_result.get('failure_diagnosis', {}).get('substage') not in ('5_2_route', '5_3_fillcell'):
        raise ValueError('Global route recovery requires a downstream routing failure')
    seal(SimpleNamespace(work=source, config=config, flow_schema=2 if cts.get('completed')==4 else 1), 'global_route', controller=cts['controller'])


def physical_controller(manifest):
    # A fixed power reader or supervisor can remeasure an existing layout.
    measurement = {'workload_sim.py','workload_power.py','power_window.py','power_activity.py','power.py',
                   'harness_bridge.py','stage_failure.py','checkpoints.py'}
    return {k:v for k,v in manifest['controller'].items() if k not in measurement}


def power_recovery_changes(source, target_input, old, new):
    """Only an isolated simulation workload may vary across a signoff handoff."""
    admission = source/'synthesis-admission.json'
    if not (source/'power-failure.json').is_file() or not admission.is_file() or read(admission).get('power_inputs_isolated') is not True:
        return None
    changed = {rel for rel in old.keys() | new.keys() if old.get(rel) != new.get(rel)}
    if 'task-requirements.json' in changed:
        def contract(folder):
            record = read(folder/'task-requirements.json')
            record.pop('implementationHash',None)
            return record
        if contract(source/'input') != contract(target_input):
            return None
    if any(not rel.startswith('tests/power/') and rel != 'task-requirements.json' for rel in changed):
        return None
    return sorted(changed)


def admission_changes(source, target_input, old, new, before, after):
    """Permit only declared hook bytes, implementation knobs and derived metadata."""
    changed = {key for key in before.keys() | after.keys() if before.get(key) != after.get(key)}
    if changed - CONTRACT['firstUse'].keys():
        raise ValueError('Checkpoint requires unchanged design inputs')
    paths = {}
    for config in (before, after):
        for key in CONTRACT['orfsTcl']:
            if key in config:
                rel = Path(config[key].removeprefix('dir::').replace('\\','/')).as_posix()
                paths.setdefault(rel, set()).add(key)
    different = {rel for rel in old.keys() | new.keys() if old.get(rel) != new.get(rel)}
    for rel in sorted(different, key=lambda path: path == 'benchmark-spec.json'):
        if rel == 'config.json':
            continue
        if rel in old and sha(manifest_path(source/'input', rel)) != old[rel]:
            raise ValueError('Checkpoint source input changed: '+rel)
        if rel in new and sha(manifest_path(target_input, rel)) != new[rel]:
            raise ValueError('Checkpoint input changed: '+rel)
        if rel in paths and rel.endswith('.tcl'):
            changed.update(paths[rel])
            continue
        if rel in old and rel in new and rel.endswith('.json'):
            left, right = read(source/'input'/rel), read(target_input/rel)
            if rel == 'task-requirements.json':
                left.pop('implementationHash', None)
                right.pop('implementationHash', None)
                if left == right:
                    continue
            elif rel == 'benchmark-spec.json' and changed:
                # The runner derives this digest from the admitted config, not
                # the effective attempt. All other contract/oracle fields and
                # the independent input locks must still match.
                hashes = [record.pop('config_hash', None) for record in (left, right)]
                if left == right and all(isinstance(h, str) and re.fullmatch('[0-9a-f]{64}', h) for h in hashes):
                    continue
            elif rel == 'implementation-intent.json':
                for record in (left, right):
                    record.pop('expected', None)
                if left == right:
                    continue
            elif rel == 'input-paths.json':
                def fixed(rows):
                    return [row for row in rows if row['key'].removeprefix('config.') not in CONTRACT['orfsTcl']]
                if fixed(left) == fixed(right):
                    continue
            elif (isinstance(left, dict) and isinstance(right, dict)
                  and left.get('DESIGN_NAME') == right.get('DESIGN_NAME') == before['DESIGN_NAME']
                  and 'VERILOG_FILES' in left and 'VERILOG_FILES' in right):
                keys = {k for k in left.keys() | right.keys() if left.get(k) != right.get(k)}
                # A project edit may persist an already effective repair.
                if keys <= CONTRACT['firstUse'].keys() and all(
                        key in changed or right.get(key) == after.get(key) for key in keys):
                    continue
        raise ValueError('Checkpoint inputs changed: '+rel)
    return changed


def restore(engine, target, selection, config, *, copy=True, source_job=None):
    ordinal=selection.get('baseline_attempt')
    name=selection.get('checkpoint_stage')
    last=read(source_job/'status.json')['attempt'] if source_job else engine.attempt
    if type(ordinal) is not int or not 1<=ordinal<=last or name not in BOUNDARIES:
        raise ValueError('Invalid checkpoint identity')
    source=manifest_path(source_job or engine.job,f'attempt-{ordinal:02d}')
    record=manifest_path(source,'checkpoints/'+name+'.json')
    if source_job and name == 'global_route' and not record.is_file():
        seal_published_global_route(source)
    manifest=read(record)
    validate_boundary(manifest,name)
    if manifest['inputs'] != read(manifest_path(source, 'input-lock.json')):
        raise ValueError('Checkpoint input lock changed')
    changes={key:config.get(key) for key in set(config)|set(manifest['config'])
             if config.get(key)!=manifest['config'].get(key)}
    controller=identity()
    recorded=manifest['controller']
    if source_job:
        # The serializer can change between engine admissions. The ORFS image
        # and every script that produced the checkpoint must still match.
        controller.pop('checkpoints.py')
        recorded={key:value for key,value in recorded.items() if key!='checkpoints.py'}
    if manifest['image']!=IMAGE or recorded!=controller:
        raise ValueError('Checkpoint tool or script identity changed')
    allowed = (power_recovery_changes(source,target/'input',manifest['inputs'],read(target/'input-lock.json'))
               if source_job and name == 'signoff' and (source/'power-failure.json').is_file() else None)
    if allowed and manifest['files'].get('synthesis-admission.json') != sha(source/'synthesis-admission.json'):
        raise ValueError('Power-only recovery requires a sealed workload isolation receipt')
    changed_inputs = set()
    if source_job and allowed is None:
        locked = read(target/'input-lock.json')
        changed_inputs = {rel for rel, digest in manifest['inputs'].items() if locked.get(rel) != digest}
        changed = admission_changes(source, target/'input', manifest['inputs'], locked,
                                    manifest['config'], config)
        changes.update({key:config.get(key) for key in changed})
    scripts = script_dependencies(manifest['config'], source/'input', manifest['inputs']) if changes else {}
    limit = latest_allowed(changes, config, scripts)
    if limit is None or ORDER.index(name)>ORDER.index(limit):
        raise ValueError('Checkpoint is downstream of the changed dependency')
    for rel,digest in manifest['inputs'].items():
        if rel == 'config.json' or rel in (allowed or ()):
            continue
        if source_job and rel in changed_inputs:
            continue
        if sha(manifest_path(target/'input',rel))!=digest:
            raise ValueError('Checkpoint inputs changed: '+rel)
    copied={}
    for rel,digest in manifest['files'].items():
        file=checkpoint_path(source,rel)
        destination=checkpoint_path(target,rel)
        if not file.is_file():
            raise ValueError('Checkpoint evidence changed: '+rel)
        if not copy or changed_hook(rel,manifest['config'],config):
            if sha(file)!=digest:raise ValueError('Checkpoint evidence changed: '+rel)
            continue
        copy_verified(file,destination,digest)
        copied[rel]=digest
    if not copy:
        return sha(record)
    if name == 'global_route':
        hook_name = 'implementation/GLOBAL_ROUTE_RECOVERY.tcl'
        # A global-route Make prerequisite must use the sealed bytes and an mtime
        # no newer than its ODB, or Make will silently rerun the completed substep.
        if source_job and hook_name not in copied and (source/hook_name).is_file():
            stage = read(source/'stages/05-routing/manifest.json')
            proof = stage['files'].get('scripts/GLOBAL_ROUTE_RECOVERY.tcl', {})
            hook = checkpoint_path(source,hook_name)
            digest = sha(hook)
            if (stage.get('image') != IMAGE or proof.get('source') != hook_name
                    or proof.get('sha256') != digest):
                raise ValueError('Published global route Tcl hook changed or missing')
            copy_verified(hook, checkpoint_path(target,hook_name), digest)
            copied[hook_name] = digest
        if hook_name in copied:
            hook = target/hook_name
            info = hook.stat()
            boundary_mtime = (target/manifest['odb']).stat().st_mtime_ns
            if info.st_mtime_ns > boundary_mtime:
                os.utime(hook, ns=(info.st_atime_ns, boundary_mtime))
    receipt=dict(source_attempt=ordinal,stage=name,manifest_sha256=sha(record),
                 completed=completed(engine, name), resume_step=next_step(name), files=copied)
    receipt['first_use'] = first_use(changes, config, scripts)
    receipt['review_phase'] = stages(engine)[receipt['completed']-1] if receipt['completed'] else 'input'
    if source_job:
        receipt['source_run']=source_job.name
        if allowed:
            receipt['changed_measurement_inputs']=allowed
        # Re-admission starts a new job. Retain earlier boundaries only when
        # their entire manifest is covered by the verified copy.
        metadata = dict(controller=identity(), inputs=read(target/'input-lock.json'),
                        config=config, script_uses=script_dependencies(config,target/'input'))
        save(target/'checkpoints'/(name+'.json'), {
            **manifest, **metadata, 'files':copied, 'completed':receipt['completed'],
        })
        for earlier in ORDER[:ORDER.index(name)]:
            try:
                path = manifest_path(source, 'checkpoints/'+earlier+'.json')
                if not path.is_file():
                    continue
                prefix = read(path)
                validate_boundary(prefix, earlier)
                if any(prefix[k] != manifest[k] for k in ('controller','image','config','inputs')):
                    continue
                if not prefix['files'].items() <= copied.items():
                    continue
            except (OSError, ValueError, KeyError, TypeError, AttributeError):
                continue
            save(target/'checkpoints'/(earlier+'.json'), {
                **prefix, **metadata, 'completed':completed(engine, earlier),
            })
    receipt['reused_at_ms'] = time.time_ns() // 1_000_000
    save(target/'checkpoint-reuse.json',receipt)
    return receipt


def verify_reuse(work):
    file=work/'checkpoint-reuse.json'
    if not file.is_file():return
    receipt=read(file)
    job=work.parent
    tag=receipt.get('source_run')
    if tag is not None:
        if not isinstance(tag,str) or Path(tag).name!=tag or tag in ('.','..'):
            raise ValueError('Invalid source run identity')
        prior=job.parent/tag
        session=read(job/'desktop-task.json').get('sessionId')
        if prior.is_symlink() or not session or read(prior/'desktop-task.json').get('sessionId')!=session:
            raise ValueError('Reused checkpoint belongs to a different session')
        job=prior
    ordinal=receipt['source_attempt']
    if type(ordinal) is not int or ordinal < 1 or receipt['stage'] not in BOUNDARIES:
        raise ValueError('Invalid checkpoint identity')
    source=manifest_path(job,f'attempt-{ordinal:02d}')
    manifest=manifest_path(source,'checkpoints/'+receipt['stage']+'.json')
    if sha(manifest)!=receipt['manifest_sha256']:
        raise ValueError('Reused checkpoint manifest changed')
    sealed=read(manifest)
    validate_boundary(sealed, receipt['stage'])
    if 'changed_measurement_inputs' in receipt:
        if not tag or receipt['stage'] != 'signoff':
            raise ValueError('Invalid measurement recovery boundary')
        changed = power_recovery_changes(source,work/'input',sealed['inputs'],read(work/'input-lock.json'))
        if not changed or changed != receipt['changed_measurement_inputs']:
            raise ValueError('Recovered measurement input identity changed')
    config=read(work/'input/config.json')
    expected={rel:digest for rel,digest in sealed['files'].items() if not changed_hook(rel,sealed['config'],config)}
    hook='implementation/GLOBAL_ROUTE_RECOVERY.tcl'
    if tag and receipt['stage']=='global_route' and hook in receipt['files'] and hook not in expected:
        published=read(manifest_path(source,'stages/05-routing/manifest.json'))
        proof=published['files']['scripts/GLOBAL_ROUTE_RECOVERY.tcl']
        if published.get('image')!=IMAGE or proof.get('source')!=hook:
            raise ValueError('Invalid published global route hook')
        expected[hook]=proof['sha256']
    if receipt['files']!=expected:
        raise ValueError('Reused file list differs from sealed checkpoint')
    for rel,digest in expected.items():
        if sha(checkpoint_path(source,rel))!=digest:
            raise ValueError('Reused source evidence changed: '+rel)

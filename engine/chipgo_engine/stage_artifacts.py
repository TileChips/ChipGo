"""Browsable snapshots of the seven physical stages, alongside the engine's native files."""
import json
from pathlib import Path, PurePosixPath
import re
import shlex
import shutil
import subprocess
import tarfile
from tempfile import TemporaryDirectory

from toolchain import LOCK, ENVIRONMENT, safe_path, FINISH_REPORT, ROUTE_REPORT
from common import HERE, LOCAL_IMAGE, ORFS_LOCK_FILES, ORFS_ROOT, PINS, PLATFORM as PDK, STREAM_TECH_NAME, TECHNOLOGY, read, save, sha
from floorplan_constraints import HOOKS, STAGE_REPORTS, TCL_HELPER
from lvs_blackbox import BLACKBOX_LVS_SCRIPTS
from repair_policy import CONTRACT
from project_stage_records import atomic_copy, metrics_for, reference_large

# Directory, upstream handoff, result prefix and ORFS entry scripts.
STAGES = {
    'synthesis': ('01-synthesis', (), '1_', 'synth.sh synth_canonicalize.tcl synth_preamble.tcl synth.tcl synth_odb.tcl'),
    'floorplan': ('02-floorplan-pdn', ('1_synth.odb','1_synth.sdc'), '2_', 'floorplan.tcl macro_place.tcl tapcell.tcl pdn.tcl'),
    'placement': ('03-placement', ('2_floorplan.odb','2_floorplan.sdc'), '3_', 'global_place_skip_io.tcl io_placement.tcl global_place.tcl resize.tcl detail_place.tcl'),
    'cts': ('04-clock-tree', ('3_place.odb','3_place.sdc'), '4_', 'cts.tcl'),
    'route': ('05-routing', ('4_cts.odb','4_cts.sdc'), '5_', 'global_route.tcl detail_route.tcl fillcell.tcl'),
    'extracted_sta': ('06-extraction-sta-gds', ('5_route.odb','5_route.sdc'), '6_', 'density_fill.tcl final_connect.tcl final_report.tcl final_outputs.tcl'),
    'signoff': ('07-delivery-acceptance', tuple('6_final.'+ext for ext in ('odb','sdc','gds','v','def','spef')), '', ''),
}
PLATFORM = f'platforms/{PDK}/'
FILES = TECHNOLOGY['files']
LVS = TECHNOLOGY['lvs']
BUNDLE = TECHNOLOGY.get('signoffBundle')
TECH, CELLS, LIB = (FILES[key] for key in ('techLef','cellLef','liberty'))
PLATFORM_INPUTS = {
    'synthesis': (LIB, TECH, CELLS,*TECHNOLOGY['mapping']), 'floorplan': (LIB, TECH, CELLS),
    'placement': (LIB,), 'cts': (LIB,), 'route': (LIB,),
    'extracted_sta': (LIB,FILES['streamTech'],FILES['gds'],TECH,CELLS,FILES['rcx']),
    'signoff': () if BUNDLE else (FILES['cdl'],),
}
PLATFORM_SCRIPTS = {
    'floorplan': (*TECHNOLOGY.get('floorplanScripts',('make_tracks.tcl','fastroute.tcl','tapcell.tcl')),TECHNOLOGY['pdn']),
    'route': ('fastroute.tcl',), 'signoff': () if BUNDLE else (FILES['drc'], *((LVS['deck'],) if LVS['deck'] in TECHNOLOGY['assetHashes'] else ())),
}
SHARED_SCRIPTS = ('scripts/flow.sh', 'scripts/load.tcl', 'scripts/formal_check.tcl',
                  'scripts/variables.mk', 'util/utils.mk')
METRIC_LOGS = {
    'synthesis': ('1_synth.json',), 'floorplan': ('2_4_floorplan_pdn.json', '2_1_floorplan.json'),
    'placement': ('3_5_place_dp.json', '3_4_place_resized.json'), 'cts': ('4_1_cts.json',),
    'route': (ROUTE_REPORT, '5_1_grt.json'), 'extracted_sta': (FINISH_REPORT,), 'signoff': (),
}


def initialize(work):
    root = work/'stages'
    labels = ('Logic synthesis', 'Floorplanning and PDN',
              'Placement', 'Clock tree synthesis', 'Routing',
              'Parasitic extraction and GDS generation',
              'Delivery and independent acceptance')
    lines = ['# RTL → GDSII', '', 'Each stage includes inputs, outputs and scripts. See manifest.json for sources and SHA-256.',
             'Each stage contains inputs, outputs and scripts. Its manifest records the source and SHA-256.', '']
    for (directory, _, _, _), label in zip(STAGES.values(), labels, strict=True):
        for category in ('inputs','outputs','scripts'):
            (root/directory/category).mkdir(parents=True,exist_ok=True)
        lines.append(f'- [{label}]({directory}/)')
    (root/'README.md').write_text('\n'.join(lines)+'\n',encoding='utf-8')


def upstream_files():
    names = {'Makefile', 'util/def2stream.py', PLATFORM+'config.mk', PLATFORM+'setRC.tcl',
             *SHARED_SCRIPTS}
    if FILES['license']:
        names.add(PLATFORM+FILES['license'])
    for _, _, _, scripts in STAGES.values():
        names.update('scripts/'+name for name in scripts.split())
    for group in (PLATFORM_INPUTS, PLATFORM_SCRIPTS):
        for entries in group.values():
            names.update(PLATFORM+entry for entry in entries)
    aliases = LOCK.get('scripts',{})
    if any(name not in names or not name.startswith(('scripts/','util/')) or not safe_path('/'+value)
           for name,value in aliases.items()):
        raise ValueError('Invalid ORFS script mapping')
    upstream = {aliases.get(name,name):name for name in names}
    if len(upstream)!=len(names):
        raise ValueError('Ambiguous ORFS script mapping')
    return upstream


def snapshot_tools(work):
    """Read immutable upstream files from the exact execution image once per attempt."""
    target = work/'stage-toolchain'
    if target.is_dir():
        return target
    upstream = upstream_files()
    env = PurePosixPath(ENVIRONMENT)
    with TemporaryDirectory(dir=work,prefix='.stage-tools-') as directory:
        folder=Path(directory)
        archive=folder/'tools.tar'
        with archive.open('wb') as output:
            subprocess.run(['docker','run','--rm','--pull=never','--network=none','--platform',LOCK['architecture'],'--entrypoint','tar',
                            LOCAL_IMAGE,'-C',ORFS_ROOT+'/flow',*(['-h'] if TECHNOLOGY['followAssetLinks'] else []),'-cf','-',*sorted(upstream),
                            '-C',ORFS_ROOT,'LICENSE_BUILD_RUN_SCRIPTS','-C',str(env.parent),env.name],
                           check=True,stdout=output,timeout=120)
        tree=folder/'tree'
        with tarfile.open(archive) as tar:
            requested=set(upstream) | {'LICENSE_BUILD_RUN_SCRIPTS',env.name}
            included={member.name.rstrip('/'):member for member in tar.getmembers()}
            if not requested <= included.keys():
                raise ValueError('Pinned stage inputs are missing from the toolchain archive')
            for name,member in sorted(included.items()):
                file=tree/('env.sh' if name==env.name else upstream.get(name,name))
                if not file.resolve().is_relative_to(tree.resolve()) or not (member.isfile() or member.isdir()):
                    raise ValueError('Unexpected toolchain archive member: '+name)
                if member.isdir():
                    continue
                file.parent.mkdir(parents=True,exist_ok=True)
                with tar.extractfile(member) as stream, file.open('wb') as out:
                    shutil.copyfileobj(stream,out)
        tree.rename(target)
    return target


def stage_tcl_fields(stage):
    if stage == 'signoff':
        return set()
    fields = {'PLATFORM_TCL','SET_RC_TCL','LAYER_PARASITICS_FILE'}
    if stage == 'synthesis':
        fields.update(('PRE_SYNTH_TCL','POST_SYNTH_TCL','SYNTH_CANONICALIZE_TCL'))
    if stage == 'floorplan':
        fields.update(('MAKE_TRACKS','FASTROUTE_TCL','FOOTPRINT_TCL','MACRO_PLACEMENT_TCL',
                       'MACRO_WRAPPERS','PDN_TCL','TAPCELL_TCL','IO_CONSTRAINTS'))
    for script in STAGES[stage][3].split():
        fields.update(f'{when}_{Path(script).stem.upper()}_TCL' for when in ('PRE','POST'))
    return fields.intersection(CONTRACT['orfsTcl'])


def index_stage(work, config, stage, *, project=None, status=None, result=None, index_error=None):
    name, handoff, prefix, entries = STAGES[stage]
    folder=work/'stages'/name
    paths={}
    for category in ('inputs','outputs','scripts'):
        (folder/category).mkdir(parents=True,exist_ok=True)
    if status in ('not_run', 'running') or index_error:
        write_stage(work, folder, stage, paths, project, status,
                    {**(result or {}), **({'artifact_error': index_error} if index_error else {})}, (), handoff)
        return
    tools=snapshot_tools(work)
    def copy(category, source, relative=None):
        if not source.is_file():
            return
        dest=folder/category/(relative or source.name)
        digest = project.digest(source) if project else sha(source)
        origin=source.relative_to(work).as_posix() if source.is_relative_to(work) else 'engine/'+source.relative_to(HERE).as_posix()
        record = dict(source=origin,bytes=source.stat().st_size,sha256=digest)
        role = {'inputs':'stage_input', 'outputs':'stage_output', 'scripts':'toolchain_or_run_script'}[category]
        if category == 'inputs' and source.name in handoff:
            role = 'previous_stage_handoff'
            record['from_stage'] = list(STAGES)[list(STAGES).index(stage)-1]
        if category == 'outputs' and relative and Path(relative).parts[0] == 'results':
            role = 'implementation_result'
            downstream = list(STAGES)[list(STAGES).index(stage)+1]
            if source.name in STAGES[downstream][1]:
                record['used_by_stage'] = downstream
        if category == 'scripts':
            role = 'pinned_toolchain_script' if source.is_relative_to(tools) else 'chipgo_or_generated_script'
            if source.is_relative_to(work/'input'):
                role = 'project_script'
        record['role'] = role
        if project and source.is_relative_to(work) and category != 'scripts' and reference_large(source):
            record.update(project.reference(source, digest), name=dest.name)
            dest=dest.with_name(dest.name+'.ref.json')
            save(dest,record)
        else:
            atomic_copy(source,dest)
            record['storage']='file'
        paths[dest.relative_to(folder).as_posix()]=record
    base=Path(PDK)/config['DESIGN_NAME']/'base'
    impl=work/'implementation'
    results=impl/'results'/base
    copy('inputs',impl/'config.mk')
    copy('inputs',work/'checkpoint-reuse.json')
    if stage=='synthesis':
        for rel in read(work/'input-lock.json'):
            copy('inputs',work/'input'/rel,Path('design')/rel)
    for file in handoff:
        copy('inputs',results/file)
    for file in PLATFORM_INPUTS[stage]:
        source=tools/PLATFORM/file
        if source.is_dir():
            for item in sorted(source.glob('*.gds')):
                copy('inputs',item,Path('platform')/file/item.name)
        else:
            copy('inputs',source,Path('platform')/file)
    for key in sorted(stage_tcl_fields(stage).intersection(config)):
        rel = Path(config[key].removeprefix('dir::').replace('\\','/'))
        if rel.is_absolute() or '..' in rel.parts or rel.suffix != '.tcl':
            raise ValueError('Unexpected project Tcl input: '+key)
        copy('scripts',work/'input'/rel,Path('design')/rel)
        copy('scripts',impl/('combined_'+key+'.tcl'))
    for file in entries.split():
        copy('scripts',tools/'scripts'/file)
    copy('scripts',tools/'LICENSE_BUILD_RUN_SCRIPTS')
    if FILES['license']:
        copy('inputs',tools/PLATFORM/FILES['license'],'platform/LICENSE')
    if stage!='signoff':
        copy('scripts',tools/'Makefile')
        copy('scripts',tools/'env.sh')
        for script in SHARED_SCRIPTS:
            copy('scripts', tools/script, script)
        copy('scripts',tools/PLATFORM/'config.mk','platform/config.mk')
        copy('scripts',tools/PLATFORM/'setRC.tcl','platform/setRC.tcl')
    for file in PLATFORM_SCRIPTS.get(stage,()):
        copy('scripts',tools/PLATFORM/file,Path('platform')/file)
    if stage=='synthesis':
        copy('scripts',HERE/'synth_netlist_compat.tcl')
    if stage=='floorplan':
        copy('scripts',HERE/'pdn_connectivity.tcl')
        copy('scripts',impl/'MACRO_ROWS_HALO.tcl')
    if stage=='placement':
        copy('scripts',impl/'GPL_PLACE_IOS.tcl')
    if stage=='cts':
        copy('scripts',impl/'ANTENNA_REPAIR.tcl')
        if config.keys() & {'ANTENNA_BUFFER_PORTS', 'ANTENNA_BUFFER_MACRO_OUTPUTS', 'ANTENNA_BUFFER_MACRO_TIES'}:
            copy('scripts',HERE/'port_antenna_repair.tcl')
        if 'CTS_REPAIR_MAX_BUFFER_PERCENT' in config or config.get('CTS_DEFER_HOLD_REPAIR'):
            copy('scripts',HERE/'cts_repair_budget.tcl')
    if stage=='route':
        for file in ('ELECTRICAL_UPSIZE.tcl','GLOBAL_ROUTE_RECOVERY.tcl'):
            copy('scripts',impl/file)
        copy('outputs',results/'route.guide')
    if stage in ('floorplan','extracted_sta'):
        for file in TECHNOLOGY.get('implementationAssets',{}):
            copy('scripts',HERE/'platforms'/file,'platforms/'+file)
    if stage in STAGE_REPORTS:
        key, _ = STAGE_REPORTS[stage]
        if config.get(key):
            copy('scripts',HERE/TCL_HELPER)
            for _, filename in HOOKS[key].values():
                copy('scripts',impl/filename)
    if stage=='extracted_sta':
        copy('scripts',tools/'util/def2stream.py')
        if TECHNOLOGY['streamOverrides']:
            copy('scripts',impl/STREAM_TECH_NAME)
    if prefix:
        for kind in ('results','reports','logs'):
            for file in sorted((impl/kind/base).glob(prefix+'*')):
                copy('outputs',file,Path(kind)/file.name)
        if stage=='synthesis':
            for file in (impl/'reports'/base).glob('synth_*.txt'):
                copy('outputs',file,Path('reports')/file.name)
        if stage=='route':
            for file in (impl/'reports'/base).glob('*antennas.log'):
                copy('outputs',file,Path('reports')/file.name)
    else:
        final=work/'input/runs/flow/final'
        for file in sorted(final.glob('*/*')):
            copy('outputs',file,Path('final')/file.relative_to(final))
        copy('outputs',final/'metrics.json','final/metrics.json')
        for file in ('write_macro_lef.tcl','verify.py','klayout_stream_check.py','lvs_check.py',
                     'parallel_drc.py','well_geometry.py','workload_sim.py','workload_power.py','workload-power.tcl',
                     'lvs/write_reference.tcl','lvs/read_report.py',*BLACKBOX_LVS_SCRIPTS,*ORFS_LOCK_FILES,*LVS['integrity']):
            copy('scripts',HERE/file,file)
        if BUNDLE:
            copy('scripts',HERE/BUNDLE['file'],BUNDLE['file'])
            copy('scripts',HERE/'platform_assets.py')
        for file in ('verdict.json','physical-evidence.json','lef-export.json','verify-execution.json'):
            copy('outputs',work/file)
        copy('inputs',final/'metrics.json')
        copy('inputs',work/'input-lock.json')
        for check in sorted(work.glob('verification-[0-9]*')):
            for file in sorted(check.rglob('*')):
                copy('scripts' if file.suffix=='.tcl' else 'outputs',file,file.relative_to(work))
        if final.is_dir():
            (final/'STAGES.md').write_text('Stage inputs, outputs and scripts](../../../../stages/)\n',encoding='utf-8')
    copy('outputs',work/(stage+'-execution.json'))
    for extra in {
        'synthesis': ('synthesis-admission.json', 'rtl-functional/verdict.json'),
        'route': ('routing-progress.json',),
        'signoff': ('power-estimate.json',),
    }.get(stage, ()):
        copy('outputs', work/extra, extra)
    copy('outputs', work/(('route' if stage=='cts' else stage)+'.log'))
    sources = [str((impl/'logs'/base/file).relative_to(work)) for file in METRIC_LOGS[stage]]
    if stage == 'signoff':
        sources = ['verdict.json', 'power-estimate.json', 'input/runs/flow/final/metrics.json']
    write_stage(work,folder,stage,paths,project,status,result or {},sources,handoff)


def orfs_substeps(work, stage):
    prefix = STAGES[stage][2]
    log = 'route.log' if stage == 'cts' else stage+'.log'
    file = work/log
    if not prefix or not file.is_file():
        return []
    steps = []
    current = None
    with file.open(encoding='utf-8', errors='replace') as stream:
        for number, line in enumerate(stream,1):
            if line.startswith(ORFS_ROOT+'/flow/scripts/flow.sh '):
                argv = shlex.split(line)
                current = None
                if len(argv) >= 3 and argv[1].startswith(prefix):
                    current = dict(stage=argv[1], argv=argv, cwd=ORFS_ROOT+'/flow',
                                   source=dict(path=log, line=number))
                    steps.append(current)
            elif current is not None and line.startswith('Elapsed time: '):
                elapsed = re.match(r'Elapsed time: ([0-9]+(?::[0-9]+){1,2}(?:\.[0-9]+)?)',line)
                if elapsed:
                    seconds = 0.0
                    for field in elapsed[1].split(':'):
                        seconds = 60 * seconds + float(field)
                    current['seconds'] = round(seconds,3)
                    current['timing_source'] = dict(path=log,line=number)
                current = None
    return steps


def write_stage(work, folder, stage, paths, project, status, result, sources, handoff=()):
    manifest = dict(schema=2 if project else 1,stage=stage,image=PINS['image'],files=paths)
    if project:
        command_stage = 'route' if stage == 'cts' else stage
        trace = work/f'{command_stage}-commands.jsonl'
        commands = []
        if trace.is_file():
            for line in trace.read_text(encoding='utf-8').splitlines():
                try:
                    commands.append(json.loads(line))
                except ValueError:
                    continue  # An interrupted command may leave a partial final line.
        substeps = orfs_substeps(work,stage) if status not in ('not_run','running','reused') else []
        execution = dict(schema=1, stage=stage, status=status, commands=commands,
                         tool_commands=substeps,
                         command_scope=command_stage, toolchain=PINS,
                         **{key:result[key] for key in ('returncode','seconds','failure_category','error','reason',
                                                       'result_status','acceptance_id','passed','artifact_error') if key in result})
        if stage == 'cts':
            execution.pop('seconds', None)  # The shared route command duration is not CTS duration.
            execution['note'] = 'CTS is invoked by the pinned ORFS route target.'
        if stage in ('cts','route') and substeps and all('seconds' in step for step in substeps):
            execution['seconds'] = round(sum(step['seconds'] for step in substeps),3)
            execution['time_scope'] = 'tool_substeps'
        elif stage == 'route' and 'seconds' in execution:
            execution['time_scope'] = 'route_command_including_cts'
        if status == 'reused' and (work/'checkpoint-reuse.json').is_file():
            execution['checkpoint'] = read(work/'checkpoint-reuse.json')
        save(folder/'execution.json',execution)
        save(folder/'metrics.json',metrics_for(work,stage,status,sources,execution))
        manifest.update(status=status, execution='execution.json', metrics='metrics.json',
                        expected_handoff=[dict(path=name, status='available' if any(
                            row.get('name', Path(key).name) == name and key.startswith('inputs/')
                            for key,row in paths.items()) else 'unavailable') for name in handoff])
        if 'artifact_error' in result:
            manifest['artifact_error'] = result['artifact_error']
    save(folder/'manifest.json',manifest)
    name = folder.name
    lines=['# '+name,'','Stage inputs, outputs and entry scripts.','']
    if project:
        lines.extend([f'Status: `{status}`', '',
                      '[Execution](execution.json) · [Metrics](metrics.json)', '',
                      'Large files use .ref.json references to the run originals.', ''])
    for category in ('inputs','outputs','scripts'):
        lines.extend(['## '+category,''])
        lines.extend('- ['+file+']('+file.replace(' ','%20')+')'
                     + (' · '+paths[file]['role'] if project else '')
                     for file in sorted(paths) if file.startswith(category+'/'))
        lines.append('')
    (folder/'README.md').write_text('\n'.join(lines),encoding='utf-8')
    if project:
        project.publish(work,folder,manifest)

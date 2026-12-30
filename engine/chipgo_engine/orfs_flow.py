"""Pinned ORFS flow commands and normalized evidence."""
import hashlib
import json
import math
import os
import re
import shlex
import shutil
import subprocess
import time
from pathlib import Path
from tempfile import TemporaryDirectory
from uuid import uuid4
from toolchain import checkpoint_names, expose_checkpoints, OPENROAD, YOSYS, LOCK, MAKE_ENV, metric as raw_metric, ROUTE_REPORT, FINISH_REPORT
from common import HERE, IMAGE, LOCAL_IMAGE, LIBRARY, ORFS_ROOT, PLATFORM, PLATFORM_DIR, PINS, STREAM_TECH_NAME, TECHNOLOGY, command, docker, read, save, sha
from file_lock import exclusive_lock
from floorplan_constraints import CONSTRAINT_KEYS, HOOKS, STAGE_REPORTS, TCL_HELPER, hook_commands, validate_constraint
from platform_assets import rule_bundle
from repair_policy import ALIASES, CONTRACT, IMPLEMENTATION, NUMERIC as NUMERIC_RANGES, canonical_parameters, channel_size
from physical_repair import library_replacements, valid_repair
from routing_progress import OrfsRouteMonitor, congestion_reports, final_congestion, route_progress

STAGE_TARGETS = {'synthesis': 'synth', 'floorplan': 'floorplan', 'placement': 'place', 'cts': 'cts',
                 'route': 'route', 'extracted_sta': 'finish'}
NATIVE_FILES = checkpoint_names(CONTRACT['orfsCheckpoints'])
STAGE_TARGETS.update(LOCK.get('targets',{}))
CHECKPOINTS = dict(synthesis='1_synth.odb', floorplan='2_floorplan.odb',
                   placement='3_place.odb', cts='4_cts.odb', route='5_route.odb', extracted_sta='6_final.odb')
ARTIFACTS = {'gds': '.gds', 'nl': '.v', 'def': '.def', 'odb': '.odb', 'sdc': '.sdc', 'spef': '.spef'}
METRICS_SCHEMA = 4
TCL_FIELDS = frozenset(CONTRACT['orfsTcl'])
INPUT_FIELDS = frozenset(CONTRACT['frozen'] + CONTRACT['readmission'])
PARAMETERS = frozenset(IMPLEMENTATION)
GRT_REPAIR_MARGINS = {'GRT_CAP_MARGIN_PCT': 'CAP_MARGIN', 'GRT_SLEW_MARGIN_PCT': 'SLEW_MARGIN'}
GRT_REPAIR_MARGINS.update({alias: GRT_REPAIR_MARGINS[key] for alias, key in ALIASES.items()})
DEFAULT_DENSITY = .55
DEFAULT_FLOORPLAN = {'CORE_UTILIZATION': 35, 'CORE_MARGIN': 4}
ANTENNA_HOOKS = {
    'ANTENNA_BUFFER_PORTS': 'chipgo_buffer_port',
    'ANTENNA_BUFFER_MACRO_OUTPUTS': 'chipgo_buffer_macro_output',
    'ANTENNA_BUFFER_MACRO_TIES': 'chipgo_buffer_macro_tie',
}
ROW_HALOS = ('MACRO_ROWS_HALO_X', 'MACRO_ROWS_HALO_Y')


def effective_parameters(config):
    """Include implicit ORFS defaults and preserve values passed through Tcl hooks."""
    values = {key: number(config[key]) for key in NUMERIC_RANGES if key in config}
    if 'MAX_ROUTING_LAYER' in config:
        values['MAX_ROUTING_LAYER'] = config['MAX_ROUTING_LAYER']
    if 'RTLMP_MIN_CHANNEL_SIZE' in config:
        values['RTLMP_MIN_CHANNEL_SIZE'] = channel_size(config['RTLMP_MIN_CHANNEL_SIZE'])
    values.setdefault('PLACE_DENSITY', DEFAULT_DENSITY)
    if not ('DIE_AREA' in config or 'CORE_AREA' in config):
        for key, value in DEFAULT_FLOORPLAN.items():
            values.setdefault(key, value)
    if not values.get('CTS_DEFER_HOLD_REPAIR'):
        values.pop('CTS_DEFER_HOLD_REPAIR', None)
    return canonical_parameters(values)


def needs_grt_hook(config):
    return ('DRC_CELL_REPLACEMENTS' in config or 'ROUTING_LAYER_ADJUSTMENT' in config or config.get('CTS_DEFER_HOLD_REPAIR')
            or any(key in config for key in GRT_REPAIR_MARGINS))


def grt_margin_commands(config):
    # ORFS repair_design_helper reads these values after estimating routed parasitics.
    # Set them in the GRT process only. Final STA always uses the actual Liberty limits.
    return [f'set ::env({variable}) {int(config[key])}' for key, variable in GRT_REPAIR_MARGINS.items()
            if key in config]



def inspect_image():
    image = subprocess.run(['docker', 'image', 'inspect', LOCAL_IMAGE, '--format', '{{.Id}} {{.Os}}/{{.Architecture}}'],
                           capture_output=True, text=True, timeout=30)
    if image.returncode or image.stdout.split() != [LOCAL_IMAGE, PINS['architecture']]:
        raise RuntimeError('Pinned ORFS image unavailable or identity differs. Run the environment check.')
    for asset,digest in TECHNOLOGY.get('implementationAssets',{}).items():
        if sha(HERE/'platforms'/asset)!=digest:
            raise ValueError(f'{PLATFORM} implementation asset does not match its lock: {asset}')
    rule_bundle()
    return PINS['image_id']


def verify_assets(output):
    actual = {name:digest for digest,name in (line.split(maxsplit=1) for line in output.splitlines())}
    if actual != TECHNOLOGY['assetHashes']:
        raise ValueError(f'{PLATFORM} assets do not match the pinned ORFS image')


def check_image():
    identity = inspect_image()
    assets = TECHNOLOGY['assetHashes']
    hashes = subprocess.run(['docker','run','--rm','--pull=never','--network','none',
        '--platform',LOCK['architecture'],'--workdir',str(PLATFORM_DIR),'--entrypoint','sha256sum',LOCAL_IMAGE,*assets],
        capture_output=True,text=True,timeout=45)
    if hashes.returncode:
        raise ValueError(f'Cannot verify {PLATFORM} assets in the pinned ORFS image')
    verify_assets(hashes.stdout)
    return identity


def number(value):
    return value if type(value) in (int, float) and math.isfinite(value) else None


def area(value):
    values = [float(v) for v in (value.split() if isinstance(value, str) else value)]
    if len(values) != 4 or not all(math.isfinite(v) for v in values) or values[0] >= values[2] or values[1] >= values[3]:
        raise ValueError('Invalid DIE_AREA or CORE_AREA rectangle')
    return values


def input_path(root, value, *, directory=False):
    if not isinstance(value, str) or not re.fullmatch(r'(?:dir::)?[A-Za-z0-9_./-]+', value.replace('\\','/')):
        raise ValueError('Use a project-relative input path such as src/top.v or dir::src/top.v: ' + str(value))
    relative = value.removeprefix('dir::').replace('\\','/')
    target = (root/relative).resolve()
    if Path(relative).is_absolute() or '..' in Path(relative).parts or not target.is_relative_to(root.resolve()):
        raise ValueError('Input path escapes the frozen snapshot')
    if not (target.is_dir() if directory else target.is_file()):
        raise ValueError('Frozen input is missing: ' + relative)
    return '/input/' + Path(relative).as_posix()


def macro_view_paths(config, root, field, suffix):
    paths = config.get(field, [])
    if not isinstance(paths, list) or any(
        not isinstance(path, str) or not path.endswith(suffix) for path in paths
    ):
        raise ValueError(f'{field} requires a list of project-relative {suffix} files')
    return [input_path(root, path) for path in paths]


def lvs_mode(config):
    """Choose the scope from frozen inputs, never from a failed comparison."""
    requested = config.get('LVS_MODE', 'auto')
    if requested not in ('auto', 'full', 'macro_blackbox'):
        raise ValueError('LVS_MODE must be auto, full or macro_blackbox')
    if config.get('ADDITIONAL_CDL'):
        if requested == 'macro_blackbox':
            raise ValueError('LVS_MODE=macro_blackbox cannot discard declared ADDITIONAL_CDL')
        return 'full'
    if requested == 'full' and (config.get('ADDITIONAL_GDS') or config.get('ADDITIONAL_LEFS')):
        raise ValueError('LVS_MODE=full requires ADDITIONAL_CDL for macro views')
    supported = PLATFORM == 'nangate45' and all(config.get(key) for key in
                                                ('ADDITIONAL_LEFS', 'ADDITIONAL_LIBS', 'ADDITIONAL_GDS'))
    if requested == 'macro_blackbox' and not supported:
        raise ValueError('Macro black-box LVS requires Nangate45 and macro LEF, Liberty and GDS views')
    return 'macro_blackbox' if supported else 'full'


def project_scripts(config, root, rows, folder):
    # SET_RC_TCL is listed in variables.yaml, but load.tcl only reads LAYER_PARASITICS_FILE.
    if 'SET_RC_TCL' in config and 'LAYER_PARASITICS_FILE' in config:
        raise ValueError('Specify only one layer parasitics script')
    locked = TECHNOLOGY.get('makeVariables', {})
    for key in sorted(TCL_FIELDS.intersection(config)):
        target = 'LAYER_PARASITICS_FILE' if key == 'SET_RC_TCL' else key
        script = input_path(root, config[key])
        if not script.endswith('.tcl'):
            raise ValueError(key+' requires a project-relative .tcl file')
        from tcl_preflight import validate_tcl
        validate_tcl((root/script.removeprefix('/input/')).read_text(encoding='utf-8'), PLATFORM, key)
        internal = locked.get(target) or rows.get(target)
        if internal:
            if not target.startswith(('PRE_', 'POST_')):
                raise ValueError(f'{target} is pinned by the {PLATFORM} platform')
            # Run the built-in setup first, and the built-in verification last.
            order = [internal, script] if target.startswith('PRE_') else [script, internal]
            filename = 'combined_'+target+'.tcl'
            if folder is not None:
                freeze_script(folder/filename, ['source '+path for path in order])
            script = '/work/implementation/'+filename
        rows[target] = script


def apply_numeric_parameters(config, rows):
    canonical_parameters(config)
    for key, limits in NUMERIC_RANGES.items():
        if key in config:
            value = number(config[key])
            integer_required = IMPLEMENTATION[key]['type']=='integer'
            if value is None or not limits[0] <= value <= limits[1] or (integer_required and int(value)!=value):
                raise ValueError('ORFS parameter out of range: ' + key)
            if key=='ANTENNA_BUFFER_INSET_UM':
                if not (config.get('ANTENNA_BUFFER_PORTS') or config.get('ANTENNA_BUFFER_MACRO_OUTPUTS')):
                    raise ValueError('ANTENNA_BUFFER_INSET_UM requires port or macro output isolation')
                continue
            if key=='CTS_REPAIR_MAX_BUFFER_PERCENT':
                rows['PRE_CTS_TCL']='/repo/desktop/eda/cts_repair_budget.tcl'
            elif key=='CTS_DEFER_HOLD_REPAIR':
                if value:
                    rows['PRE_CTS_TCL']='/repo/desktop/eda/cts_repair_budget.tcl'
                    rows['PRE_GLOBAL_ROUTE_TCL']='/work/implementation/GLOBAL_ROUTE_RECOVERY.tcl'
            elif key=='ROUTING_LAYER_ADJUSTMENT' or key in GRT_REPAIR_MARGINS:
                rows['PRE_GLOBAL_ROUTE_TCL']='/work/implementation/GLOBAL_ROUTE_RECOVERY.tcl'
            elif key=='IO_PIN_MIN_DISTANCE_TRACKS':
                rows['PLACE_PINS_ARGS']=f'-min_distance {int(value)} -min_distance_in_tracks'
            else:
                rows[key] = int(value) if integer_required else value
    rows.setdefault('PLACE_DENSITY', DEFAULT_DENSITY)


def placement_controls(config, rows):
    # This ORFS build consumes per-side placement halos, not a channel variable.
    # Two facing edges each supply half the requested gap.
    if 'RTLMP_MIN_CHANNEL_SIZE' in config:
        widths = channel_size(config['RTLMP_MIN_CHANNEL_SIZE'])
        if widths is None:
            raise ValueError('Invalid RTLMP_MIN_CHANNEL_SIZE')
        rows['MACRO_PLACE_HALO'] = ' '.join(str(width / 2) for width in widths)
    if any(key in config for key in ROW_HALOS):
        rows['PRE_TAPCELL_TCL'] = '/work/implementation/MACRO_ROWS_HALO.tcl'
    if config.get('GPL_PLACE_IOS'):
        rows.setdefault('PRE_GLOBAL_PLACE_SKIP_IO_TCL', '/work/implementation/GPL_PLACE_IOS.tcl')
    rows.setdefault('POST_PDN_TCL', '/chipgo/pdn_connectivity.tcl')


def config_text(config, root, *, require_sdc=True, folder=None, probe=False):
    unknown = sorted(set(config)-INPUT_FIELDS-PARAMETERS)
    if unknown:
        raise ValueError('Unsupported ORFS configuration: ' + ', '.join(unknown))
    if config.get('PDK') != PLATFORM or config.get('STD_CELL_LIBRARY') != LIBRARY:
        raise ValueError(f'The flow requires {PLATFORM} / {LIBRARY}')
    for field in ('DESIGN_NAME', 'CLOCK_PORT'):
        if not re.fullmatch(r'[A-Za-z_][A-Za-z0-9_]*', config.get(field, '')):
            raise ValueError('Unsupported ORFS identifier: ' + field)
    if number(config.get('CLOCK_PERIOD')) is None or config['CLOCK_PERIOD'] <= 0:
        raise ValueError('The clock period must be positive')
    pnr = config.get('PNR_SDC_FILE') or config.get('SIGNOFF_SDC_FILE')
    signoff = config.get('SIGNOFF_SDC_FILE') or pnr
    if pnr is not None and input_path(root,pnr) != input_path(root,signoff):
        raise ValueError('ORFS uses one frozen SDC for implementation and post-route STA')
    inputs = config.get('VERILOG_FILES')
    if not isinstance(inputs, list) or not inputs:
        raise ValueError('ORFS requires at least one RTL file')
    rows = {'PLATFORM': PLATFORM, 'DESIGN_NAME':config['DESIGN_NAME'],
            'VERILOG_FILES':' '.join(input_path(root, f) for f in inputs),
            'SYNTH_HIERARCHICAL': 0, 'LEC_CHECK': 0}
    lefs = macro_view_paths(config, root, 'ADDITIONAL_LEFS', '.lef')
    libs = macro_view_paths(config, root, 'ADDITIONAL_LIBS', '.lib')
    gds = macro_view_paths(config, root, 'ADDITIONAL_GDS', '.gds')
    macro_view_paths(config, root, 'ADDITIONAL_CDL', '.cdl')
    lvs_mode(config)
    if lefs:
        rows['ADDITIONAL_LEFS'] = ' '.join(lefs)
        # The platform asset extends the pinned default grid only for macros
        # whose pin geometry needs a direct supply connection.
        grid = f'{PLATFORM}/macro_grid.tcl'
        if 'PDN_TCL' not in config and grid in TECHNOLOGY.get('implementationAssets', {}):
            rows['PDN_TCL'] = '/chipgo/' + grid
    if libs:
        rows['ADDITIONAL_LIBS'] = ' '.join(libs)
    if gds:
        rows['ADDITIONAL_GDS'] = ' '.join(gds)
        rows['GDS_ALLOW_EMPTY'] = ''
    rows['LIB_FILES'] = ' '.join([f'{PLATFORM_DIR.as_posix()}/{TECHNOLOGY["files"]["liberty"]}', *libs])
    if pnr is not None or require_sdc:
        rows['SDC_FILE']=input_path(root,pnr)
    if config.get('VERILOG_INCLUDE_DIRS'):
        rows['VERILOG_INCLUDE_DIRS'] = ' '.join(input_path(root, f, directory=True) for f in config['VERILOG_INCLUDE_DIRS'])
    if 'SYNTH_HDL_FRONTEND' in config:
        if config['SYNTH_HDL_FRONTEND'] != 'slang':
            raise ValueError('SYNTH_HDL_FRONTEND must be slang when specified')
        rows['SYNTH_HDL_FRONTEND'] = 'slang'
    apply_numeric_parameters(config, rows)
    for key in CONSTRAINT_KEYS:
        if key in config:
            validate_constraint(key, config[key])
        if config.get(key):
            rows.update({hook: '/work/implementation/'+filename for hook, (_, filename) in HOOKS[key].items()})
    placement_controls(config, rows)
    repairs = dict.fromkeys(ANTENNA_HOOKS, 'POST_CTS_TCL')
    repairs.update(dict.fromkeys(('ELECTRICAL_UPSIZE','DRC_CELL_REPLACEMENTS'), 'PRE_GLOBAL_ROUTE_TCL'))
    for key,hook in repairs.items():
        if key in config:
            if key not in TECHNOLOGY['cellRepairs']:
                raise ValueError(f'{PLATFORM} does not support the cell-specific repair {key}')
            if key in ('ANTENNA_BUFFER_MACRO_OUTPUTS', 'ANTENNA_BUFFER_MACRO_TIES') and 'BUF_X4' in config.get('ADDITIONAL_DONT_USE_CELLS', []):
                raise ValueError(f'{key} needs BUF_X4, excluded by frozen library policy')
            if key in ('ELECTRICAL_UPSIZE','DRC_CELL_REPLACEMENTS') and valid_repair(key,config[key]) and any(row['to'] in config.get('ADDITIONAL_DONT_USE_CELLS',[]) for row in config[key]):
                raise ValueError(key+' target excluded by frozen library policy')
            if not valid_repair(key,config[key]):
                raise ValueError('Invalid structured repair: '+key)
            script = 'ANTENNA_REPAIR' if key in ANTENNA_HOOKS else key
            rows[hook] = '/work/implementation/'+script+'.tcl'
    if needs_grt_hook(config) or probe:
        rows['PRE_GLOBAL_ROUTE_TCL']='/work/implementation/GLOBAL_ROUTE_RECOVERY.tcl'
    if 'DIE_AREA' in config or 'CORE_AREA' in config:
        if not {'DIE_AREA','CORE_AREA'} <= config.keys():
            raise ValueError('Explicit floorplans require both DIE_AREA and CORE_AREA')
        die, core = area(config['DIE_AREA']), area(config['CORE_AREA'])
        if not (die[0]<=core[0]<core[2]<=die[2] and die[1]<=core[1]<core[3]<=die[3]):
            raise ValueError('CORE_AREA must lie inside DIE_AREA')
        for key in ('CORE_UTILIZATION','CORE_ASPECT_RATIO','CORE_MARGIN'):
            if key in config:
                raise ValueError('An explicit floorplan cannot use ' + key)
        rows.update(DIE_AREA=' '.join(map(str, die)), CORE_AREA=' '.join(map(str, core)))
    else:
        for key, value in DEFAULT_FLOORPLAN.items():
            rows.setdefault(key, value)
    project_scripts(config, root, rows, folder)
    result = ''.join(f'export {key} = {value}\n' for key, value in rows.items())
    if 'MAX_ROUTING_LAYER' in config:
        layer = config['MAX_ROUTING_LAYER']
        if layer not in IMPLEMENTATION['MAX_ROUTING_LAYER']['layers'][PLATFORM]:
            raise ValueError(f'Unsupported MAX_ROUTING_LAYER for {PLATFORM}')
        # The Nangate45 platform sets this unconditionally after DESIGN_CONFIG.
        result += f'override export MAX_ROUTING_LAYER := {layer}\n'
    result += ''.join(f'override export {key} := {value}\n' for key,value in TECHNOLOGY.get('makeVariables',{}).items() if key not in TCL_FIELDS.intersection(config))
    if TECHNOLOGY['streamOverrides']:
        result += f'override export KLAYOUT_TECH_FILE := /work/implementation/{STREAM_TECH_NAME}\n'
    if 'ADDITIONAL_DONT_USE_CELLS' in config:
        cells = config['ADDITIONAL_DONT_USE_CELLS']
        if (not isinstance(cells, list) or not 1 <= len(cells) <= 16
                or any(not isinstance(cell, str) or not re.fullmatch(r'[A-Za-z][A-Za-z0-9_]{0,79}', cell)
                       for cell in cells) or len(set(cells)) != len(cells)):
            raise ValueError('ADDITIONAL_DONT_USE_CELLS requires 1 to 16 unique Liberty cell names')
        if TECHNOLOGY['appendExclusions']:
            result += 'export DONT_USE_CELLS += ' + ' '.join(cells) + '\n'
        else:
            extended = ' '.join(dict.fromkeys((*TECHNOLOGY['defaultExclusions'], *cells)))
            # The platform file loads after DESIGN_CONFIG and assigns its defaults unconditionally.
            result += 'override export DONT_USE_CELLS := ' + extended + '\n'
    return result


def output_path(work, config, kind):
    return work/'implementation'/kind/PLATFORM/config['DESIGN_NAME']/'base'


def verified_inputs(work):
    root = (work/'input').resolve()
    for name, digest in read(work/'input-lock.json').items():
        file = (root/name).resolve()
        if not file.is_relative_to(root) or sha(file) != digest:
            raise ValueError('Frozen input changed: ' + name)


def freeze_script(file, commands):
    content = '\n'.join(commands)+'\n'
    if not file.exists():
        file.write_text(content, encoding='utf-8')
    elif file.read_text(encoding='utf-8') != content:
        raise ValueError('Frozen ORFS repair hook changed: '+file.name)


def materialize_stream_tech(folder):
    # Keep the locked layer map. Sky130 needs conductive port rectangles,
    # while unmapped Nangate45 placement obstructions can alias real via7.
    target = folder/STREAM_TECH_NAME
    source = TECHNOLOGY['files']['streamTech']
    frozen = folder.parent/'stage-toolchain'/'platforms'/PLATFORM/source
    if frozen.is_file():
        original = frozen.read_bytes()
    else:
        original = subprocess.run(['docker','run','--rm','--pull=never','--network','none',
            '--platform',LOCK['architecture'],'--entrypoint','cat',LOCAL_IMAGE,str(PLATFORM_DIR/source)],capture_output=True,timeout=45,check=True).stdout
    if hashlib.sha256(original).hexdigest() != TECHNOLOGY['assetHashes'][source]:
        raise ValueError(f'Unexpected KLayout technology for {PLATFORM}')
    text = original.decode('utf-8')
    for element,(old,new) in TECHNOLOGY['streamOverrides'].items():
        token = f'<{element}>{old}</{element}>'
        if text.count(token)!=1:
            raise ValueError(f'Unexpected KLayout option {element} for {PLATFORM}')
        text = text.replace(token,f'<{element}>{new}</{element}>')
    if target.is_file():
        if target.read_text(encoding='utf-8')!=text:
            raise ValueError(f'Frozen KLayout technology changed for {PLATFORM}')
    else:
        target.write_text(text,encoding='utf-8')


def isolated_power_inputs(work, config):
    manifest = work/'input/tests/power/workload.json'
    return (manifest.is_file() and read(manifest).get('rtl_smoke') is True
            and 'tests/power' not in json.dumps(config))


def checkpoint_make_args(work, stage, *, probe=False):
    """Ordered Make goals record only successfully completed native targets."""
    catalog = CONTRACT['orfsCheckpoints']
    root = work/'implementation'
    options = []
    reuse = work/'checkpoint-reuse.json'
    restored = read(reuse) if reuse.is_file() else {}
    # Tell Make exactly which verified native targets
    # are immutable even when a regenerated Tcl prerequisite is newer.
    for rel, digest in restored.get('files', {}).items():
        if rel.startswith(('implementation/results/', 'implementation/logs/')):
            file = work/rel
            if file.name == '6_report.log' or file.suffix in ('.odb','.sdc','.v','.rtlil','.def','.gds'):
                if not file.is_file() or sha(file) != digest:
                    raise ValueError('Restored Make target changed: ' + rel)
                options.extend(['-o', '/work/'+rel])
    # A short probe must preserve the restored targets without scheduling full route goals.
    if probe:
        return shlex.join(options)
    marks = root/'boundaries'
    marks.mkdir(exist_ok=True)
    rules, goals = [], []
    legacy_cts = stage == 'route' and not (work/'cts-execution.json').exists()
    start = list(catalog).index(restored['stage']) + 1 if restored else 0
    for key in list(catalog)[start:]:
        spec = catalog[key]
        if not (spec['stage'] == stage or legacy_cts and spec['stage'] == 'cts'):
            continue
        if key == spec['stage'] and not (legacy_cts and key == 'cts'):
            continue
        goal = 'chipgo-' + key
        target = '$(LOG_DIR)/6_report.log' if key == 'final_report' else '$(RESULTS_DIR)/'+NATIVE_FILES.get(spec['files'][0],spec['files'][0])
        marker = '/work/implementation/boundaries/'+key
        (marks/key).unlink(missing_ok=True)
        # Capture membership at the boundary, including unnumbered reports.
        # Never promote files written by a later step or by a failed recipe.
        rules.extend([f'.PHONY: {goal}', f'{goal}: {target}',
                      '\t@cd /work/implementation && find results reports logs objects -type f '
                      f"-printf '%p\\0%s\\0%T@\\0' > {marker}.tmp && mv {marker}.tmp {marker}"])
        goals.append(goal)
    if goals:
        (root/'boundaries.mk').write_text('\n'.join(rules)+'\n')
        options.extend(['-f','Makefile','-f','/work/implementation/boundaries.mk'])
    return shlex.join([*options,*goals])


def cell_remap_commands(work, replacements):
    """Remap only equivalent drive variants in the restored database before GRT."""
    if (not valid_repair('DRC_CELL_REPLACEMENTS', replacements)
            or library_replacements(work, replacements) != replacements):
        raise ValueError('Cell replacement does not match the pinned LEF and Liberty functions')
    pairs = ' '.join(row['from']+' '+row['to'] for row in replacements)
    return [
        'set chipgo_remap [dict create '+pairs+']',
        # A master can be introduced by the GRT resizer after the CTS checkpoint.
        # Keep it excluded even when the restored database has no such instance.
        'foreach old [dict keys $chipgo_remap] {',
        '  lappend ::env(DONT_USE_CELLS) $old',
        '  set_dont_use $old',
        '}',
        'set chipgo_swaps {}',
        'foreach inst [[ord::get_db_block] getInsts] {',
        '  set old [[$inst getMaster] getName]',
        '  if {[dict exists $chipgo_remap $old]} {lappend chipgo_swaps $inst}',
        '}',
        'foreach inst $chipgo_swaps {',
        '  set old [[$inst getMaster] getName]',
        '  set new [dict get $chipgo_remap $old]',
        '  replace_cell [$inst getName] $new',
        '  if {[[$inst getMaster] getName] ne $new} {error "CHIPGO_REPAIR_NOT_APPLIED: $old to $new"}',
        '}',
        'puts "ChipGO: remapped [llength $chipgo_swaps] instances of [dict keys $chipgo_remap]"',
        'if {[llength $chipgo_swaps]} {global_connect; detailed_placement; check_placement -verbose}',
    ]


def freeze_stage_hooks(config, folder, probe_progress):
    if any(key in config for key in ROW_HALOS):
        # The pinned Nangate45 tapcell script ignores MACRO_ROWS_HALO_X/Y.
        # Cut rows explicitly before the platform inserts its own endcaps.
        args = ' '.join(f'-halo_width_{key[-1].lower()} {config[key]}' for key in ROW_HALOS if key in config)
        freeze_script(folder/'MACRO_ROWS_HALO.tcl', [f'log_cmd cut_rows {args}'])
    if config.get('GPL_PLACE_IOS'):
        # Only the exploratory pass has no timing/routability flags. Keep the
        # subsequent constrained pin placement and its independent checks.
        freeze_script(folder/'GPL_PLACE_IOS.tcl', [
            'rename global_placement chipgo_initial_placement',
            'proc global_placement {args} {',
            '  set i [lsearch -exact $args -skip_io]',
            '  if {$i >= 0} {lset args $i -place_ios}',
            '  tailcall chipgo_initial_placement {*}$args',
            '}',
        ])
    for key in CONSTRAINT_KEYS:
        if config.get(key):
            for hook, (operation, filename) in HOOKS[key].items():
                commands = hook_commands(key, config[key], operation, config.get('IO_PIN_MIN_DISTANCE_TRACKS', 2))
                if hook == 'POST_PDN_TCL':
                    commands.append('source /chipgo/pdn_connectivity.tcl')
                if hook == 'PRE_GLOBAL_PLACE_SKIP_IO_TCL' and config.get('GPL_PLACE_IOS'):
                    commands.append('source /work/implementation/GPL_PLACE_IOS.tcl')
                freeze_script(folder/filename, commands)
    if ANTENNA_HOOKS.keys() & config.keys():
        # Inserting a root clock buffer before TritonCTS makes it skip both
        # branches (CTS-0110/0105). Isolate the already synthesized tree once.
        commands = ['source /chipgo/port_antenna_repair.tcl']
        if 'ANTENNA_BUFFER_INSET_UM' in config:
            commands.append('set chipgo_antenna::inset_um '+str(float(config['ANTENNA_BUFFER_INSET_UM'])))
        for key, proc in ANTENNA_HOOKS.items():
            commands.extend(proc+' {'+name+'}' for name in config.get(key, []))
        commands.append('chipgo_finish_antenna_repair')
        freeze_script(folder/'ANTENNA_REPAIR.tcl', commands)
    if 'ELECTRICAL_UPSIZE' in config:
        commands=['set chipgo_block [ord::get_db_block]']
        for row in config['ELECTRICAL_UPSIZE']:
            instance,old,new=row['instance'],row['from'],row['to']
            commands.extend([f'set chipgo_inst [$chipgo_block findInst {{{instance}}}]',
                             f'if {{$chipgo_inst ne "NULL" && [[$chipgo_inst getMaster] getName] eq "{old}"}} {{',
                             '  if {[llength [get_lib_cells -quiet */%s]] == 0 || [[ord::get_db] findMaster %s] eq "NULL"} {error {CHIPGO_REPAIR_NOT_APPLIED: unavailable master %s}}' % (new,new,new),
                             f'  replace_cell {{{instance}}} {new}',
                             f'  if {{[[$chipgo_inst getMaster] getName] ne "{new}"}} {{error {{CHIPGO_REPAIR_NOT_APPLIED: replacement did not take effect}}}}',
                             f'  puts {{CHIPGO_REPAIR_APPLIED {instance} {old} {new}}}',
                             '} else {',
                             f'  error {{CHIPGO_REPAIR_NOT_APPLIED: driver {instance} no longer matches {old}}}',
                             '}'])
        commands.append('detailed_placement')
        freeze_script(folder/'ELECTRICAL_UPSIZE.tcl',commands)
    if needs_grt_hook(config) or probe_progress:
        commands=grt_margin_commands(config)
        if 'ELECTRICAL_UPSIZE' in config:
            commands.append('source /work/implementation/ELECTRICAL_UPSIZE.tcl')
        if 'DRC_CELL_REPLACEMENTS' in config:
            commands.extend(cell_remap_commands(folder.parent, config['DRC_CELL_REPLACEMENTS']))
        if 'ROUTING_LAYER_ADJUSTMENT' in config:
            adjustment=config['ROUTING_LAYER_ADJUSTMENT']
            low, high = TECHNOLOGY['routingLayers'].split('-')
            commands.append(f'log_cmd set_global_routing_layer_adjustment {low}-{config.get("MAX_ROUTING_LAYER", high)} {adjustment}')
        if config.get('CTS_DEFER_HOLD_REPAIR'):
            limit=config.get('CTS_REPAIR_MAX_BUFFER_PERCENT',20)
            commands.extend([
                'puts "ChipGO: hold repair enabled after global routing with estimated wire parasitics"',
                'rename repair_timing_helper chipgo_global_repair_timing_helper',
                'proc repair_timing_helper {args} {',
                f'    tailcall chipgo_global_repair_timing_helper {{*}}$args -max_buffer_percent {limit}',
                '}',
            ])
        if probe_progress:
            commands.extend([
                'rename global_route chipgo_initial_global_route',
                'proc global_route {args} {',
                '    foreach option {-congestion_iterations -congestion_report_iter_step} {',
                '        set i [lsearch -exact $args $option]',
                '        if {$i >= 0} {set args [lreplace $args $i [expr {$i + 1}]]}',
                '    }',
                '    puts "ChipGO: initial global-route probe, 5 congestion iterations"',
                '    set status [catch {chipgo_initial_global_route {*}$args -congestion_iterations 5 -congestion_report_iter_step 1} message]',
                '    puts "CHIPGO_ROUTE_PROBE_RESULT=$status"',
                '    if {$status} {puts $message}',
                '    exit $status',
                '}',
            ])
        freeze_script(folder/'GLOBAL_ROUTE_RECOVERY.tcl',commands)


def stage_asset_args(config):
    # Both the disposable preflight and the formal invocation must see
    # exactly the same pinned helpers and platform assets.
    argv = []
    for asset in TECHNOLOGY.get('implementationAssets',{}):
        argv += ['-v',f'{HERE/"platforms"/asset}:/chipgo/{asset}:ro']
    if 'CTS_REPAIR_MAX_BUFFER_PERCENT' in config or config.get('CTS_DEFER_HOLD_REPAIR'):
        argv += ['-v',f'{HERE/"cts_repair_budget.tcl"}:/repo/desktop/eda/cts_repair_budget.tcl:ro',
                 '-e','CHIPGO_CTS_MAX_BUFFER_PERCENT='+str(config.get('CTS_REPAIR_MAX_BUFFER_PERCENT',20)),
                 '-e','CHIPGO_CTS_DEFER_HOLD='+str(config.get('CTS_DEFER_HOLD_REPAIR',0))]
    argv += ['-v', f'{HERE/"pdn_connectivity.tcl"}:/chipgo/pdn_connectivity.tcl:ro']
    if ANTENNA_HOOKS.keys() & config.keys():
        argv += ['-v',f'{HERE/"port_antenna_repair.tcl"}:/chipgo/port_antenna_repair.tcl:ro']
    if any(config.get(key) for key in CONSTRAINT_KEYS):
        argv += ['-v',f'{HERE/TCL_HELPER}:/chipgo/{TCL_HELPER}:ro']
    return argv


def run_stage(work, config, stage, timeout, *, probe_progress=None, worker=None, policy=None,
              probe_flow=False, patrol=None):
    verified_inputs(work)
    folder = work/'implementation'
    folder.mkdir(exist_ok=True)
    if TECHNOLOGY['streamOverrides'] and stage == 'extracted_sta':
        materialize_stream_tech(folder)
    cfg = folder/'config.mk'
    content = config_text(config, work/'input', folder=folder, probe=bool(probe_progress or probe_flow))
    if cfg.exists() and cfg.read_text() != content:
        raise ValueError('Frozen ORFS configuration changed')
    if not cfg.exists():
        cfg.write_text(content, encoding='utf-8')
    freeze_stage_hooks(config, folder, probe_progress or probe_flow)
    # Relative initialization paths are resolved during Yosys elaboration
    # from the ORFS working directory. Bind the frozen data read-only there.
    goals = checkpoint_make_args(work, stage, probe=bool(probe_progress))
    # Native ORFS probes KLayout on every recursive make. Only the finish
    # target streams GDS. Keep custom scripts and alternate targets unchanged.
    defer_layout = (stage != 'extracted_sta' and not TCL_FIELDS.intersection(config)
                    and not LOCK.get('targets') and not config.get('ADDITIONAL_GDS'))
    script = ('set -e; '+MAKE_ENV+
              ('export KLAYOUT_CMD=""; ' if defer_layout else '') +
              'exec make -j1 DESIGN_CONFIG=/work/implementation/config.mk '
              'WORK_HOME=/work/implementation NUM_CORES="$EDA_BUILD_JOBS" '
              'SYNTH_SCRIPT=/chipgo/synth_netlist_compat.tcl '+goals+' "$1"')
    # Give every diagnostic container its own cancellation target, even on timeout.
    container = docker(work) if policy is None else docker(work, 'chipgo-probe-'+uuid4().hex, policy=policy)
    argv = container[:-1] + ['-v', f'{work/"input"}:/input:ro',
                               '-v', f'{HERE/"synth_netlist_compat.tcl"}:/chipgo/synth_netlist_compat.tcl:ro',
                               '-e','CHIPGO_MAPPED_NETLIST='+NATIVE_FILES.get('1_2_yosys.v','1_2_yosys.v')]
    if isolated_power_inputs(work, config):
        # Measurement-only files cannot have contributed to the sealed layout.
        argv += ['--tmpfs','/input/tests/power:ro','--tmpfs','/work/input/tests/power:ro']
    if stage == 'synthesis' and (work/'input/hex').is_dir():
        argv += ['-v', f'{work/"input/hex"}:{ORFS_ROOT}/flow/hex:ro']
    argv += stage_asset_args(config)
    argv += ['--entrypoint', 'bash', IMAGE, '-c', script, 'orfs-stage', STAGE_TARGETS.get('grt','grt') if probe_progress else STAGE_TARGETS[stage]]
    log = work/f'{stage}.log'
    started_ns=time.time_ns()
    monitor = OrfsRouteMonitor(work, log, probe_progress, probe=bool(probe_progress)) if stage == 'route' else None
    if patrol and monitor:
        route_monitor = monitor
        def monitor():
            return route_monitor() or patrol(log)
    if worker:
        result = worker.run(argv, log, timeout, monitor=monitor, final=stage == 'extracted_sta')
    else:
        result = command(argv, log, timeout, monitor=monitor)
    if os.environ.get('CHIPGO_SSH_PARALLEL') == '1':
        result['allocated_cpus'] = int(argv[argv.index('--cpus')+1])
    if probe_progress:
        text=log.read_text(encoding='utf-8',errors='replace')
        marker=re.search(r'^CHIPGO_ROUTE_PROBE_RESULT=([01])$',text,re.M)
        progress=route_progress(work,log)
        reports=congestion_reports(work,config,since=started_ns)
        # Iteration filenames are overwritten on NDR recovery. Only pair them with an observed round.
        if progress['iteration']:
            for row in reports:
                row['round']=1 if progress['iteration']['round']==1 and row['iteration'] is not None and (
                    marker or row['iteration']<progress['iteration']['iteration']) else None
        status=('iteration_limit' if result.get('failure_category')=='route_probe_iteration_cap'
                else 'timeout' if result['returncode']==124 else 'cancelled' if result.get('failure_category')=='cancelled'
                else 'initial_route_complete' if marker and marker[1]=='0' and result['returncode']==0
                else 'congested' if marker and 'GRT-0116' in text else 'tool_failure')
        return {**result,'status':status,'progress':progress,'reports':reports,'final_congestion':final_congestion(text),
                'probe_iterations':5,'probe_deadline_seconds':timeout}
    if stage == 'synthesis' and result.get('returncode') not in (None, 0) and not result.get('timeout_stage'):
        diagnose_synthesis_failure(work, result)
    if stage=='route':
        result['congestion_reports']=congestion_reports(work,config,since=started_ns)
    if NATIVE_FILES:
        expose_checkpoints(output_path(work,config,'results'),NATIVE_FILES)
    expected = output_path(work, config, 'results')/CHECKPOINTS[stage]
    if result['returncode'] == 0 and (not expected.is_file() or not expected.stat().st_size):
        result.update(returncode=1, failure_category='orfs_missing_checkpoint', error=expected.name)
    if stage in STAGE_REPORTS:
        key, name = STAGE_REPORTS[stage]
        if constraints := config.get(key):
            if result['returncode'] == 0:
                report = output_path(work, config, 'reports')/name
                reuse = work/'checkpoint-reuse.json'
                prior = read(reuse)['files'].get(report.relative_to(work).as_posix()) if reuse.exists() else None
                if not report.is_file() or (report.stat().st_mtime_ns < started_ns and
                                            (not prior or sha(report) != prior)):
                    result.update(returncode=1, failure_category='physical_constraint_evidence_missing', error=name)
                else:
                    result['physical_constraints'] = dict(parameter=key, count=len(constraints),
                        report=report.relative_to(work).as_posix(), sha256=sha(report), status='verified')
            elif result['returncode'] not in (124, 125):
                with log.open(encoding='utf-8', errors='replace') as stream:
                    for line in stream:
                        if 'CHIPGO_PHYSICAL_CONSTRAINT: ' in line:
                            result.update(failure_category='physical_constraint_invalid', error=line.partition('CHIPGO_PHYSICAL_CONSTRAINT: ')[2].strip())
                            break
    return result


def diagnose_synthesis_failure(work, result):
    log = (work/'synthesis.log').read_text(encoding='utf-8', errors='replace')
    memory = re.search(r'Largest single memory instance: (\d+) bits', log)
    limit = re.search(r'SYNTH_MEMORY_MAX_BITS: (\d+)', log)
    if memory and limit and 'exceeds SYNTH_MEMORY_MAX_BITS' in log:
        required, current = int(memory[1]), int(limit[1])
        if required <= current:
            return
        maximum = NUMERIC_RANGES['SYNTH_MEMORY_MAX_BITS'][1]
        instruction = (f'Review this failure and call eda_restart with changes '
                       f'{{"SYNTH_MEMORY_MAX_BITS": {required}}}. Synthesis must restart.'
                       if required <= maximum else f'Required size exceeds the supported bound of {maximum} bits.')
        result.update(failure_category='synthesis_memory_limit',
                      error=f'Inferred memory is {required} bits; ORFS limit is {current} bits.',
                      failure_diagnosis=dict(required_bits=required, configured_limit_bits=current,
                                             instruction=instruction))
        return
    data = re.search(r"Can not open file [`']([^`'\r\n]+)[`'] for \\?\$readmem[hb]", log)
    if data:
        result.update(failure_category='synthesis_data_missing',
                      error=f'Yosys could not open initialization data: {data[1]}',
                      failure_diagnosis=dict(path=data[1], instruction='Check frozen input paths and re-admit with design.data_files mapping the original data.'))


def cts_repair_failure(stage, tail):
    return (stage in ('cts','route') and 'RSZ-0066' in tail and 'RSZ-0060' in tail
            and bool(re.search(r'(?:Error:\s*cts\.tcl|do-4_1_cts).*',tail)))


def route_diagnosis(work, result, stage='route'):
    log = (work/(stage+'.log')).read_text(encoding='utf-8', errors='replace')
    if stage == 'route':
        result['final_congestion'] = final_congestion(log)
    phases = re.findall(r'flow\.sh (4_1_cts|5_1_grt|5_2_route|5_3_fillcell)\b', log)
    phase = phases[-1] if phases else None
    repair = re.findall(
        r'^\s*final\s*\|\s*(\d+)\s*\|\s*(\d+)\s*\|[^|]*\|[^|]*\|\s*(-?[\d.]+)\s*\|\s*(-?[\d.]+)',
        log.split('5_1_grt global_route', 1)[0], re.M)
    facts = {'substage': phase, 'evidence_scope': 'implementation; final extracted timing is separate'}
    if repair:
        resized, buffers, wns, tns = repair[-1]
        facts.update(cts_resized_instances=int(resized), cts_hold_buffers=int(buffers),
                     cts_hold_wns_ns=float(wns), cts_hold_tns_ns=float(tns))
    if result['returncode'] == 124:
        result.update(failure_category='global_route_timeout' if phase == '5_1_grt' else stage+'_timeout',
                      error=f'{stage} stage deadline expired in {phase or "unknown substage"}')
    elif result['returncode'] and phase == '4_1_cts' and 'DPL-0033' in log:
        result.update(failure_category='cts_legalization', error='CTS detailed placement failed (DPL-0033)')
    elif result['returncode'] and phase == '5_1_grt' and 'GRT-0116' in log:
        result.update(failure_category='global_route_congestion', error='Global routing reported congestion (GRT-0116)')
    result['failure_diagnosis'] = facts


def read_flow_metrics(work, config, *, final, schema=METRICS_SCHEMA):
    log = output_path(work, config, 'logs')
    route = log/ROUTE_REPORT
    source = log/FINISH_REPORT if final else route
    metrics = {'timing__clock_period':config['CLOCK_PERIOD']}
    if route.is_file():
        routed = read(route)
        route_keys = ('route__drc_errors',)
        if schema >= 2:
            route_keys += ('route__wirelength','antenna__violating__nets','antenna__violating__pins')
        for key in route_keys:
            metrics[key] = number(raw_metric(routed,'detailedroute__'+key))
    if not final or not source.is_file():
        return metrics, source
    data = read(source)
    keys = {'design__instance__area': 'design__instance__area__stdcell',
            'timing__setup__ws': 'timing__setup__ws', 'timing__hold__ws': 'timing__hold__ws',
            'timing__setup__tns': 'timing__setup__tns', 'timing__hold__tns': 'timing__hold__tns',
            'power__total': 'power__total'}
    if schema >= 2:
        keys.update({'design__instance__count': 'design__instance__count__stdcell',
                     'timing__drv__max_slew': 'timing__drv__max_slew',
                     'timing__drv__max_cap': 'timing__drv__max_cap'})
        if schema >= 3 or (number(raw_metric(data,'finish__timing__drv__max_fanout_limit')) or 0) > 0:
            keys['timing__drv__max_fanout'] = 'timing__drv__max_fanout'
        else:
            # Reproduce the projection stored in schema 2 receipts.
            metrics['timing__drv__max_fanout'] = None
    for key, raw in keys.items():
        metrics[key] = number(raw_metric(data,'finish__'+raw))
    for kind in ('setup','hold'):
        for metric in ('ws','tns'):
            name = f'timing__{kind}__{metric}'
            metrics[f'{name}__corner:{TECHNOLOGY["corner"]}'] = metrics[name]
        metrics[f'timing__{kind}_vio__count__corner:{TECHNOLOGY["corner"]}'] = number(raw_metric(data,f'finish__timing__drv__{kind}_violation_count'))
    return metrics, source


def verified_lef(work, top, odb):
    expected = f'input/runs/flow/final/lef/{top}.lef'
    receipt = read(work/'lef-export.json')
    artifact = receipt['artifact']
    file = (work/expected).resolve()
    if (receipt.get('schema') != 1 or receipt.get('odb_sha256') != odb['sha256']
            or artifact.get('path') != expected or not file.is_relative_to(work.resolve())
            or not file.stat().st_size or artifact.get('bytes') != file.stat().st_size
            or artifact.get('sha256') != sha(file)):
        raise ValueError('Abstract LEF does not match its final ODB export receipt')
    return artifact


def export_lef(work, top, odb, timeout):
    """Export the placed and routed macro through the pinned OpenROAD image."""
    if not re.fullmatch(r'[A-Za-z_][A-Za-z0-9_]*', top):
        raise ValueError('Invalid design top for abstract LEF export')
    if odb.get('path') != f'input/runs/flow/final/odb/{top}.odb':
        raise ValueError('Expected the sealed final ODB for the selected top')
    source = (work/odb['path']).resolve()
    if not source.is_relative_to(work.resolve()) or sha(source) != odb['sha256']:
        raise ValueError('Final ODB does not match the export input hash')
    relative = f'input/runs/flow/final/lef/{top}.lef'
    destination = work/relative
    if not destination.parent.resolve().is_relative_to(work.resolve()):
        raise ValueError('Abstract LEF destination escapes the attempt')
    with exclusive_lock(work/'.lef-export.lock'):
        if (work/'lef-export.json').is_file():
            try:
                return verified_lef(work, top, odb)
            except (OSError, ValueError, KeyError, TypeError):
                pass
        with TemporaryDirectory(prefix='lef-export-', dir=work) as temporary:
            out = Path(temporary)
            argv = docker(out)[:-1] + [
                '-v', f'{source}:/chipgo-final.odb:ro',
                '-v', f'{HERE/"write_macro_lef.tcl"}:/chipgo-write-lef.tcl:ro',
                '--entrypoint', OPENROAD,
                IMAGE, '-exit', '/chipgo-write-lef.tcl',
            ]
            log = work/'lef-export.log'
            result = command(argv, log, timeout)
            output = out/'macro.lef'
            if result['returncode'] or not output.is_file():
                raise ValueError(f'OpenROAD abstract LEF export failed ({result["returncode"]}); see {log.name}')
            lef = output.read_text(encoding='utf-8')
            if (re.findall(r'^\s*MACRO\s+(\S+)\s*$', lef, re.M) != [top]
                    or not re.search(r'^\s*PIN\s+\S+', lef, re.M)
                    or not re.search(r'^\s*END\s+'+re.escape(top)+r'\s*$', lef, re.M)):
                raise ValueError('OpenROAD abstract LEF is missing the expected macro or pins')
            if sha(source) != odb['sha256']:
                raise ValueError('Final ODB changed during abstract LEF export')
            artifact = {'path': relative, 'sha256': sha(output), 'bytes': output.stat().st_size}
            destination.parent.mkdir(parents=True, exist_ok=True)
            output.replace(destination)
            save(work/'lef-export.json', {'schema': 1, 'odb_sha256': odb['sha256'], 'artifact': artifact})
            return artifact


def publish_final(work, config, timeout):
    source = output_path(work, config, 'results')
    target = work/'input/runs/flow/final'
    top = config['DESIGN_NAME']
    artifacts = {}
    for kind, suffix in ARTIFACTS.items():
        original = source/('6_final'+suffix)
        if not original.is_file() or not original.stat().st_size:
            raise ValueError('ORFS final output missing: ' + original.name)
        name = top+('.nl.v' if kind=='nl' else suffix)
        destination = target/kind/name
        destination.parent.mkdir(parents=True, exist_ok=True)
        shutil.copy2(original, destination)
        artifacts[kind] = {'path': destination.relative_to(work).as_posix(), 'sha256':sha(destination),
                           'bytes':destination.stat().st_size}
    artifacts['lef'] = export_lef(work, top, artifacts['odb'], timeout)
    return artifacts


def clock_matches(sdc, config):
    commands = re.findall(r'^\s*create_clock\b([^\n]*)', sdc.read_text(encoding='utf-8'), re.M)
    if len(commands) != 1:
        return False
    port = re.escape(config['CLOCK_PORT'])
    period = re.search(r'-period\s+([0-9]+(?:\.[0-9]+)?)\b', commands[0])
    return bool(period and re.search(r'\[get_ports\s+(?:\{'+port+r'\}|'+port+r')\s*\]', commands[0])
                and math.isclose(float(period[1]), config['CLOCK_PERIOD'], abs_tol=1e-6))


def gate_models(work, out):
    models = out/f'{PLATFORM}-models.v'
    target = '/work/'+models.relative_to(work).as_posix()
    liberty = PLATFORM_DIR/TECHNOLOGY['files']['liberty']
    yosys = YOSYS
    result = command(docker(work)+[yosys,IMAGE,'-Q','-p',
        f'read_liberty -ignore_miss_func -ignore_miss_dir {liberty}; write_verilog -noattr {target}'],
        out/'cell-models.log',60)
    if result['returncode'] or not models.is_file() or not models.stat().st_size:
        raise ValueError(f'{PLATFORM} zero-delay cell model generation failed')
    return [models]


if __name__=='__main__':
    import argparse
    parser=argparse.ArgumentParser()
    parser.add_argument('--export-lef', type=Path, required=True)
    work=parser.parse_args().export_lef.resolve()
    manifest=read(work.parent/'manifest.json')
    verdict=read(work/'verdict.json')
    if (manifest.get('image')!=IMAGE or manifest.get('pins')!=PINS or verdict.get('passed') is not True
            or verdict.get('result_status') not in ('PASS','PASS_WITH_LIMITATIONS')):
        raise ValueError('An accepted run from the pinned ORFS image is required')
    top=read(work/'input/config.json')['DESIGN_NAME']
    odb=verdict['artifacts']['odb']
    export_lef(work,top,odb,120)

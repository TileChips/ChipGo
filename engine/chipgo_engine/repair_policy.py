"""Native ORFS implementation parameters and immutable task constraints."""
import math
import re
from pathlib import Path
from common import PLATFORM, TECHNOLOGY, read
from floorplan_constraints import CONSTRAINT_KEYS, validate_constraint
from physical_repair import valid_repair

CONTRACT = read(Path(__file__).with_name('implementation-parameters.json'))
CONTRACT['readmission'].extend(CONTRACT['orfsTcl'])
STAGES = CONTRACT['stages']
IMPLEMENTATION = CONTRACT['implementation']
NUMERIC = {key: (spec['minimum'], spec['maximum']) for key, spec in IMPLEMENTATION.items()
           if 'minimum' in spec}
BOOLEAN = ()
CORNERS = CONTRACT['corners']
ALIASES = {key: spec['aliasFor'] for key, spec in IMPLEMENTATION.items() if 'aliasFor' in spec}


def canonical_parameters(values):
    """Compare equivalent spellings without rewriting any frozen input or its digest."""
    result = dict(values)
    for legacy, key in ALIASES.items():
        if legacy not in result:
            continue
        if key in result:
            raise ValueError(f'Use only one spelling of {key} and {legacy}')
        result[key] = result.pop(legacy)
    return result


def inherited_parameters(previous, effective, config, task):
    """Three-way merge: a new project edit, deletion or lock beats a prior repair."""
    before, after = map(canonical_parameters, (previous, config))
    fixed = set(canonical_parameters((task.get('executionPolicy') or {}).get('physical_locks') or {}))
    requirements = task.get('requirements') or {}
    if (requirements.get('definition', requirements).get('physical') or {}).get('die_area_um'):
        fixed.add('DIE_AREA')
    spelling = {ALIASES.get(key, key): key for key in config}
    result = {}
    for key, value in effective.items():
        name = ALIASES.get(key, key)
        if (name in IMPLEMENTATION and name not in fixed and before.get(name) == after.get(name)
                and value != after.get(name)):
            result[spelling.get(name, key)] = value
    # A new outline and implicit utilization are mutually exclusive in ORFS.
    if 'DIE_AREA' in config or 'CORE_AREA' in config:
        for key in ('CORE_UTILIZATION', 'CORE_ASPECT_RATIO', 'CORE_MARGIN'):
            result.pop(key, None)
    elif any(key in config for key in ('CORE_UTILIZATION', 'CORE_ASPECT_RATIO', 'CORE_MARGIN')):
        for key in ('DIE_AREA', 'CORE_AREA'):
            result.pop(key, None)
    if not any(result.get(key) or config.get(key) for key in ('ANTENNA_BUFFER_PORTS', 'ANTENNA_BUFFER_MACRO_OUTPUTS')):
        result.pop('ANTENNA_BUFFER_INSET_UM', None)
    return result


def change_plan(changes):
    if not isinstance(changes, dict):
        raise ValueError('Repair changes must be an object')
    groups = {name: [] for name in ('frozen','implementation','readmission','unsupported')}
    for key in sorted(changes):
        category = ('frozen' if key in CONTRACT['frozen'] else 'implementation' if key in IMPLEMENTATION
                    else 'readmission' if key in CONTRACT['readmission'] else 'unsupported')
        groups[category].append(key)
    order = list(CONTRACT['orfsCheckpoints'])
    uses = {key: CONTRACT['firstUse'].get(key, 'canonicalize') for key in changes}
    first = min(uses.values(), key=order.index, default=None)
    stage = CONTRACT['orfsCheckpoints'][first]['stage'] if first else None
    index = STAGES.index(stage) if stage else len(STAGES)
    return dict(**groups, earliest_stage=stage, first_use=uses,
                invalidated_checkpoints=STAGES[index:], validation='independent-acceptance' if changes else None)


def rectangle(value):
    try:
        box = [float(v) for v in (value.split() if isinstance(value,str) else value)]
    except (ValueError,TypeError):
        return None
    return box if len(box)==4 and all(math.isfinite(v) for v in box) and box[0]<box[2] and box[1]<box[3] else None


def channel_size(value):
    """Resolve one isotropic width or two ORFS channel widths in microns."""
    low, high = IMPLEMENTATION['RTLMP_MIN_CHANNEL_SIZE']['limits']
    if isinstance(value, str):
        fields = value.split()
        if not all(re.fullmatch(r'[0-9]+(?:\.[0-9]+)?', f) for f in fields):
            return None
        values = list(map(float, fields))
        if len(values) == 1:
            values *= 2
    else:
        values = value if isinstance(value, list) else [value, value]
    if len(values) == 2 and all(type(v) in (int, float) and low <= v <= high for v in values):
        return values
    return None


def validate_changes(changes, config=None, pdk=None, *, base=None, resolved=None):
    canonical_parameters({**(config or {}), **changes})
    plan = change_plan(changes)
    if plan['unsupported']:
        raise ValueError('UNSUPPORTED_IMPLEMENTATION_PARAMETER: '+', '.join(plan['unsupported']))
    for group in ('frozen','readmission'):
        if plan[group]:
            raise ValueError(('FROZEN_TASK_PARAMETER' if group=='frozen' else 'READMISSION_REQUIRED')+': '+', '.join(plan[group]))
    for key,value in changes.items():
        if key in NUMERIC:
            low,high = NUMERIC[key]
            valid = (type(value) in (int,float) and math.isfinite(value) and low<=value<=high
                     and (IMPLEMENTATION[key]['type']!='integer' or int(value)==value))
        elif IMPLEMENTATION[key]['type'] in ('port-list','macro-output-list','macro-tie-list','driver-list','cell-remap-list'):
            valid = key in TECHNOLOGY['cellRepairs'] and valid_repair(key,value)
        elif IMPLEMENTATION[key]['type'] == 'routing-layer':
            valid = value in IMPLEMENTATION[key]['layers'][PLATFORM]
        elif IMPLEMENTATION[key]['type'] == 'channel-size':
            valid = channel_size(value) is not None
        elif key in CONSTRAINT_KEYS:
            validate_constraint(key, value)
            continue
        else:
            valid = rectangle(value) is not None
        if not valid:
            raise ValueError('Parameter outside admitted space: '+key)
    for key in ('ANTENNA_BUFFER_MACRO_OUTPUTS', 'ANTENNA_BUFFER_MACRO_TIES'):
        if config and changes.get(key) and 'BUF_X4' in config.get('ADDITIONAL_DONT_USE_CELLS', []):
            raise ValueError(f'{key} needs BUF_X4, excluded by frozen library policy')
    if config:
        forbidden = set(config.get('ADDITIONAL_DONT_USE_CELLS', []))
        for key in ('ELECTRICAL_UPSIZE','DRC_CELL_REPLACEMENTS'):
            if any(row['to'] in forbidden for row in changes.get(key, [])):
                raise ValueError(key+' target excluded by frozen library policy')
    if config and ('DIE_AREA' in config or 'CORE_AREA' in config):
        die,core = rectangle(config.get('DIE_AREA')),rectangle(config.get('CORE_AREA'))
        if not die or not core or not (die[0]<=core[0]<core[2]<=die[2] and die[1]<=core[1]<core[3]<=die[3]):
            raise ValueError('Explicit ORFS floorplan requires CORE_AREA inside DIE_AREA')


def parameter_schema():
    return dict(numeric={key:dict(minimum=lo,maximum=hi) for key,(lo,hi) in NUMERIC.items()},
                boolean=[],geometry={'DIE_AREA':'x0 y0 x1 y1','CORE_AREA':'x0 y0 x1 y1'},
                parameters=CONTRACT,validation='Fresh ORFS attempt and independent acceptance',
                scope='Clock, technology, RTL, SDC and acceptance requirements remain frozen')

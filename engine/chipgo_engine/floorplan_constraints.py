"""Structured constraints and evidence for ORFS macro and I/O placement."""

import math
import re


HOOKS = {
    'MACRO_PLACEMENTS': {
        'PRE_MACRO_PLACE_TCL': ('macro_placements apply', 'MACRO_PLACEMENTS.tcl'),
        'POST_PDN_TCL': ('macro_placements verify', 'VERIFY_MACRO_PLACEMENTS.tcl'),
    },
    'IO_PIN_GROUPS': {
        'PRE_GLOBAL_PLACE_SKIP_IO_TCL': ('io_pin_groups check', 'CHECK_IO_PIN_GROUPS.tcl'),
        'PRE_IO_PLACEMENT_TCL': ('io_pin_groups apply', 'IO_PIN_GROUPS.tcl'),
        'POST_DETAIL_PLACE_TCL': ('io_pin_groups verify', 'VERIFY_IO_PIN_GROUPS.tcl'),
    },
}
CONSTRAINT_KEYS = tuple(HOOKS)
STAGE_REPORTS = {
    'floorplan': ('MACRO_PLACEMENTS', '2_chipgo_macro_placements.rpt'),
    'placement': ('IO_PIN_GROUPS', '3_chipgo_io_pin_groups.rpt'),
}
TCL_HELPER = 'floorplan_constraints.tcl'


def physical_name(value):
    return isinstance(value, str) and re.fullmatch(r'[A-Za-z0-9_.$/\\\[\]-]{1,512}', value)


def coordinate(value):
    return type(value) is int or type(value) is float and math.isfinite(value)


def validate_constraint(key, rows):
    if not isinstance(rows, list):
        raise ValueError(f'{key} must be a list')
    seen = set()
    for row in rows:
        if key == 'MACRO_PLACEMENTS':
            if (not isinstance(row, dict) or set(row) != {'instance', 'x_um', 'y_um', 'orientation'}
                    or not physical_name(row['instance']) or not coordinate(row['x_um'])
                    or not coordinate(row['y_um']) or row['orientation'] not in ('R0', 'R180', 'MX', 'MY')):
                raise ValueError(f'Invalid macro instance, coordinate or orientation in {key}')
            names = [row['instance']]
        else:
            if (not isinstance(row, dict) or set(row) != {'pins', 'edge', 'start_um', 'end_um'}
                    or row['edge'] not in ('top', 'bottom', 'left', 'right')
                    or not coordinate(row['start_um']) or not coordinate(row['end_um'])
                    or row['start_um'] >= row['end_um'] or not isinstance(row['pins'], list)
                    or not row['pins'] or not all(map(physical_name, row['pins']))):
                raise ValueError(f'Invalid pin group, edge or interval in {key}')
            names = row['pins']
        for name in names:
            if name in seen:
                raise ValueError(f'Duplicate name in {key}: {name}')
            seen.add(name)


def tcl_name(value):
    return '"' + re.sub(r'([\\$\[\]])', r'\\\1', value) + '"'


def hook_commands(key, rows, operation, min_tracks):
    commands = [f'source /chipgo/{TCL_HELPER}', 'set chipgo_constraints [list]']
    for row in rows:
        if key == 'MACRO_PLACEMENTS':
            values = f'{tcl_name(row["instance"])} {row["x_um"]} {row["y_um"]} {row["orientation"]}'
        else:
            pins = ' '.join(map(tcl_name, row['pins']))
            values = f'{row["edge"]} {row["start_um"]} {row["end_um"]} [list {pins}]'
        commands.append(f'lappend chipgo_constraints [list {values}]')
    commands.append(f'chipgo::{operation} $chipgo_constraints' + (f' {min_tracks}' if key == 'IO_PIN_GROUPS' else ''))
    return commands

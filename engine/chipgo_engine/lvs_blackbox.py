"""Nangate45 boundary LVS for frozen hard macros without transistor CDL."""
from collections import Counter
from pathlib import Path
import re

from common import HERE, save, sha
from orfs_flow import macro_view_paths


BLACKBOX_LVS_SCRIPTS = ('lvs_blackbox.py', 'lvs/blackbox.tcl', 'lvs/blackbox.rb')
_NAME = r'[A-Za-z_][A-Za-z0-9_]*'


def validate_blackbox_evidence(catalogue, result):
    """Reject stale full-LVS reports and partial macro comparisons."""
    masters = catalogue['masters']
    observed = result.get('macro_masters')
    if (result.get('mode') != 'macro_blackbox' or result.get('method') != 'macro_blackbox'
            or result.get('macro_internals_verified') is not False or result.get('top') != catalogue['top']
            or not isinstance(observed, dict) or not masters or observed.keys() != masters.keys()):
        raise ValueError('Missing black-box LVS comparison evidence')
    if not result['passed']:
        return
    if result.get('top_matched') is not True or result['failed_circuits'] or result.get('extraction_issues'):
        raise ValueError('Inconsistent black-box LVS comparison status')
    for name, spec in masters.items():
        row = observed[name]
        if (row['instances'] != spec['instances'] or row['matched_instances'] != spec['instances']
                or row['pins'] != len(spec['pins']) or not 0 < row['connected_terminals'] <= row['instances'] * row['pins']):
            raise ValueError('Incomplete macro terminal evidence: ' + name)


def blackbox_views(config, inputs):
    """Select only LEF BLOCKs also declared in Liberty; GDS names are read by KLayout."""
    views = {}
    for key, suffix in (('ADDITIONAL_LEFS', '.lef'), ('ADDITIONAL_LIBS', '.lib'), ('ADDITIONAL_GDS', '.gds')):
        for path in macro_view_paths(config, inputs, key, suffix):
            if path in views:
                raise ValueError('Duplicate LVS macro view: ' + path)
            views[path] = inputs / Path(path).relative_to('/input')
    ports, liberty, layouts = {}, set(), []
    for path, file in views.items():
        if file.suffix == '.gds':
            layouts.append('/work' + path)
        elif file.suffix == '.lib':
            liberty.update(re.findall(r'(?m)^\s*cell\s*\(\s*"?(' + _NAME + r')"?\s*\)', file.read_text()))
        else:
            for name, body in re.findall(r'(?ms)^\s*MACRO\s+(' + _NAME + r')\s+(.*?)^\s*END\s+\1\s*$', file.read_text()):
                if not re.search(r'(?m)^\s*CLASS\s+BLOCK\b', body):
                    continue
                pins = re.findall(r'(?m)^\s*PIN\s+(\S+)', body)
                if not pins or name in ports or len({pin.upper() for pin in pins}) != len(pins):
                    raise ValueError('Ambiguous or empty macro LEF interface: ' + name)
                ports[name] = pins
    if not layouts or not ports or not ports.keys() <= liberty:
        raise ValueError('Macro black-box LVS requires matching BLOCK LEF, Liberty and GDS views')
    return dict(ports=ports, layouts=layouts, hashes={key: sha(path) for key, path in views.items()})


def prepare_blackboxes(views, interfaces, reference, deck, top, out):
    """Bind the OpenROAD interface to the frozen views before changing the extraction scope."""
    declarations = Counter(re.findall(r'(?im)^\s*\.SUBCKT\s+(\S+)', reference.read_text().upper()))
    masters = {}
    with interfaces.open() as lines:
        dbu = int(next(lines, ''))
        for row in lines:
            fields = row.split()
            if len(fields) == 3 and fields[0] == 'BLOCK':
                _, name, count = fields
                if (name not in views['ports'] or name in masters or name.upper() == top.upper()
                        or declarations[name.upper()] != 1 or int(count) < 1):
                    raise ValueError('Undeclared or conflicting macro master: ' + name)
                masters[name] = dict(instances=int(count), pins={}, supplies=[])
                continue
            if len(fields) == 2 and fields[0] == 'SUPPLY' and masters:
                if fields[1] not in views['ports'][name]:
                    raise ValueError('Unknown macro supply terminal')
                masters[name]['supplies'].append(fields[1].upper())
                continue
            if len(fields) != 7 or not masters or not re.fullmatch(r'metal([1-9]|10)', fields[2]):
                raise ValueError('Invalid macro terminal geometry')
            pin, port, layer, *coords = fields
            x1, y1, x2, y2 = map(int, coords)
            if x1 >= x2 or y1 >= y2:
                raise ValueError('Empty macro terminal geometry')
            # FreePDK45 layers 11,13,...,29 are metal1,...,metal10.
            number = 9 + 2 * int(layer[5:])
            masters[name]['pins'].setdefault(pin, []).append([int(port), number, x1, y1, x2, y2])
    if dbu <= 0 or not masters or len(set(name.upper() for name in masters)) != len(masters):
        raise ValueError('Missing or ambiguous black-box macro interface')
    for name, master in masters.items():
        if set(views['ports'][name]) != master['pins'].keys():
            raise ValueError('ODB and frozen LEF macro pins differ: ' + name)
    catalogue = out/'macro-blackboxes.json'
    save(catalogue, dict(top=top, dbu=dbu, masters=masters, layouts=views['layouts'], source_sha256=views['hashes']))

    # Preserve the pinned device extraction, connectivity, supply and comparison rules.
    # Blanking precedes simplify, which would otherwise discard the empty CDL subcircuits.
    script = deck.read_text()
    inserts = {'tap_layout = design_source.layout': (HERE/'lvs/blackbox.rb').read_text(),
               'schematic.simplify': '',
               'align': '''macro_links.each do |virtual, layers|
  hub = input(virtual, 0)
  layers.each do |layer|
    contact = input(virtual, layer)
    connect(hub, contact)
    connect(contact, [metal1,metal2,metal3,metal4,metal5,metal6,metal7,metal8,metal9,metal10][(layer - 11) / 2])
  end
end
macro_data.fetch("masters").each_key do |name|
  connect_implicit(name, "*")
end
# Finish hierarchical extraction before marking the abstract circuits.
netlist
macro_data.fetch("masters").each_key do |name|
  blank_circuit(name)
  blank_circuit(name.upcase) unless name == name.upcase
end
schematic.simplify
align'''}
    for anchor, replacement in inserts.items():
        marker = '\n' + anchor + '\n'
        if script.count(marker) != 1:
            raise ValueError('Unexpected locked LVS deck structure')
        script = script.replace(marker, '\n' + replacement + '\n')
    comparison = out/'compare-macro-blackboxes.lvs'
    comparison.write_text(script, encoding='utf-8')
    return catalogue, comparison

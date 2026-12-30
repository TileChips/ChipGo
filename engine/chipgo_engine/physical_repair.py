"""Select ORFS repairs from independently measured violations."""
import re
import xml.etree.ElementTree as ET
from collections import Counter, defaultdict

from constraint_checks import TIE_CELLS
from common import HERE, PLATFORM, TECHNOLOGY, manifest_path, read, sha


PORT = re.compile(r'[A-Za-z_][A-Za-z0-9_]*(?:\[[0-9]+\])?')
INSTANCE = re.compile(r'[A-Za-z0-9_.$/\[\]-]+')
DRIVER_RULE = read(HERE/'implementation-parameters.json')['implementation']['ELECTRICAL_UPSIZE']
DRIVER_FAMILIES = DRIVER_RULE['families']
DRIVE_STEPS = {f'{family}_X{size}': f'{family}_X{size*2}' for family in DRIVER_FAMILIES for size in (1, 2)}
DRIVE_STEPS.update(DRIVER_RULE['driveSteps'])
CELLS = {f'{family}_X{size}' for family in DRIVER_FAMILIES for size in (1, 2, 4)}
ELECTRICAL_HEADINGS = {'max slew':'max_slew', 'max capacitance':'max_cap', 'max fanout':'max_fanout'}
VIOLATING_PIN = re.compile(r'^(\S+)\s+[-+\d.eE]+\s+[-+\d.eE]+\s+[-+\d.eE]+\s+\(VIOLATED\)')


def valid_repair(kind, value):
    if not isinstance(value, list) or not value:
        return False
    if kind in ('ANTENNA_BUFFER_PORTS', 'ANTENNA_BUFFER_MACRO_OUTPUTS', 'ANTENNA_BUFFER_MACRO_TIES'):
        if value == ['*']:
            return True
        if any(not isinstance(name, str) for name in value) or len(set(value)) != len(value):
            return False
        if kind == 'ANTENNA_BUFFER_PORTS':
            return all(PORT.fullmatch(name) for name in value)
        return all(INSTANCE.fullmatch(instance) and PORT.fullmatch(pin)
                   for instance, _, pin in (name.rpartition('/') for name in value))
    if kind == 'DRC_CELL_REPLACEMENTS':
        if not all(isinstance(row, dict) and set(row) == {'from', 'to'} and
                   all(isinstance(v, str) and v in CELLS for v in row.values()) and
                   row['from'][:-1] == row['to'][:-1] and row['to'] not in TECHNOLOGY['defaultExclusions']
                   for row in value):
            return False
        old = {row['from'] for row in value}
        return len(old) == len(value) and old.isdisjoint(row['to'] for row in value)
    if kind != 'ELECTRICAL_UPSIZE':
        return False
    return all(isinstance(row,dict) and set(row)=={'instance','from','to'} and
               isinstance(row['instance'],str) and INSTANCE.fullmatch(row['instance']) and
               isinstance(row['from'],str) and isinstance(row['to'],str) and
               DRIVE_STEPS.get(row['from']) == row['to'] and row['to'] not in TECHNOLOGY['defaultExclusions']
               for row in value) and len({row['instance'] for row in value})==len(value)


_CONNECTION = re.compile(r'\(\s*([^\s()]+)\s+([^\s()]+)\s*\)')
_COORDINATE = re.compile(r'\(\s*(\*|-?\d+)\s+(\*|-?\d+)(?:\s+-?\d+)?\s*\)')
_WIRE = re.compile(r'\b(?:ROUTED|NEW|FIXED|COVER)\s+(metal\d+)\s+(?:TAPER\s+)?'
                   r'((?:\s*' + _COORDINATE.pattern + r')+)')


def _identifier(value):
    return value.replace('\\[', '[').replace('\\]', ']')


def _macro_pins(lefs, dbu):
    """Trust only explicit signal directions in the hard macros' frozen LEFs."""
    directions = {}
    for path in lefs:
        text = re.sub(r'#.*', '', path.read_text(encoding='utf-8'))
        for master, body in re.findall(r'(?ms)^\s*MACRO\s+(\S+)\s+(.*?)^\s*END\s+\1\s*$', text):
            if not re.search(r'\bCLASS\s+BLOCK\b', body):
                continue
            if master in directions:
                raise ValueError('Ambiguous hard macro: ' + master)
            pins, rectangles = {}, {}
            # LEF pin pads can contain lower metal shapes inside the macro GDS
            # that never appear as routed segments in the top-level DEF.
            size = re.search(r'\bSIZE\s+([\d.]+)\s+BY\s+([\d.]+)\s*;', body)
            origin = re.search(r'\bORIGIN\s+([-\d.]+)\s+([-\d.]+)\s*;', body)
            span = tuple(round(float(v)*dbu) for v in size.groups()) if size else None
            if origin and any(map(float, origin.groups())):
                span = None
            directions[master] = pins, rectangles, span
            for pin, spec in re.findall(r'(?ms)^\s*PIN\s+(\S+)\s+(.*?)^\s*END\s+\1\s*$', body):
                direction = re.search(r'\bDIRECTION\s+(OUTPUT|INPUT)\b', spec)
                if direction and not re.search(r'\bUSE\s+(?:POWER|GROUND)\b', spec):
                    if _identifier(pin) in pins:
                        raise ValueError('Ambiguous hard macro pin: '+pin)
                    pins[_identifier(pin)] = direction[1]
                    if span and direction[1] == 'INPUT':
                        rectangles[_identifier(pin)] = [
                            tuple(round(float(v)*dbu) for v in rect.split())
                            for rect in re.findall(r'\bRECT\s+((?:[-\d.]+\s+){3}[-\d.]+)\s*;', spec)]
    return directions


def _placed_pads(record, geometry, pads):
    """Project LEF rectangles through the DEF placement, ignoring unsupported transforms."""
    _, rectangles, span = geometry
    placement = re.search(r'\+\s+(?:FIXED|PLACED)\s+\(\s*(-?\d+)\s+(-?\d+)\s*\)\s+(FN|FS|N|S)\b', record)
    if not placement or not span:
        return
    x, y, orient = int(placement[1]), int(placement[2]), placement[3]
    w, h = span
    name = _identifier(record.split(maxsplit=2)[1])
    for pin, shapes in rectangles.items():
        for a, b, c, d in shapes:
            if orient in ('FN', 'S'):
                a, c = w-c, w-a
            if orient in ('FS', 'S'):
                b, d = h-d, h-b
            pads[name+'/'+pin].append((x+a, y+b, x+c, y+d))


def _def_nets(stream, directions, pads):
    """Keep only the current DEF record, including wrapped fanout and route lines."""
    macros, inputs, ties = {}, set(), set()
    section, lines = None, []
    for raw in stream:
        line = raw.strip()
        if line.startswith(('COMPONENTS ', 'PINS ', 'NETS ')):
            section = line.split()[0]
        elif line.startswith('END '):
            if section == 'NETS':
                break
            section, lines = None, []
        elif section:
            lines.append(line)
            if not line.endswith(';'):
                continue
            record = ' '.join(lines)
            lines.clear()
            if not record.startswith('- '):
                continue
            if section == 'COMPONENTS':
                _, name, master, *_ = record.split(maxsplit=3)
                if master in directions:
                    macros[name] = directions[master][0]
                    _placed_pads(record, directions[master], pads)
                elif master in TIE_CELLS:
                    ties.add(name)
            elif section == 'PINS':
                if re.search(r'\bDIRECTION\s+INPUT\b', record) and not re.search(r'\bUSE\s+(?:POWER|GROUND)\b', record):
                    inputs.add(record.split(maxsplit=2)[1])
            else:
                header, _, route = record.partition('+')
                connections = _CONNECTION.findall(header)
                sources, sinks = [], []
                tie_count = 0
                for inst, raw_pin in connections:
                    if inst == 'PIN' and raw_pin in inputs:
                        pin = _identifier(raw_pin)
                        sources.append(('ports', (pin,)) if PORT.fullmatch(pin) else None)
                    elif inst in ties and raw_pin == 'Z':
                        tie_count += 1
                    elif inst in macros:
                        name, pin = _identifier(inst), _identifier(raw_pin)
                        direction = macros[inst].get(pin)
                        valid = INSTANCE.fullmatch(name) and PORT.fullmatch(pin)
                        if direction == 'OUTPUT':
                            sources.append(('macro_outputs', (name+'/'+pin,)) if valid else None)
                        elif direction == 'INPUT' and valid:
                            sinks.append(name+'/'+pin)
                # Tie cells lack a diffusion area on this library. Match only a
                # single known constant driver and exclusively verified macro loads.
                source = None
                if tie_count == 1 and sinks and len(sinks)+1 == len(connections):
                    source = ('macro_tie_inputs', tuple(sinks))
                elif not tie_count and len(sources) == 1 and len(connections) > 1:
                    source = sources[0]
                yield source, route


def _markers(report, dbu, tile):
    """Bucket actual KLayout polygons by layer and position, independent of count."""
    index = defaultdict(lambda: defaultdict(list))
    count, properties, bounds = 0, {}, {}
    root = ET.parse(report).getroot()
    top = root.findtext('top-cell')
    for item in root.findall('./items/item'):
        layer = re.fullmatch(r'METAL([1-9]\d*)_ANTENNA', item.findtext('category', '').strip("'"))
        if not layer:
            continue
        count += 1
        if top and item.findtext('cell', top) != top:
            continue
        values = item.findall('./values/value')
        attributes = tuple(sorted(v.text for v in values if (v.text or '').startswith('[#')))
        if all(any(a.startswith('[#'+key+'] float:') for a in attributes) for key in ('agate','ametal','ratio')):
            properties[count] = layer[1], attributes
        for value in values:
            if not (value.text or '').startswith('polygon:'):
                continue
            points = [(round(float(x)*dbu), round(float(y)*dbu))
                      for x, y in re.findall(r'(-?[\d.]+),\s*(-?[\d.]+)', value.text)]
            if len(points) < 4:
                continue
            x, y = zip(*points)
            box = min(x), min(y), max(x), max(y)
            bounds[count] = box if count not in bounds else None
            for i in range(box[0]//tile, box[2]//tile+1):
                for j in range(box[1]//tile, box[3]//tile+1):
                    index['metal'+layer[1]][i, j].append((count, box, points))
    return count, index, properties, bounds


def _corroborate_pads(matches, properties, bounds, pads):
    """Require both the same KLayout net measurements and containment in its actual macro pad."""
    groups = {}
    for marker, source in matches.items():
        key = properties.get(marker)
        if key:
            groups[key] = source if groups.get(key, source) == source else None
    inferred = 0
    for marker in properties.keys() - matches.keys():
        source = groups.get(properties[marker])
        if not source or source[0] != 'macro_tie_inputs' or not bounds.get(marker):
            continue
        x, y, u, v = bounds[marker]
        if any(a <= x < u <= c and b <= y < v <= d for pin in source[1] for a,b,c,d in pads.get(pin, ())):
            matches[marker] = source
            inferred += 1
    return inferred


def _crosses(box, points, x, y, a, b):
    """Intersect a routed centerline with an orthogonal polygon, including jogs."""
    if max(x, a) <= box[0] or min(x, a) >= box[2] or max(y, b) <= box[1] or min(y, b) >= box[3]:
        return False
    if len(points) == 4:
        return True
    axis, fixed, lo, hi = (0, x, min(y, b), max(y, b)) if x == a else (1, y, min(x, a), max(x, a))
    cuts = sorted(p[1-axis] for p, q in zip(points, points[1:]+points[:1])
                  if (p[axis] > fixed) != (q[axis] > fixed))
    return any(left < hi and lo < right for left, right in zip(cuts[::2], cuts[1::2]))


def _touched_markers(route, index, tile):
    for wire in _WIRE.finditer(route):
        cells = index.get(wire[1])
        if not cells:
            continue
        points = _COORDINATE.findall(wire[2])
        x, y = map(int, points[0])
        # OpenDB also emits single-coordinate via landings. A stacked via
        # can be the only geometry on a layer reported by KLayout.
        for u, v in points[1:] or points:
            a, b = x if u == '*' else int(u), y if v == '*' else int(v)
            if x == a or y == b:
                for i in range(min(x, a)//tile, max(x, a)//tile+1):
                    for j in range(min(y, b)//tile, max(y, b)//tile+1):
                        for marker, box, polygon in cells.get((i, j), ()):
                            if _crosses(box, polygon, x, y, a, b):
                                yield marker
            x, y = a, b


def antenna_sources(def_file, drc_file, macro_lefs=()):
    """Resolve each marker to only one routed net and one supported driver."""
    with def_file.open(encoding='utf-8') as stream:
        units = next((line for line in stream if line.strip().startswith('UNITS DISTANCE MICRONS ')), None)
        if not units or (dbu := int(units.split()[3])) <= 0:
            raise ValueError('Missing DEF distance units')
        tile = dbu*4
        count, index, properties, bounds = _markers(drc_file, dbu, tile)
        result = dict(markers=count, attributed=0, ports=[], macro_outputs=[])
        if not index:
            return result
        matches, pads = {}, defaultdict(list)
        for source, route in _def_nets(stream, _macro_pins(macro_lefs, dbu), pads):
            # Several segments on one net corroborate the same finding. A
            # second net, even with an unknown driver, makes it ambiguous.
            for marker in set(_touched_markers(route, index, tile)):
                matches[marker] = None if marker in matches else source
    if corroborated := _corroborate_pads(matches, properties, bounds, pads):
        result['corroborated_macro_markers'] = corroborated
    sources = [source for source in matches.values() if source]
    result['attributed'] = len(sources)
    for key in ('ports', 'macro_outputs', 'macro_tie_inputs'):
        names = {name for kind, pins in sources if kind == key for name in pins}
        if names or key in result:
            result[key] = sorted(names)
    if count > len(sources):
        result['unattributed'] = {'no_route_match': count-len(matches),
                                  'ambiguous_or_unsupported': len(matches)-len(sources)}
    return result


def antenna_ports(def_file, drc_file):
    return antenna_sources(def_file, drc_file)['ports']


def _frozen_lefs(work):
    root = manifest_path(work, 'input')
    if not (root/'config.json').is_file():
        return []
    paths = read(manifest_path(root, 'config.json')).get('ADDITIONAL_LEFS', [])
    if not isinstance(paths, list) or any(not isinstance(path, str) or not path.endswith('.lef') for path in paths):
        raise ValueError('Invalid macro LEF list')
    locks = read(work/'input-lock.json') if (work/'input-lock.json').is_file() else None
    files = []
    for path in paths:
        rel = path.removeprefix('dir::').replace('\\', '/')
        file = manifest_path(root, rel)
        if locks is not None and sha(file) != locks.get(rel):
            raise ValueError('Changed macro LEF: '+rel)
        files.append(file)
    return files


def _strip_inverter_pairs(function):
    # Drive-strength variants can add paired inversions around the entire output.
    # Never simplify a subexpression or evaluate arbitrary Liberty expressions.
    while function.startswith('!(!(') and function.endswith('))'):
        inner = function[4:-2]
        depth = 0
        for char in inner:
            depth += (char == '(') - (char == ')')
            if depth < 0:
                return function
        if depth or not inner:
            return function
        function = inner
    return function


def library_replacements(work, candidates):
    """Require matching pins and functions in the stage's frozen technology."""
    platform = work/'stage-toolchain/platforms'/PLATFORM
    for key in ('liberty', 'cellLef'):
        name = TECHNOLOGY['files'][key]
        path = platform/name
        if (not path.is_file() or not path.resolve().is_relative_to(work.resolve())
                or sha(path) != TECHNOLOGY['assetHashes'][name]):
            return []
    lib = (platform/TECHNOLOGY['files']['liberty']).read_text(encoding='utf-8')
    lef = (platform/TECHNOLOGY['files']['cellLef']).read_text(encoding='utf-8')
    masters = set(re.findall(r'^MACRO\s+(\S+)', lef, re.M))
    names = {row[key] for row in candidates for key in ('from','to')}
    signature = {}
    for cell in re.finditer(r'^\s*cell\s*\((\w+)\)\s*\{(.*?)(?=^\s*cell\s*\(|\Z)', lib, re.M|re.S):
        if cell[1] not in names or re.search(r'\bdont_use\s*:\s*true', cell[2]):
            continue
        pins = re.split(r'^\s*pin\s*\((\w+)\)\s*\{', cell[2], flags=re.M)
        signature[cell[1]] = {}
        for name, body in zip(pins[1::2], pins[2::2]):
            direction = re.search(r'\bdirection\s*:\s*(\w+)', body)
            function = re.search(r'\bfunction\s*:\s*"([^"]+)"', body)
            if direction:
                value = function[1] if function else None
                if value:
                    value = _strip_inverter_pairs(value)
                signature[cell[1]][name] = (direction[1], value)
    eligible = []
    for row in candidates:
        old, new = row['from'], row['to']
        if (old not in masters or new not in masters or new in TECHNOLOGY['defaultExclusions']
                or not signature.get(old) or signature[old] != signature.get(new)):
            continue
        # Slew reports can name a receiver. Never upsize the load as if it
        # were the driver. Cell-local DRC alternatives have no measured pins.
        outputs = {name for name, (direction, fn) in signature[old].items() if direction == 'output' and fn}
        if outputs and ('pins' not in row or outputs.intersection(row['pins'])):
            eligible.append(row)
    return eligible


def _internal_spacing(item, master):
    """Require both KLayout edges to lie on facing rectangles in the locked cell LEF."""
    rule = re.fullmatch(r'METAL(\d+)\.\d+', item.findtext('category', '').strip("'"))
    size = re.search(r'\bSIZE\s+([\d.]+)\s+BY\s+([\d.]+)\s*;', master)
    if not rule or not size or not re.search(r'\bCLASS\s+CORE\s*;', master):
        return False
    width, height = map(float, size.groups())
    rectangles = []
    layer = None
    for line in master.splitlines():
        words = line.split()
        if words[:1] == ['LAYER']:
            layer = words[1]
        elif layer == 'metal'+rule[1] and words[:1] == ['RECT']:
            rectangles.append(tuple(map(float, words[1:5])))
    point = r'([\d.]+),([\d.]+)'
    edge = rf'\({point};{point}\)'
    pairs = item.findall('./values/value')
    if len(pairs) != 1 or not (pair := re.fullmatch(rf'edge-pair: {edge}/{edge}', pairs[0].text or '')):
        return False
    coords = list(map(float, pair.groups()))
    points = list(zip(coords[::2], coords[1::2]))
    if not all(0 < x < width and 0 < y < height for x, y in points):
        return False
    # Rotate vertical pairs to use the same exact edge containment test.
    if points[0][0] == points[1][0]:
        points = [(y,x) for x,y in points]
        rectangles = [(b,a,d,c) for a,b,c,d in rectangles]
    (a,y),(b,y2),(c,z),(d,z2) = points
    if y != y2 or z != z2 or y == z or a == b or c == d:
        return False
    low, high = sorted(((y,min(a,b),max(a,b)), (z,min(c,d),max(c,d))))
    return (any(t == low[0] and l <= low[1] and low[2] <= r for l,_,r,t in rectangles)
            and any(b == high[0] and l <= high[1] and high[2] <= r for l,b,r,_ in rectangles))


def internal_drc_cells(work, verdict, config, *, substitutions=None):
    """Return only placed, replaceable standard cells with proven cell-local spacing errors."""
    layout = verdict.get('layout_verification') or {}
    counts = layout.get('categories') or {}
    top = config.get('DESIGN_NAME')
    if (not TECHNOLOGY['cellRepairs'] or layout.get('tool') != 'KLayout'
            or layout.get('deck') != TECHNOLOGY['files']['drc']
            or not any(re.fullmatch(r'METAL\d+\.\d+', name.strip("'")) for name in counts)):
        return []

    def checked(relative, digest):
        file = work/relative
        if not file.resolve().is_relative_to(work.resolve()) or sha(file) != digest:
            raise ValueError('Changed physical evidence')
        return file

    report = checked(layout['report'], layout['report_sha256'])
    root = ET.parse(report).getroot()
    items = root.findall('./items/item')
    if (root.tag != 'report-database' or root.findtext('top-cell') != top
            or root.findtext('description') != TECHNOLOGY['drcDescription']
            or len(items) != layout.get('violations')
            or Counter(item.findtext('category') for item in items) != counts):
        return []
    by_cell = defaultdict(list)
    for item in items:
        name = item.findtext('cell', '')
        if name != top and re.fullmatch(r'[A-Za-z][A-Za-z0-9_]{0,72}_X[1-9]\d{0,3}', name):
            by_cell[name].append(item)
    if not by_cell or len(by_cell) > 16:
        return []
    artifacts = verdict['artifacts']
    if layout.get('gds_sha256') != artifacts['gds']['sha256']:
        return []
    checked(artifacts['gds']['path'], layout['gds_sha256'])
    final_def = checked(artifacts['def']['path'], artifacts['def']['sha256'])
    placed = Counter()
    with final_def.open(encoding='utf-8') as stream:
        for line in stream:
            if line.strip() == 'END COMPONENTS':
                break
            row = re.match(r'\s*-\s+\S+\s+(\S+)\s+.*?\+\s+(?:PLACED|FIXED)\b', line)
            if row and row[1] in by_cell:
                placed[row[1]] += 1
    platform = work/'stage-toolchain/platforms'/PLATFORM
    for key in ('cellLef','gds','drc'):
        name = TECHNOLOGY['files'][key]
        checked(platform/name, TECHNOLOGY['assetHashes'][name])
    lef = (platform/TECHNOLOGY['files']['cellLef']).read_text(encoding='utf-8')
    masters = dict(re.findall(r'^MACRO\s+(\S+)\s+(.*?)^END\s+\1\s*$', lef, re.M|re.S))
    forbidden = set(TECHNOLOGY['defaultExclusions']) | set(config.get('ADDITIONAL_DONT_USE_CELLS', []))
    alternatives = []
    for name in placed.keys() - forbidden:
        if not all(_internal_spacing(item, masters.get(name,'')) for item in by_cell[name]):
            continue
        family = name.rsplit('_X',1)[0]
        for other in masters.keys() - forbidden - by_cell.keys():
            if re.fullmatch(re.escape(family)+r'_X[1-9]\d*',other):
                alternatives.append({'from':name, 'to':other})
    variants = library_replacements(work, alternatives) if alternatives else []
    eligible = {row['from'] for row in variants}
    if substitutions is not None:
        for name in sorted(eligible):
            choices = [row for row in variants if row['from'] == name and valid_repair('DRC_CELL_REPLACEMENTS', [row])]
            if choices:
                substitutions.append(min(choices, key=lambda row: (abs(int(row['to'][-1])-int(name[-1])), row['to'])))
    return [{'cell':name, 'instances':placed[name], 'markers':len(by_cell[name]),
             'rules':sorted({item.findtext('category').strip("'") for item in by_cell[name]})}
            for name in sorted(eligible)]


def _electrical_pins(report, active):
    pins = set()
    section = None
    with report.open(encoding='utf-8') as stream:
        for raw in stream:
            line = raw.strip()
            if line in ELECTRICAL_HEADINGS:
                section = ELECTRICAL_HEADINGS[line]
            elif line.startswith(('finish ', '===')):
                section = None
            elif section in active and (row := VIOLATING_PIN.match(line)):
                pins.add(_identifier(row[1]))
    return pins


def _electrical_repairs(work, verdict, top, final_def):
    checks = verdict.get('electrical_checks') or {}
    active = {key for key in ('max_cap', 'max_slew') if checks.get(key, {}).get('status') == 'violations'}
    if not active:
        return []
    counts = [checks[key].get('count') for key in active]
    reported = sum(counts) if all(type(n) is int for n in counts) else None
    summary = verdict['electrical_repair'] = dict(
        reported_violations=reported, reported_pins=0, eligible_instances=0,
        skipped={'unverified_evidence': 1},
        guidance='Check the frozen routed DEF, final electrical report and library evidence before selecting drivers.')
    relative = f'implementation/reports/{PLATFORM}/{top}/base/6_finish.rpt'
    report = manifest_path(work, relative)
    if 'physical_checks' in verdict:
        checks_receipt = (verdict.get('physical_checks') or {}).get('electrical') or {}
        evidence = checks_receipt.get('evidence')
        if not isinstance(evidence, dict) or evidence.get(relative) != sha(report):
            return []

    endpoints = _electrical_pins(report, active)
    summary['reported_pins'] = len(endpoints)
    pins = defaultdict(set)
    skipped = Counter()
    for endpoint in sorted(endpoints):
        instance, _, pin = endpoint.rpartition('/')
        if not INSTANCE.fullmatch(instance) or not pin:
            skipped['unresolved_endpoint'] += 1
        else:
            pins[instance].add(pin)

    instances = {}
    if pins:
        with final_def.open(encoding='utf-8') as stream:
            for line in stream:
                if line.strip() == 'END COMPONENTS':
                    break
                row = re.match(r'\s*-\s+(\S+)\s+(\S+)\s+\+', line)
                if row and (instance := _identifier(row[1])) in pins:
                    # Normalization must not conflate two distinct DEF names.
                    instances[instance] = row[2] if instance not in instances else None

    config = manifest_path(work, 'input/config.json')
    excluded = set(TECHNOLOGY['defaultExclusions'])
    if config.is_file():
        excluded.update(read(config).get('ADDITIONAL_DONT_USE_CELLS', []))
    candidates = []
    for name, terminals in pins.items():
        master = instances.get(name)
        if not master:
            skipped['unmatched_instance'] += 1
        elif master in DRIVER_RULE['driveSteps'].values() and master not in DRIVE_STEPS:
            # Use the same frozen Liberty/LEF output check as swaps. A
            # maximum-drive leaf is an observation, never a self replacement.
            candidates.append({'instance':name, 'from':master, 'to':master, 'pins':terminals})
        elif master not in DRIVE_STEPS:
            skipped['unsupported_or_maximum_drive'] += 1
        elif (target := DRIVE_STEPS[master]) in excluded:
            skipped['excluded_target'] += 1
        else:
            candidates.append({'instance': name, 'from': master, 'to': target, 'pins': terminals})
    eligible = library_replacements(work, candidates) if candidates else []
    if len(eligible) < len(candidates):
        skipped['unverified_output_or_library'] += len(candidates) - len(eligible)
    saturated = sorted(row['instance'] for row in eligible if row['from'] == row['to'])
    eligible = [row for row in eligible if row['from'] != row['to']]
    if saturated:
        summary.update(overloaded_clock_buffers=len(saturated), clock_buffer_examples=saturated[:12])
    summary.update(eligible_instances=len(eligible), skipped=dict(skipped))
    guidance = 'Apply instance changes only to the same CTS drivers. Repeat extracted timing and independent acceptance.'
    if not eligible or skipped or (reported and reported > len(endpoints)):
        margins = [key for kind, key in [('max_cap', 'CAP_MARGIN'), ('max_slew', 'SLEW_MARGIN')] if kind in active]
        guidance = (f'{len(eligible)} verified driver changes for {len(endpoints)} reported pins. '
                    f'Inspect the remaining loads and fanout. Tune {" and ".join(margins)} or the corresponding '
                    'global-route repair margins without changing the SDC or Liberty limits. ' + guidance)
    if saturated:
        guidance = ('Maximum-drive clock outputs violate slew or capacitance. Reduce CTS_CLUSTER_SIZE '
                    'or CTS_CLUSTER_DIAMETER from placement and recheck skew, setup, hold and DRV. ' + guidance)
    summary['guidance'] = guidance
    return [{key: row[key] for key in ('instance', 'from', 'to')}
            for row in sorted(eligible, key=lambda row: row['instance'])]


def measured_repairs(work, verdict, top):
    if not TECHNOLOGY['cellRepairs']:
        return {}
    artifacts=verdict.get('artifacts') or {}
    layout=verdict.get('layout_verification') or {}
    changes={}
    try:
        final_def=work/artifacts['def']['path']
        if not final_def.resolve().is_relative_to(work.resolve()) or sha(final_def)!=artifacts['def']['sha256']:
            return {}
    except (OSError, KeyError, TypeError):
        return {}
    if layout.get('violations') and TECHNOLOGY['capabilities']['antennaRepairMode'] == 'buffer_isolation':
        try:
            report=work/layout['report']
            if report.resolve().is_relative_to(work.resolve()) and sha(report)==layout['report_sha256']:
                sources = antenna_sources(final_def, report, _frozen_lefs(work))
                verdict['antenna_sources'] = sources
                if sources['ports']:
                    changes['ANTENNA_BUFFER_PORTS'] = sources['ports']
                if sources['macro_outputs']:
                    changes['ANTENNA_BUFFER_MACRO_OUTPUTS'] = sources['macro_outputs']
                if sources.get('macro_tie_inputs'):
                    changes['ANTENNA_BUFFER_MACRO_TIES'] = sources['macro_tie_inputs']
        except (OSError, ValueError, KeyError, TypeError, OverflowError, ET.ParseError):
            pass
    if layout.get('violations') and 'DRC_CELL_REPLACEMENTS' in TECHNOLOGY['cellRepairs']:
        try:
            config = read(work/'input/config.json')
            replacements = []
            cells = internal_drc_cells(work, verdict, config, substitutions=replacements)
            if cells:
                verdict['cell_drc_sources'] = cells
            if replacements and len(replacements) == len(cells):
                changes['DRC_CELL_REPLACEMENTS'] = replacements
        except (OSError, ValueError, KeyError, TypeError, ET.ParseError):
            pass
    try:
        drivers = _electrical_repairs(work, verdict, top, final_def)
        if drivers:
            changes['ELECTRICAL_UPSIZE'] = drivers
    except (OSError, ValueError, KeyError, TypeError, ET.ParseError):
        pass
    return changes

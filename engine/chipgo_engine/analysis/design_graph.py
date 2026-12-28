"""Extract a bounded, provenance-carrying projection. No design files are modified."""
import gzip
import json
import math
import os
import re
import tempfile
from pathlib import Path


def mapped_cells(lines, top=None):
    """Only trust unambiguous top-level names in the Verilog fallback."""
    cells, seen = {}, set()
    module = None
    declarations = 0
    source = None
    for line in lines:
        line = line.strip()
        if not line:
            continue
        declaration = re.match(r'module\s+([^\s(;]+)', line)
        if declaration:
            declarations += 1
            if top is None and declarations > 1:
                return {}
            module = declaration[1].removeprefix('\\')
            source = None
            continue
        if line.startswith('endmodule'):
            module = source = None
            continue
        if declarations and (module is None or (top and module != top)):
            continue
        if line.startswith('(*'):
            match = re.search(r'\bsrc\s*=\s*"([^"]+)"', line)
            if match:
                source = match[1]
            continue
        match = re.fullmatch(r'([^\s]+)\s+([^\s(]+)\s*\(', line)
        if match:
            name = identifier(match[2].removeprefix('\\'))
            if name in seen:
                cells.pop(name, None)
            elif source:
                cells[name] = {'type': match[1], 'attributes': {'src': source}}
            seen.add(name)
        source = None
    return cells


def identifier(name):
    # DEF escapes vector brackets, while OpenSTA and Yosys print literal brackets.
    return re.sub(r'\\([\[\]])', r'\1', name)


def data_path(arrival, start, end):
    """Keep only the register-to-register data portion of a full OpenSTA report."""
    if not start or not end or start == end:
        return None
    # The two numeric columns before the transition are incremental delay and arrival.
    number = r'[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?'
    pattern = re.compile(rf'({number})\s+{number}\s+[\^v]\s+(\S+/\S+)\s+\(')
    points = []
    for line in arrival.splitlines():
        match = pattern.search(line)
        if not match:
            if points and re.search(r'[\^v]\s+\S+/\S+\s+\(', line):
                return None
            continue
        pin = identifier(match[2])
        instance = pin.rsplit('/', 1)[0]
        if instance == identifier(start):
            # Discard launch clock latency and clock-to-Q.
            points = [dict(pin=pin)]
        elif points:
            delay = float(match[1])
            if len(points) >= 256 or not math.isfinite(delay) or delay < 0:
                return None
            points.append(dict(pin=pin, incrementNs=delay))
            if instance == identifier(end):
                return points
    return None


def link_sources(yosys, known, node, edge):
    """Resolve cells under their enclosing module instance, never by a leaf suffix alone."""
    modules = (yosys or {}).get('modules', {})
    children = {c.get('type') for m in modules.values() for c in m.get('cells', {}).values()}
    roots = [name for name, m in modules.items() if str(m.get('attributes', {}).get('top', '')).lstrip('0') == '1']
    if not roots:
        roots = [name for name in modules if name not in children]
    # Two independent roots can assign unrelated source locations to the same leaf.
    if len(roots) != 1:
        return
    pending = [(roots[0], '', 0)]
    remaining = 500000
    while pending:
        module, prefix, depth = pending.pop()
        for raw, cell in modules[module].get('cells', {}).items():
            remaining -= 1
            if remaining < 0 or depth > 64:
                return False
            name = prefix + identifier(raw.removeprefix('\\'))
            kind = cell.get('type')
            if kind in modules and modules[kind].get('cells'):
                pending.append((kind, name+'/', depth+1))
            target = 'instance:' + name
            if target not in known:
                continue
            if kind:
                edge(node('cell', roots[0]+'/'+name, master=kind), target,
                     'implemented_as', 'Yosys name', 0.6)
            for location in dict.fromkeys(str(cell.get('attributes', {}).get('src') or '').split('|')):
                if location:
                    edge(node('rtl', location), target, 'mapped_to', 'Yosys src')
    return True


def extract(lines, timing='', yosys=None, limit=120000):
    graph = dict(objects=[], edges=[], paths=[], origin=None, dbu=None, truncated=False)
    known = set()
    route_limit = limit // 3
    routes = 0

    def node(kind, name, **attrs):
        key = kind + ':' + name
        if key not in known:
            if len(known) >= limit:
                graph['truncated'] = True
                return None
            known.add(key)
            graph['objects'].append(dict(id=key, kind=kind, name=name, **attrs))
        return key

    def edge(a, b, relation, source, confidence=1):
        if a and b and len(graph['edges']) < limit * 3:
            graph['edges'].append([a, b, relation, source, confidence])
        elif a and b:
            graph['truncated'] = True

    section, record = '', ''
    for line in lines:
        line = line.strip()
        if line.startswith('UNITS DISTANCE MICRONS'):
            graph['dbu'] = int(line.split()[3])
        elif line.startswith('DIEAREA'):
            graph['origin'] = list(map(int, re.findall(r'-?\d+', line)))[:2]
        elif line.startswith(('COMPONENTS ', 'NETS ', 'PINS ')):
            section = line.split()[0]
        elif line.startswith('END '):
            section = record = ''
        elif section:
            if len(record) < 65536:
                record += ' ' + line
            else:
                graph['truncated'] = True
            if not line.endswith(';'):
                continue
            words = record.split()
            if len(words) >= 3 and words[0] == '-':
                words[1] = identifier(words[1])
                loc = re.search(r'(?:PLACED|FIXED)\s+\(\s*(-?\d+)\s+(-?\d+)', record)
                box = [int(loc[1]), int(loc[2])] * 2 if loc else None
                if section == 'COMPONENTS':
                    node('instance', words[1], master=words[2], box=box)
                elif section == 'PINS':
                    node('port', words[1], box=box)
                else:
                    net = node('net', words[1])
                    for inst, pin in re.findall(r'\(\s*(\S+)\s+(\S+)\s*\)', record.split('+')[0]):
                        inst, pin = identifier(inst), identifier(pin)
                        if inst == 'PIN':
                            edge(net, node('port', pin), 'connects', 'DEF')
                        else:
                            p = node('pin', inst + '/' + pin)
                            edge(net, p, 'connects', 'DEF')
                            edge(p, node('instance', inst), 'on', 'DEF')
                    total, points = 0, []
                    for branch in re.finditer(r'\b(?:ROUTED|NEW|FIXED|COVER)\s+(\S+)(.*?)(?=\bNEW\b|\+|;|$)', record):
                        layer, prev = branch[1], None
                        for x, y in re.findall(r'\(\s*(\*|-?\d+)\s+(\*|-?\d+)(?:\s+-?\d+)?\s*\)', branch[2]):
                            if not prev and '*' in (x, y):
                                graph['truncated'] = True
                                continue
                            pt = [prev[0] if x == '*' else int(x), prev[1] if y == '*' else int(y)]
                            if prev and prev != pt:
                                points.extend([prev, pt])
                                length = sum(abs(a-b) for a, b in zip(prev, pt))
                                total += length
                                if routes < route_limit:
                                    routes += 1
                                    rect = [min(prev[0], pt[0]), min(prev[1], pt[1]),
                                            max(prev[0], pt[0]), max(prev[1], pt[1])]
                                    key = node('route', f'{words[1]}:{routes}', layer=layer,
                                               start=prev, end=pt, box=rect, length=length)
                                    edge(net, key, 'segment', 'DEF')
                                else:
                                    graph['truncated'] = True
                            prev = pt
                    if points and net:
                        extent = sum(max(row)-min(row) for row in zip(*points))
                        if extent:
                            graph.setdefault('routing', {})[net] = dict(length=total, span=extent,
                                                                       ratio=total/extent)
            record = ''
    graph['clocks'] = []
    graph['clockPaths'] = []
    clock_pattern = (r'(?m)^Clock\s+(\S+)\s+([+-]?[\d.]+)\s+source latency\s+(\S+)[^\n]*\n'
                     r'\s*([+-]?[\d.]+)\s+target latency\s+(\S+)[^\n]*\n'
                     r'(?:[^\n]*\n){0,6}?\s*([+-]?[\d.]+)\s+(setup|hold) skew')
    for clock, source, launch, target, capture, skew, mode in re.findall(clock_pattern, timing):
        graph['clocks'].append(dict(clock=clock, launch=launch, capture=capture, mode=mode,
                                    sourceNs=float(source), targetTermNs=float(target), skewNs=float(skew),
                                    source='OpenSTA report_clock_skew'))
    if timing.count('Startpoint:') > 40:
        graph['truncated'] = True
    for block in timing.split('Startpoint:')[1:41]:
        slack = re.search(r'(-?[\d.]+)\s+slack\s+\((?:MET|VIOLATED)\)', block)
        if not slack:
            continue
        pins = []
        for pin in re.findall(r'(\S+/\S+)[ \t]+\((?!net\))', block[:slack.start()]):
            pin = identifier(pin)
            instance = pin.rsplit('/', 1)[0]
            if 'pin:' + pin in known:
                pins.append(pin)
            elif 'instance:' + instance in known:
                pins.append(pin)
                edge(node('pin', pin), 'instance:' + instance, 'on', 'OpenSTA')
        endpoint = re.search(r'Endpoint:\s*(\S+)', block)
        mode = re.search(r'Path Type:\s*(min|max)', block)
        # Only retain expanded clock paths ending at the reported register.
        # Input/output delays and unexpanded network delays are not clock trees.
        arrival, _, required = block[:slack.start()].partition('data arrival time')
        for role, part, register in [('launch', arrival, block.split()[0]),
                                     ('capture', required, endpoint[1] if endpoint else None)]:
            if not register or 'clock source latency' not in part:
                continue
            clock = re.search(r'\bclock\s+(\S+)\s+\((?:rise|fall) edge\)', part)
            branch = []
            for pin in re.findall(r'[\^v]\s+(\S+/\S+)[ \t]+\(', part.split('clock source latency', 1)[1]):
                pin = identifier(pin)
                branch.append(pin)
                if pin.rsplit('/', 1)[0] == identifier(register):
                    graph['clockPaths'].append(dict(clock=clock[1] if clock else None, role=role,
                                                    sink=pin, pins=branch[:128], truncated=len(branch) > 128))
                    break
        path = dict(start=block.split()[0], end=endpoint[1] if endpoint else None,
                    check=({'min': 'hold', 'max': 'setup'}[mode[1]] if mode else None),
                    slack=float(slack[1]), pins=pins)
        points = data_path(arrival, path['start'], path['end']) if 'data arrival time' in block else None
        if points:
            path['dataPoints'] = points
        graph['paths'].append(path)
    if link_sources(yosys, known, node, edge) is False:
        graph['truncated'] = True
    return graph


def publish(work):
    """Use the frozen final DEF and OpenSTA report only once they have been published."""
    work = Path(work)
    target = work/'design-graph.json.gz'
    files = list(work.glob('input/runs/flow/final/def/*.def'))
    if len(files) != 1 or files[0].resolve() != files[0] or target.exists():
        return
    reports = list(work.glob('implementation/reports/*/*/base/6_finish.rpt'))
    timing = ''
    if len(reports) == 1 and reports[0].resolve() == reports[0]:
        with reports[0].open(errors='replace') as f:
            timing = f.read(8388608)
    yosys = None
    for netlist in sorted(work.glob('implementation/results/*/*/base/*synth*.json')):
        if netlist.resolve() != netlist or netlist.stat().st_size >= 16*1024*1024:
            continue
        try:
            candidate = json.loads(netlist.read_text())
        except (OSError, ValueError):
            continue
        if isinstance(candidate, dict) and isinstance(candidate.get('modules'), dict):
            yosys = candidate
            break
    if not yosys:
        mapped = list(work.glob('implementation/results/*/*/base/1_2_yosys.v'))
        if len(mapped) == 1 and mapped[0].resolve() == mapped[0] and mapped[0].stat().st_size <= 64*1024*1024:
            with mapped[0].open(errors='replace') as stream:
                cells = mapped_cells(stream, mapped[0].parent.parent.name)
            if cells:
                yosys = {'modules': {mapped[0].parent.parent.name: {'cells': cells}}}
    with files[0].open(errors='replace') as f:
        result = extract(f, timing, yosys)
        result['truncated'] |= len(timing) >= 8388608
        result['sources'] = dict(timing=bool(timing), rtl=any(e[2] == 'mapped_to' for e in result['edges']),
                                 geometry='DEF')
    with tempfile.NamedTemporaryFile(dir=work, delete=False) as tmp:
        with gzip.GzipFile(fileobj=tmp, mode='wb', compresslevel=3) as stream:
            stream.write(json.dumps(result, separators=(',', ':')).encode())
    os.replace(tmp.name, target)


"""Select and render bounded ORFS repairs from measured violations."""
import re
import xml.etree.ElementTree as ET
from collections import Counter, defaultdict

from common import HERE, PLATFORM, TECHNOLOGY, read, sha


PORT = re.compile(r'[A-Za-z_][A-Za-z0-9_]*(?:\[\d+\])?')
INSTANCE = re.compile(r'[A-Za-z0-9_.$/\[\]-]+')
DRIVER_FAMILIES = read(HERE/'implementation-parameters.json')['implementation']['ELECTRICAL_UPSIZE']['families']
DRIVER = re.compile(rf'({"|".join(DRIVER_FAMILIES)})_X(1|2)')
CELLS = {f'{family}_X{size}' for family in DRIVER_FAMILIES for size in (1, 2, 4)}
ELECTRICAL_HEADINGS = {'max slew':'max_slew', 'max capacitance':'max_cap', 'max fanout':'max_fanout'}
VIOLATING_DRIVER = re.compile(r'^([A-Za-z0-9_.$/\[\]-]+)/\S+\s+[-+\d.eE]+\s+[-+\d.eE]+\s+[-+\d.eE]+\s+\(VIOLATED\)')


def valid_repair(kind, value):
    if not isinstance(value, list) or not 1 <= len(value) <= 16:
        return False
    if kind == 'ANTENNA_BUFFER_PORTS':
        return all(isinstance(port,str) and PORT.fullmatch(port) for port in value) and len(set(value)) == len(value)
    return all(isinstance(row,dict) and set(row)=={'instance','from','to'} and
               isinstance(row['instance'],str) and INSTANCE.fullmatch(row['instance']) and
               isinstance(row['from'],str) and isinstance(row['to'],str) and
               row['from'] in CELLS and row['to'] in CELLS and row['to'] not in TECHNOLOGY['defaultExclusions'] and
               row['from'][:-1]==row['to'][:-1] and int(row['from'][-1])*2==int(row['to'][-1])
               for row in value) and len({row['instance'] for row in value})==len(value)


def antenna_ports(def_file, drc_file):
    """Match marker bounds to unique routed DEF nets with one input port and one load."""
    markers=[]
    for item in ET.parse(drc_file).findall('./items/item'):
        match=re.fullmatch(r'METAL([1-9]\d*)_ANTENNA',item.findtext('category',''))
        polygon=next((v.text for v in item.findall('./values/value') if (v.text or '').startswith('polygon:')),None)
        if match and polygon:
            points=[tuple(map(float,p)) for p in re.findall(r'(-?[\d.]+),(-?[\d.]+)',polygon)]
            if points:
                xs,ys=zip(*points)
                markers.append(('metal'+match[1],(min(xs),min(ys),max(xs),max(ys))))
    if not markers or len(markers)>256:
        return []
    markers_by_layer=defaultdict(list)
    for index,(layer,bounds) in enumerate(markers):
        markers_by_layer[layer].append((index,bounds))
    candidates=defaultdict(set)
    ports={}
    inputs=set()
    net=None
    in_nets=False
    dbu=None
    with def_file.open(encoding='utf-8') as stream:
        for line in stream:
            line=line.strip()
            if line.startswith('UNITS DISTANCE MICRONS '):
                dbu=int(line.split()[3])
            if line.startswith('NETS '):
                in_nets=True
            elif line=='END NETS':
                break
            elif not in_nets:
                pin=re.match(r'- (\S+) \+ NET \S+ \+ DIRECTION INPUT\b',line)
                if pin:
                    inputs.add(pin[1])
            elif line.startswith('- '):
                net=line.split()[1]
                connections=re.findall(r'\( (\S+) (\S+) \)',line.split('+',1)[0])
                if len(connections)==2:
                    for instance,pin in connections:
                        if instance=='PIN' and pin in inputs and PORT.fullmatch(pin):
                            ports[net]=pin
            elif net and dbu and (wire:=re.match(r'(?:\+ ROUTED|NEW) (metal\d+) (?:TAPER )?\( (-?\d+) (-?\d+)(?: -?\d+)? \) \( (\*|-?\d+) (\*|-?\d+)(?: -?\d+)? \)',line)):
                layer,x1,y1,x2,y2=wire.groups()
                x1,y1,x2,y2=[int(v)/dbu for v in (x1,y1,x1 if x2=='*' else x2,y1 if y2=='*' else y2)]
                for index,(xmin,ymin,xmax,ymax) in markers_by_layer.get(layer,()):
                    if xmin-.2<=min(x1,x2)<=max(x1,x2)<=xmax+.2 and ymin-.2<=min(y1,y2)<=max(y1,y2)<=ymax+.2:
                        if abs(x2-x1)+abs(y2-y1) >= .75*max(xmax-xmin,ymax-ymin):
                            candidates[index].add(net)
    matched=set()
    for nets in candidates.values():
        if len(nets)==1:
            net=next(iter(nets))
            if net in ports:
                matched.add(ports[net])
    return sorted(matched)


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
    return [row for row in candidates if row['from'] in masters and row['to'] in masters and
            row['to'] not in TECHNOLOGY['defaultExclusions'] and signature.get(row['from']) and
            signature[row['from']] == signature.get(row['to']) and
            any(direction=='output' and function for direction,function in signature[row['from']].values())]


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


def internal_drc_cells(work, verdict, config):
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
            row = re.match(r'\s*- \S+ (\S+) \+ (?:PLACED|FIXED)\b', line)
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
    eligible = {row['from'] for row in library_replacements(work,alternatives)} if alternatives else set()
    return [{'cell':name, 'instances':placed[name], 'markers':len(by_cell[name]),
             'rules':sorted({item.findtext('category').strip("'") for item in by_cell[name]})}
            for name in sorted(eligible)]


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
    if layout.get('violations'):
        try:
            report=work/layout['report']
            if report.resolve().is_relative_to(work.resolve()) and sha(report)==layout['report_sha256']:
                ports=antenna_ports(final_def,report)
                if ports and len(ports)<=16:
                    changes['ANTENNA_BUFFER_PORTS']=ports
        except (OSError, ValueError, KeyError, TypeError, ET.ParseError):
            pass
    try:
        electrical=verdict.get('electrical_checks') or {}
        if any(electrical.get(k,{}).get('status')=='violations' for k in ('max_cap','max_slew')):
            report=work/'implementation/reports'/PLATFORM/top/'base/6_finish.rpt'
            expected=(verdict.get('physical_checks') or {}).get('electrical',{}).get('evidence',{}).get(
                report.relative_to(work).as_posix())
            if expected is not None and sha(report)!=expected:
                return changes
            names=set()
            section=None
            with report.open(encoding='utf-8') as stream:
                for line in stream:
                    line=line.strip()
                    if line in ELECTRICAL_HEADINGS:
                        section=ELECTRICAL_HEADINGS[line]
                    elif line.startswith('finish '):
                        section=None
                    elif section in ('max_cap','max_slew') and electrical.get(section,{}).get('status')=='violations':
                        if row:=VIOLATING_DRIVER.match(line):
                            names.add(row[1])
            if names:
                upsizes=[]
                with final_def.open(encoding='utf-8') as stream:
                    for line in stream:
                        if line.strip()=='END COMPONENTS':
                            break
                        row=re.match(r'\s*- (\S+) (\S+) \+',line)
                        instance=row[1].replace('\\[','[').replace('\\]',']') if row else None
                        if row and instance in names and (cell:=DRIVER.fullmatch(row[2])):
                            upsizes.append({'instance':instance,'from':row[2],'to':f'{cell[1]}_X{int(cell[2])*2}'})
                config_path=work/'input/config.json'
                excluded=set(read(config_path).get('ADDITIONAL_DONT_USE_CELLS',[])) if config_path.is_file() else set()
                upsizes=[row for row in upsizes if row['to'] not in excluded]
                if upsizes and len(upsizes)<=16:
                    eligible=library_replacements(work,upsizes)
                    if eligible:
                        changes['ELECTRICAL_UPSIZE']=sorted(eligible,key=lambda row:row['instance'])
    except (OSError, ValueError, KeyError, TypeError, ET.ParseError):
        pass
    return changes

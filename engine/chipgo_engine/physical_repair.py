"""Select and render bounded ORFS repairs from measured violations."""
import re
import xml.etree.ElementTree as ET
from collections import defaultdict

from common import PLATFORM, TECHNOLOGY, read, sha


PORT = re.compile(r'[A-Za-z_][A-Za-z0-9_]*(?:\[\d+\])?')
INSTANCE = re.compile(r'[A-Za-z0-9_.$/\[\]-]+')
DRIVER_FAMILIES = ('NOR2', 'NAND2', 'INV', 'BUF', 'OAI21', 'AOI22', 'AOI222', 'NAND3')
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
               row['from'] in CELLS and row['to'] in CELLS and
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


def library_replacements(work, candidates):
    """Check candidate masters against the stage's frozen platform when available."""
    platform = work/'stage-toolchain/platforms'/PLATFORM
    if not platform.exists():
        # Old runs can lack exported platform inputs. The execution hook rechecks live masters.
        return candidates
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
                signature[cell[1]][name] = (direction[1], function[1] if function else None)
    return [row for row in candidates if row['to'] in masters and signature.get(row['from']) and
            signature[row['from']] == signature.get(row['to']) and
            any(direction=='output' and function for direction,function in signature[row['from']].values())]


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

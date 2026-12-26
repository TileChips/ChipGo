"""Read observed repair settings and tie electrical violations to routed nets."""
import re

from common import PLATFORM, read, sha
from orfs_review import timing_corners


POST_GRT_MARGINS = ('GRT_DESIGN_REPAIR_MAX_SLEW_PCT', 'GRT_DESIGN_REPAIR_MAX_CAP_PCT')
POST_GRT_TIMING = ('GRT_RESIZER_HOLD_SLACK_MARGIN',)


def repair_observation(work):
    flow = work/'input/runs/flow'
    resolved = read(flow/'resolved.json') if (flow/'resolved.json').is_file() else {}
    placement = next(flow.glob('*-openroad-repairdesignpostgpl/openroad-repairdesignpostgpl.log'), None)
    # Some flows collapse equal Liberty sets. The resizer log is the authority
    # for which representative corner names were actually loaded.
    loaded = []
    if placement:
        with placement.open(encoding='utf-8', errors='replace') as stream:
            loaded = re.findall(r'Reading timing models for corner (\w+)', stream.read(65536))
    heuristic = next(flow.glob('*-odb-heuristicdiodeinsertion/*-odb-fuzzydiodeplacement/odb-fuzzydiodeplacement.log'), None)
    count = None
    if heuristic:
        match = re.search(r'Inserted (\d+) diodes', heuristic.read_text(errors='replace'))
        if match: count = int(match[1])
    observations = dict(requested_resizer_corners=resolved.get('RSZ_CORNERS'), loaded_placement_resizer_corners=loaded,
                placement_resizer_log=placement.relative_to(work.parent).as_posix() if placement else None,
                post_grt_design_repair=dict(enabled=resolved.get('RUN_POST_GRT_DESIGN_REPAIR'),
                    executed=any(flow.glob('*-openroad-repairdesignpostgrt/state_out.json'))),
                post_grt_timing_repair=dict(enabled=resolved.get('RUN_POST_GRT_RESIZER_TIMING'),
                    executed=any(flow.glob('*-openroad-resizertimingpostgrt/state_out.json'))),
                actual_antenna_repair_enabled=resolved.get('RUN_ANTENNA_REPAIR'),
                heuristic_diodes_inserted=count,
                heuristic_diode_log=heuristic.relative_to(work.parent).as_posix() if heuristic else None)
    config_path = work/'input/config.json'
    if config_path.is_file():
        design = read(config_path).get('DESIGN_NAME', '')
        log = work/'implementation/logs'/PLATFORM/design/'base/5_1_grt.log'
        if design and log.is_file():
            with log.open(encoding='utf-8', errors='replace') as lines:
                for line in lines:
                    applied = re.fullmatch(r'CHIPGO_REPAIR_APPLIED (\S+) (\S+) (\S+)', line.strip())
                    if applied:
                        observations.setdefault('applied_driver_changes', []).append(dict(instance=applied[1], previous=applied[2], current=applied[3], evidence=log.relative_to(work.parent).as_posix()))
                    match = re.match(r'^(repair_design|repair_timing)(?:\s|$)', line)
                    if match:
                        kind = 'post_grt_design_repair' if match[1]=='repair_design' else 'post_grt_timing_repair'
                        observations[kind].update(executed=True, command=line.strip(),
                                                  evidence=log.relative_to(work.parent).as_posix())
    return observations


def electrical_diagnosis(work, metrics, netlist):
    corners = timing_corners(metrics)
    flow = work/'input/runs/flow'
    sta = next(flow.glob('*-openroad-stapostpnr'), None)
    result = {'scope':'extracted-post-route', 'repair_observation':repair_observation(work), 'checks':[]}
    if not sta: return result
    # Work with at most the worst report of each check. Keep full reports and
    # all corner counts on disk. Avoid materializing huge reports in tool output.
    for key, heading in (('slew_violations','max slew'), ('cap_violations','max capacitance')):
        corner = max(corners, key=lambda c: corners[c].get(key, 0), default=None)
        if not corner or not corners[corner].get(key): continue
        report=sta/corner/'checks.rpt'
        row=dict(metric=key, corner=corner, violations=corners[corner][key])
        result['checks'].append(row)
        if not report.is_file(): continue
        row['evidence']={'path':report.relative_to(work.parent).as_posix(),'sha256':sha(report)}
        pins=[]
        number=r'[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?'
        pattern=re.compile(r'^\s*(\S+)\s+('+number+r')\s+('+number+r')\s+('+number+r')\s+\(VIOLATED\)')
        section=False
        with report.open(encoding='utf-8',errors='replace') as stream:
            for line in stream:
                label=line.strip().lower()
                if label in ('max slew','max capacitance','max fanout'):
                    if section: break
                    section=label==heading
                if not section: continue
                match=pattern.match(line)
                if match:
                    pins.append((match[1],float(match[2]),float(match[3]),float(match[4])))
                    if len(pins)==10000: break
        if not pins: continue
        worst=min(pins,key=lambda item:item[3])
        row['worst']={'pin':worst[0],'limit':worst[1],'actual':worst[2],'slack':worst[3]}
        row['reported_pins_analyzed']=len(pins)
        row['nets'],row['mapped_pins']=violation_nets(netlist,pins)
        row['source_traces']=trace_sources(netlist,[n['net'] for n in row['nets']])
    return result


def violation_nets(netlist, pins):
    wanted={pin.rsplit('/',1)[0] for pin,*_ in pins if '/' in pin}
    if not wanted: return [],0
    cells=re.compile(r'^\s*([A-Z][A-Z0-9]*_X[1-9][0-9]*)\s+(\\?[^\s(]+)\s*\((.*?)\);',re.M|re.S)
    ports=re.compile(r'\.(\w+)\(\s*([^()]+?)\s*\)')
    pin_nets={}
    for match in cells.finditer(netlist):
        name=match[2].lstrip('\\')
        if name in wanted:
            pin_nets.update((f'{name}/{pin}',net) for pin,net in ports.findall(match[3]))
    groups={}
    for pin,*_ in pins:
        net=pin_nets.get(pin.lstrip('\\'))
        if net:
            groups.setdefault(net,dict(net=net,violating_pins=0,endpoints=0,diode_loads=0))['violating_pins']+=1
    for match in cells.finditer(netlist):
        for pin,net in ports.findall(match[3]):
            if net not in groups: continue
            group=groups[net]
            group['endpoints']+=1
            if pin=='A' and match[1]=='ANTENNA_X1':
                group['diode_loads']+=1
    return sorted(groups.values(),key=lambda n:(-n['violating_pins'],n['net']))[:10],sum(g['violating_pins'] for g in groups.values())


def trace_sources(netlist, nets):
    """Trace only proven Nangate45 buffer/inverter edges, never arbitrary logic.

    A terminal net is a search hint, not an RTL provenance claim. Ambiguous
    drivers, cycles and unsupported cells stop traversal instead of guessing.
    """
    cells=re.compile(r'^\s*([A-Z][A-Z0-9]*_X[1-9][0-9]*)\s+(\\?[^\s(]+)\s*\((.*?)\);',re.M|re.S)
    ports=re.compile(r'\.(\w+)\s*\(\s*([^()]+?)\s*\)')
    drivers={}
    for cell in cells.finditer(netlist):
        pins=dict(ports.findall(cell[3]))
        simple=bool(re.fullmatch(r'(?:CLKBUF|BUF|INV)_X[1-9][0-9]*',cell[1]))
        for pin in (('S', 'CO') if cell[1] in ('FA_X1', 'HA_X1') else ('Z','ZN','Q','QN','GCK')):
            if pin in pins:
                drivers.setdefault(pins[pin],[]).append((cell[2],pins.get('A') if simple else None))
    # Scalar assign aliases emitted by Yosys; expressions remain untraceable.
    for dest,src in re.findall(r'\bassign\s+(\S+)\s*=\s*([\\\w$]+)\s*;',netlist):
        drivers.setdefault(dest,[]).append(('assign',src))
    result=[]
    for net in nets:
        current=net; seen=set(); chain=[]; status='terminal_net'
        while current in drivers:
            if current in seen: status='cycle'; break
            if len(chain)>=64: status='depth_limit'; break
            seen.add(current)
            entries=drivers[current]
            if len(entries)!=1: status='ambiguous_driver'; break
            cell,source=entries[0]
            if source is None: status='logic_boundary'; break
            chain.append(dict(cell=cell,output=current,input=source)); current=source
        result.append(dict(net=net,root_net=current,status=status,buffer_chain=chain))
    return result

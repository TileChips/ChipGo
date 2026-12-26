"""Use elaborated operators and measured backend evidence to triage accelerator designs."""
from collections import Counter, defaultdict
from functools import lru_cache
import re

from common import read, save, sha

OPERATORS = {
    'compute': re.compile(r'^\$(?:mul|macc|alu|add|sub|div|mod|pow)(?:_|$)'),
    'storage': re.compile(r'^\$(?:mem|[as]?dff|dffe|sdffe|dlatch|sr)(?:[a-z0-9_]*$)'),
    'data_movement': re.compile(r'^\$(?:mux|pmux|bmux|demux|shift|shl|shr|sshl|sshr)(?:x|_|$)'),
}
CONTROL_PINS = {'S','EN','ARST','SRST','SET','CLR'}


def topology(file, top):
    modules, controls, instances = defaultdict(Counter), defaultdict(Counter), {}
    module = cell = None
    with file.open(encoding='utf-8', errors='replace') as stream:
        for line in stream:
            fields = line.split()
            if line.startswith('module ') and len(fields)>1:
                module, cell = fields[1].lstrip('\\'), None
                modules[module]
            elif module and line.startswith('  cell ') and len(fields)>2:
                cell = fields[1].lstrip('\\')
                modules[module][cell]+=1
                if module==top:
                    instances[fields[2].lstrip('\\')]=cell
            elif module and cell and cell.startswith('$') and line.startswith('    connect ') and len(fields)==3:
                pin, signal = fields[1].lstrip('\\'), fields[2]
                if pin in CONTROL_PINS and signal.startswith('\\'):
                    controls[module][signal.lstrip('\\')]+=1
            elif line.rstrip()=='  end':
                cell = None
    visiting=set()
    @lru_cache(maxsize=None)
    def expand(name):
        if name in visiting:
            raise ValueError('Cyclic RTLIL hierarchy')
        visiting.add(name)
        totals=Counter()
        for kind, count in modules.get(name,{}).items():
            totals[kind]+=count
            if kind in modules:
                for key,value in expand(kind).items():
                    totals[key]+=count*value
        visiting.remove(name)
        return totals
    def by_role(counts):
        return {role:sum(count for kind,count in counts.items() if pattern.match(kind))
                for role,pattern in OPERATORS.items()}
    def has_compute(name):
        return any(OPERATORS['compute'].match(kind) for kind in expand(name))
    counts=expand(top)
    reachable={top}|(counts.keys() & modules.keys())
    repeated=[dict(module=name,instances=counts[name]) for name in reachable if counts[name]>1 and has_compute(name)]
    broadcasts=[dict(module=name,signal=signal,sinks=sinks) for name in reachable
                for signal,sinks in controls[name].items() if sinks>=32]
    regions={}
    for instance,kind in instances.items():
        if kind not in modules:
            continue
        ranked=sorted(by_role(expand(kind)).items(),key=lambda pair:-pair[1])
        if ranked[0][1]>0 and ranked[0][1]>2*ranked[1][1]:
            regions[instance]=ranked[0][0]
    return dict(operators=by_role(counts),regions=dict(list(sorted(regions.items()))[:64]),
                memories=sum(count for kind,count in counts.items() if kind.startswith('$mem')),
                repeated_compute_modules=sorted(repeated,key=lambda row:(-row['instances'],row['module']))[:8],
                broadcast_candidates=sorted(broadcasts,key=lambda row:(-row['sinks'],row['module'],row['signal']))[:8])


def summarize(work, top, *, failure=None, verdict=None, rtlil=None):
    from rtl_feedback import structural_roots
    job=work.parent
    flow=work/'input/runs/flow'
    path=work/'accelerator-diagnosis.json'
    structure_path=work/'accelerator-structure.json'
    previous=read(path) if path.is_file() else {}
    # Structural features may be reused within the immutable attempt. A measured
    # bottleneck belongs to the current observation, not to a historical failure.
    result=dict(schema=1,top=top,bottleneck='unresolved',evidence=[])
    if previous.get('top')==top and 'structure' in previous:
        result['structure']=previous['structure']
    def ref(file):
        return dict(run=job.name,path=file.relative_to(job).as_posix(),sha256=sha(file))
    boundary=work/'design-boundary.json'
    if boundary.is_file():
        data=read(boundary)
        result['boundary']={key:data[key] for key in ('kind','signal_pins','pins_by_role','area') if key in data}
        result['boundary']['evidence']=ref(boundary)
    if 'structure' not in result:
        if structure_path.is_file():
            result['structure']=read(structure_path)
        else:
            sources=[rtlil] if rtlil else list(flow.glob('*-yosys-synthesis/*.pre-techmap.il'))
            if len(sources)==1:
                result['structure']=topology(sources[0],top)
                result['structure']['evidence']=ref(sources[0])
                result['structure']['basis']='elaborated operators and connectivity; counts are not critical-path evidence'
                save(structure_path,result['structure'])
    capacity=list(flow.glob('*/pin-capacity.json'))
    pin_fail=next((file for file in capacity if read(file).get('status')=='infeasible'),None)
    if pin_fail:
        result.update(bottleneck='boundary-pins',finding=read(pin_fail),evidence=[ref(pin_fail)])
    elif (failure or {}).get('failure_category') in ('io_pin_capacity','pin_geometry_invalid'):
        evidence=work/'floorplan-execution.json' if (work/'floorplan-execution.json').is_file() else work/'flow.log'
        result.update(bottleneck='boundary-pins',finding={'category':failure['failure_category'],**failure.get('pin_capacity',{})},
                      evidence=[ref(evidence)] if evidence.is_file() else [])
    elif verdict and verdict.get('passed') is False or (failure or {}).get('timing_recovery'):
        evidence = verdict or (failure or {}).get('timing_recovery') or {}
        roots=structural_roots(evidence)
        candidates={row['signal'] for row in result.get('structure',{}).get('broadcast_candidates',[])}
        matched=sorted(roots.keys() & candidates)
        if matched:
            result.update(bottleneck='control',finding={'matched_violating_roots':matched[:8]},
                          evidence=[ref(work/'verdict.json')] if (work/'verdict.json').is_file() else [])
        else:
            regions=result.get('structure',{}).get('regions',{})
            def region(endpoint):
                return regions.get(re.split(r'[/\.\s]',endpoint,1)[0]) if endpoint else None
            violating=[row for row in (evidence.get('timing_diagnosis') or {}).get('paths',[]) if row.get('violated')]
            worst=min(violating,key=lambda row:row['slack_ns'],default=None)
            if worst:
                role=region(worst.get('startpoint'))
                source=work/worst['evidence']['path']
                if role and role==region(worst.get('endpoint')) and source.resolve().is_relative_to(work.resolve()) and source.is_file():
                    result.update(bottleneck=role.replace('_','-'),finding=dict(scope='worst reported violating path endpoints',
                                  corner=worst['corner'],slack_ns=worst['slack_ns']),evidence=[ref(source)])
    if boundary.is_file() or 'structure' in result or result['evidence']:
        save(path,result)
        return result
    return None

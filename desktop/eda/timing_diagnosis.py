"""Extract path types from actual STA reports, not aggregate metric names."""
import re
from common import sha


def timing_diagnosis(work):
    steps=list((work/'input/runs/flow').glob('*-openroad-stapostpnr'))
    result={'status':'unavailable','paths':[], 'scope':'reported-worst-paths'}
    if len(steps)!=1: return result
    for report in sorted(steps[0].glob('*/*.rpt')):
        if report.name not in ('min.rpt','max.rpt'): continue
        # First path is the worst; a bounded read avoids multi-MB tool responses.
        with report.open(encoding='utf-8',errors='replace') as stream:
            text=stream.read(65536)
        match=re.search(r'Startpoint:\s*(.*?)\nEndpoint:\s*(.*?)\n(.*?)([+-]?\d+\.\d+)\s+slack\s+\((VIOLATED|MET)\)',text,re.S)
        if not match: continue
        endpoint=match[2].strip()
        kind=next((k for k in ('removal','recovery','hold','setup') if k+' check' in endpoint),
                  'min' if report.name=='min.rpt' else 'max')
        result['paths'].append(dict(corner=report.parent.name,check_type=kind,
            startpoint=match[1].strip(),endpoint=endpoint,slack_ns=float(match[4]),
            violated=match[5]=='VIOLATED',evidence=dict(path=report.relative_to(work).as_posix(),sha256=sha(report))))
    if result['paths']: result['status']='available'
    result['reset_release_review_required']=any(p['violated'] and p['check_type'] in ('removal','recovery') for p in result['paths'])
    return result

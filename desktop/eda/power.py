"""Tool-derived, vectorless power estimate with per-corner provenance (Watts)."""
import math
import re
from common import read, sha

def collect(work, folder):
    corners=[]
    for report in sorted(folder.glob('*/power.rpt')):
        text=report.read_text(errors='replace')
        if 'Power (Watts)' not in text:
            raise ValueError('Unknown power report units')
        match=re.search(r'^Total\s+(\S+)\s+(\S+)\s+(\S+)\s+(\S+)',text,re.M)
        if not match:
            raise ValueError('Missing Total in '+report.name)
        values=list(map(float,match.groups()))
        if any(not math.isfinite(v) or v<0 for v in values):
            raise ValueError('Invalid power value')
        if not math.isclose(sum(values[:3]),values[3],rel_tol=1e-5,abs_tol=1e-15):
            raise ValueError('Inconsistent power total')
        groups={}
        for row in re.finditer(r'^(Sequential|Combinational|Clock|Macro|Pad)\s+(\S+)\s+(\S+)\s+(\S+)\s+(\S+)\s+([\d.]+)%',text,re.M):
            numbers=list(map(float,row.groups()[1:5]))
            if any(not math.isfinite(v) or v<0 for v in numbers) or not math.isclose(sum(numbers[:3]),numbers[3],rel_tol=1e-5,abs_tol=1e-15):
                raise ValueError('Invalid power group: '+row[1])
            groups[row[1].lower()]=dict(zip(('internal_w','switching_w','leakage_w','total_w'),numbers))
        corners.append(dict(corner=report.parent.name,internal_w=values[0],switching_w=values[1],
                            leakage_w=values[2],total_w=values[3],groups=groups,
                            path=str(report.relative_to(work)),
                            evidence_ref=(work.name+'/'+report.relative_to(work).as_posix()),sha256=sha(report)))
    if not corners:
        raise ValueError('No post-route power reports')
    expected=read(folder/'config.json').get('STA_CORNERS',[])
    if not expected or set(expected)!={c['corner'] for c in corners}:
        raise ValueError('Power report corner coverage differs from STA configuration')
    worst=max(corners,key=lambda c:c['total_w'])
    return dict(status='estimated',measurement_type='vectorless',method='OpenSTA report_power',unit='W',
                activity_assumption='OpenSTA default activity; no VCD/SAIF workload applied',
                activity='Default vectorless activity propagation without workload VCD or SAIF',
                coverage='Post-route standard cells and extracted parasitics. External system power excluded.',
                coverage_scope='post-route standard-cell timing models and extracted parasitics',
                corner=worst['corner'],total_w=worst['total_w'],corners=corners,
                evidence_refs=[dict(path=c['evidence_ref'],sha256=c['sha256']) for c in corners],
                read_instruction='Use eda_read with evidence_refs[].path (run-job relative); corners[].path is attempt-relative.',
                expected_corners=expected,config_sha256=sha(folder/'config.json'),
                period_ns=read(work/'input/config.json').get('CLOCK_PERIOD'))

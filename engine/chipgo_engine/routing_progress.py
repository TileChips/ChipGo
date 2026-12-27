"""Evidence-based routing progress; buffered output alone is never stagnation."""
import hashlib
import os
import re
import time
from common import ORFS_PLATFORMS, PLATFORM, save


class RouteLog:
    """Commit complete lines once. A partial final line is provisional."""
    def __init__(self):
        self.identity = None
        self.offset = 0
        self.anchor = b''
        self.state = ('cts', None, 0)

    @staticmethod
    def advance(state, line):
        step, iteration, iteration_count = state
        if 'flow.sh 5_1_grt ' in line:
            step = 'global_route'
        elif line.startswith('pin_access') and step == 'global_route':
            step = 'pin_access'
        elif line.startswith('global_route -congestion_report_file') and step!='incremental_timing':
            step = 'global_route'
        elif 'GRT-0273' in line and step in ('global_route', 'congestion', 'ndr_fallback'):
            step = 'ndr_fallback'
        elif (match := re.search(r'GRT-0102\] Start extra iteration (\d+)/(\d+)', line)) and step!='incremental_timing':
            ordinal = int(match[1])
            round_number = iteration['round'] if iteration else 1
            if iteration and ordinal <= iteration['iteration']:
                round_number += 1
            iteration_count += 1
            iteration = dict(round=round_number, iteration=ordinal, limit=int(match[2]))
            step = 'congestion'
        elif 'Repair setup and hold violations' in line:
            step = 'incremental_timing'
        elif 'flow.sh 5_2_route ' in line:
            step = 'detailed_route'
        elif 'flow.sh 5_3_fillcell ' in line:
            step = 'fill'
        return step, iteration, iteration_count

    def read(self, work, log):
        with log.open('rb') as stream:
            stat = os.fstat(stream.fileno())
            identity = (stat.st_dev, stat.st_ino)
            stream.seek(self.offset - len(self.anchor))
            if (self.identity != identity or stat.st_size < self.offset
                    or stream.read(len(self.anchor)) != self.anchor):
                self.__init__()
                self.identity = identity
                stream.seek(0)
            state = self.state
            while line := stream.readline():
                state = self.advance(state, line.decode('utf-8', errors='replace'))
                if line.endswith(b'\n'):
                    self.offset += len(line)
                    self.state = state
            size = stream.tell()
            stream.seek(max(0, self.offset - 64))
            self.anchor = stream.read(min(64, self.offset))
        step, iteration, count = state
        return dict(current_step=step, iteration=iteration, iteration_count=count,
                    source=log.relative_to(work).as_posix(), log_bytes=size, checked_at=time.time())


def route_progress(work, log):
    return RouteLog().read(work, log)


def congestion_reports(work, config, *, since=None):
    platform = config.get('PDK') or PLATFORM
    if platform not in ORFS_PLATFORMS:
        return []
    reports = work/'implementation/reports'/platform/config['DESIGN_NAME']/'base'
    rows = []
    for file in sorted(reports.glob('congestion*.rpt')):
        if not re.fullmatch(r'congestion(?:-\d+)?\.rpt',file.name):
            continue
        if since is not None and file.stat().st_mtime_ns < since:
            continue
        count = total = peak = 0
        digest = hashlib.sha256()
        with file.open('rb') as stream:
            for line in stream:
                digest.update(line)
                if match := re.search(rb'capacity:\d+ usage:\d+ congestion:(\d+)',line):
                    value = int(match[1])
                    count += 1
                    total += value
                    peak = max(peak, value)
        if count:
            suffix = re.fullmatch(r'congestion-(\d+)\.rpt',file.name)
            rows.append(dict(path=file.relative_to(work).as_posix(), sha256=digest.hexdigest(),
                             iteration=int(suffix[1]) if suffix else None, markers=count,
                             overflow_sum=total, peak=peak, coverage='reported-markers-only'))
    return rows


def compare_congestion(before, after):
    """Compare only the same report coverage and iteration on an identical CTS baseline."""
    if not before.get('checkpoint_sha256') or any(before.get(key) != after.get(key) for key in
            ('checkpoint_sha256','image','probe_deadline_seconds','probe_iterations')):
        return None
    a,b=before.get('final_congestion'),after.get('final_congestion')
    if a and b:
        return dict(coverage='whole-design',before=a['overflow_sum'],after=b['overflow_sum'],
                    before_peak=a['peak'],after_peak=b['peak'])
    def samples(receipt):
        return {(row.get('round'),row['iteration'],row['coverage'],row['markers']):row
                for row in receipt['reports'] if row.get('round') is not None and row['iteration'] is not None}
    a,b=samples(before),samples(after)
    shared=a.keys() & b.keys()
    if not shared:
        return None
    key=max(shared)
    return dict(round=key[0],iteration=key[1],coverage=key[2],markers=key[3],
                before=a[key]['overflow_sum'],after=b[key]['overflow_sum'],
                before_peak=a[key]['peak'],after_peak=b[key]['peak'])


def final_congestion(text):
    if 'GRT-0096] Final congestion report:' not in text:
        return None
    block=text.rsplit('GRT-0096] Final congestion report:',1)[1]
    match=re.search(r'^Total\s+\d+\s+\d+\s+[\d.]+%\s+(\d+)\s*/\s*(\d+)\s*/\s*(\d+)',block,re.M)
    return dict(overflow_sum=int(match[3]),peak=max(int(match[1]),int(match[2]))) if match else None


class OrfsRouteMonitor:
    def __init__(self, work, log, publish=None, *, probe=False):
        self.work, self.log = work, log
        self.publish = publish or work/'routing-progress.json'
        self.last_check = 0
        self.probe = probe
        self.reader = RouteLog()
        self.step = None
        self.step_started_at_ms = None

    def __call__(self):
        now = time.monotonic()
        if now-self.last_check < (1 if self.probe else 5) or not self.log.is_file():
            return
        self.last_check = now
        try:
            progress = self.reader.read(self.work, self.log)
            if progress['current_step'] != self.step:
                self.step = progress['current_step']
                self.step_started_at_ms = round(progress['checked_at'] * 1000)
            progress['step_started_at_ms'] = self.step_started_at_ms
            save(self.publish,progress)
            if self.probe and progress['iteration_count']>5:
                return dict(failure_category='route_probe_iteration_cap',
                            reason='FastRoute started another congestion iteration after the probe allowance')
        except OSError:
            # A temporarily unavailable status file must not kill routing.
            return

def seconds(value):
    return sum(int(n)*scale for n,scale in zip(value.split(':'),(3600,60,1)))

def iterations(text):
    rows=[];elapsed=0
    for m in re.finditer(r'Start (\d+)\w+ optimization iteration\.(.*?)(?=Start \d+\w+ optimization iteration\.|\Z)',text,re.S):
        body=m[2];count=re.search(r'Number of violations = (\d+)',body)
        duration=re.search(r'DRT-0267\] cpu time = [\d:]+, elapsed time = ([\d:]+)',body)
        table=re.search(r'Viol/Layer([^\n]*)\n(.*?)(?=\[INFO)',body,re.S)
        if not count or not duration or not table:continue
        layers=table[1].split();categories=[]
        for line in table[2].splitlines():
            cells=line.split();split=next((i for i,v in enumerate(cells) if v.isdigit()),len(cells))
            if len(cells)-split!=len(layers):continue
            categories.extend((' '.join(cells[:split])+':'+layer,int(v)) for layer,v in zip(layers,cells[split:]))
        dominant=max(categories,key=lambda x:x[1])[0] if categories else None
        elapsed+=seconds(duration[1])
        rows.append(dict(iteration=int(m[1]),violations=int(count[1]),elapsed_seconds=elapsed,dominant=dominant))
    return rows

def stagnation(rows, minimum_rounds=10, window_seconds=600, minimum_improvement=.01):
    if len(rows)<minimum_rounds+1 or rows[-1]['violations']==0:return None
    end=rows[-1]
    candidates=[i for i,r in enumerate(rows[:-minimum_rounds]) if end['elapsed_seconds']-r['elapsed_seconds']>=window_seconds]
    if not candidates:return None
    start=max(candidates);window=rows[start:]
    if not window[0]['violations'] or not end['dominant'] or any(r['dominant']!=end['dominant'] for r in window):return None
    improvement=(window[0]['violations']-min(r['violations'] for r in window))/window[0]['violations']
    if improvement>=minimum_improvement:return None
    return dict(failure_category='routing_stagnation',recoverable=True,first=window[0],last=end,
                improvement=improvement,next_actions=['review:failure','restart with evidence-backed physical changes'],
                reason='Routing violations have plateaued; this is not proof of design infeasibility')

"""Renewable wait state. Only new tool observations renew the lease."""
from collections import deque
import json
import math
import os
import re
import time
import uuid

from common import read, save


POLICY = 'progress-adaptive-pre-pnr'


def tail(file, size=65536):
    try:
        with file.open('rb') as stream:
            stream.seek(max(0, os.fstat(stream.fileno()).st_size-size))
            return stream.read().decode(errors='replace')
    except FileNotFoundError:
        return ''


class Lease:
    def __init__(self, work, directory, stage, cells=0, historical=0, *, clock=time.monotonic):
        self.work, self.directory, self.stage = work, directory, stage
        self.clock = clock
        self.started = self.last = clock()
        self.floor = max(120, 60*math.ceil(cells/10000), 2*historical)
        self.cells, self.historical = cells, historical
        self.gaps = deque(maxlen=12)
        self.highwater = {}
        self.reason = 'stage_started'
        self.id = uuid.uuid4().hex
        self.request = os.environ.get('EDA_BRIDGE_REQUEST_ID')
        self.sampled = -math.inf
        self.publish()
        self.record('stage_started', cells=self.cells, historical_seconds=self.historical)

    @property
    def window(self):
        gaps = sorted(self.gaps)
        return max(self.floor, 4*gaps[math.ceil(.9*len(gaps))-1] if gaps else 0)

    def publish(self, **fields):
        now = self.clock()
        save(self.work/'verification-progress.json', dict(stage=self.stage, lease_id=self.id,
             request_id=self.request, tag=self.work.parent.name, attempt=int(self.work.name.split('-')[-1]),
             elapsed_seconds=round(now-self.started,2), last_progress_seconds=round(self.last-self.started,2),
             observation_window_seconds=round(self.window,2), renewal_reason=self.reason,
             expires_at_ms=int((time.time()+self.last+self.window-now)*1000), **fields))

    def record(self, reason, **fields):
        self.directory.mkdir(parents=True,exist_ok=True)
        with (self.directory/'renewals.jsonl').open('a') as stream:
            stream.write(json.dumps(dict(stage=self.stage, lease_id=self.id, elapsed_seconds=round(self.clock()-self.started,2),
                                         reason=reason, observation_window_seconds=round(self.window,2), **fields))+'\n')

    def observe(self, counters, **fields):
        now = self.clock()
        changed = []
        for key,value in counters.items():
            if type(value) is int and value >= 0 and value > self.highwater.get(key,-1):
                self.highwater[key] = value
                changed.append(key)
        if changed:
            if now > self.last:
                self.gaps.append(now-self.last)
            self.last = now
            self.reason = changed[-1]
            self.record(self.reason, counters={k:counters[k] for k in changed})
        self.publish(**fields)
        if now-self.last >= self.window:
            self.record('stalled', last_progress_seconds=round(self.last-self.started,2))
            self.publish(status='stalled', **fields)
            return dict(failure_category='verification_stalled', reason='No new verification progress in the observation window')


def formal_sample(out, totals):
    counters = {k:v for k,v in totals.items() if k in ('partitions_generated','partitions_proved')}
    stage = 'setup'
    execution=tail(out/'execution.log')
    for event in ('read_gold','read_gate','combine','partition'):
        if re.search(rf'^EQY .*\] {event}: starting',execution,re.M):
            counters['eqy_'+event]=1
            stage=event
        if re.search(rf'^EQY .*\] {event}: finished \(returncode=0\)',execution,re.M):
            counters['eqy_'+event]=2
    for file in (out/'setup-logs').glob('*.log'):
        for number in re.findall(r'^([0-9]+)\. Executing ',tail(file),re.M):
            key='yosys_'+file.stem
            counters[key]=max(counters.get(key,0),int(number))
    events=tail(out/'formal-events.jsonl')
    for line in events.splitlines():
        try: row=json.loads(line)
        except ValueError: continue
        if row.get('event') in ('strategy_start','strategy_end'):
            stage='solve'
            counters[f"{row['event']}/{row['partition']}/{row['strategy']}"]=1
    for file in (out/'proof/strategies').glob('*/design*.log'):
        passes=re.findall(r'^([0-9]+)\. Executing ',tail(file),re.M)
        if passes:
            counters[f'yosys_{file.stem}/{file.parent.name}']=max(map(int,passes))
    for file in (out/'proof/strategies').glob('*/active-pdr.log'):
        text=tail(file)
        name=file.parent.name
        for phase in ('base','prep','aig','engine_0'):
            if re.search(rf'^SBY .*\] {phase}: starting process',text,re.M):
                counters[f'{phase}/{name}']=1
        for frame, proved in re.findall(r'^\s*(\d+)\s*:.*\bPRV\s*=\s*(\d+)\s*$',text,re.M):
            for key,value in ((f'frame/{name}',int(frame)),(f'proved_outputs/{name}',int(proved))):
                counters[key]=max(counters.get(key,0),value)
    return counters,stage


def inherited_deadline(work, started):
    p=work/'verification-progress.json'
    try:
        row=read(p)
        if (p.stat().st_mtime >= started and row.get('request_id')==os.environ.get('EDA_BRIDGE_REQUEST_ID')
                and row.get('lease_id') and not row.get('status') and row.get('stage') in ('formal_equivalence','gate_smoke','gate_regression')
                and row.get('tag')==work.parent.name
                and row.get('attempt')==int(work.name.split('-')[-1])):
            return time.monotonic()+row['expires_at_ms']/1000-time.time()
    except (OSError, ValueError, KeyError):
        pass

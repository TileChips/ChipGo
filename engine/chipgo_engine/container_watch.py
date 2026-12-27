"""Retain cgroup OOM counters before a short-lived container disappears.

Docker can miss a child OOM when PID 1 immediately returns a normal exit code.
The counter is stronger evidence than guessing from SIGKILL or exit 137.
"""
import json
from pathlib import Path
import signal
import subprocess
import sys

MARKER='EDA_CGROUP_EVIDENCE='

def counters():
    p=Path('/sys/fs/cgroup/memory.events')
    if p.exists():
        return dict((k,int(v)) for k,v in (line.split() for line in p.read_text().splitlines()))
    return {}


def memory_peaks():
    result={}
    for key in ('memory.peak','memory.swap.peak'):
        try:result[key]=int((Path('/sys/fs/cgroup')/key).read_text())
        except (OSError,ValueError):pass
    return result

def wrap_docker(argv, image):
    args=list(map(str,argv))
    if args[:2]!=['docker','run'] or '--entrypoint' not in args or image not in args:return args
    index=args.index(image);entry=args.index('--entrypoint')+1
    if entry>=index:return args
    command=[args[entry],*args[index+1:]]
    args[entry]='python3'
    args[index+1:]=['/eda-container-watch.py',json.dumps(command)]
    args[index:index]=['-v',f'{Path(__file__).resolve()}:/eda-container-watch.py:ro']
    return args

def merge_resource_records(state, evidence):
    state=dict(state)
    state['CgroupMemoryEvents']=evidence
    if state.get('OOMKilled') or (evidence or {}).get('oomKillDelta',0)>0:
        state['OOMObserved']=True
    else:
        state['OOMObserved']=False if 'oom_kill' in (evidence or {}).get('after',{}) else None
    return state

def main():
    before=counters()
    child=subprocess.Popen(json.loads(sys.argv[1]))
    def forward(signum,_):
        if child.poll() is None:child.send_signal(signum)
    signal.signal(signal.SIGTERM,forward);signal.signal(signal.SIGINT,forward)
    code=child.wait()
    after=counters()
    # The tool may exit without a final newline. Both readers match this
    # marker at the beginning of a line.
    print('\n'+MARKER+json.dumps({'before':before,'after':after,
        'oomKillDelta':max(0,after.get('oom_kill',0)-before.get('oom_kill',0)),
        'peaksBytes':memory_peaks(),
        'childReturncode':code}),flush=True)
    sys.exit(code if code>=0 else 128-code)

if __name__=='__main__':main()

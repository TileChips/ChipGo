"""CLI: python3 engine/chipgo_engine/run.py doctor|run|report. Use scripts/docker-engine.cjs on the host."""
import argparse
import json
import re
import time
from common import HERE, RUNTIME, read
from engine import Engine, STAGES
from acceptance import publish_acceptance

def execute(tag,input_dir,mode,attempts,timeout,scenario='clean'):
    job=RUNTIME/'runs'/tag
    benchmark=read(input_dir/'config.json')['DESIGN_NAME']
    engine=Engine(job,benchmark,mode,attempts,timeout,scenario,input_dir=input_dir)
    error=None
    try:
        v=engine.functional()
        if not v['passed']: raise RuntimeError('RTL functional check failed')
        for stage in STAGES:
            result=engine.stage(stage)
            if result['returncode']: break
    except Exception as exc:
        error=str(exc)
        engine.event('controller_error',dict(error=error))
    try:
        verdict=engine.audit()
    except Exception as exc:
        verdict=dict(passed=False,rtl2gds_complete=False,error=str(exc))
    summary=dict(tag=tag,benchmark=benchmark,mode=mode,scenario=scenario,passed=verdict['passed'],
        result_status=verdict.get('result_status'), invalid_benchmark=verdict.get('invalid_benchmark', False),
        rtl2gds_complete=verdict.get('rtl2gds_complete',False),functional_pass=verdict.get('functional_pass',False),
        physical_pass=verdict.get('physical_pass',False),timing_pass=verdict.get('timing_pass',False),
        attempts=engine.attempt,seconds=round(time.time()-engine.started,3),error=error,
        verdict=str((engine.work/'verdict.json').relative_to(HERE)),
        decisions=sum(e['action']=='decision' for e in engine.events))
    publish_acceptance(job, engine.work, verdict, summary_patch=summary)
    return summary

def main():
    p=argparse.ArgumentParser()
    p.add_argument('command',choices=['doctor','run','report'])
    p.add_argument('--tag',required=True)
    from pathlib import Path
    p.add_argument('--input-dir', type=Path, help='Admitted project directory with config.json and verification contract')
    p.add_argument('--mode',choices=['fixed'],default='fixed')
    p.add_argument('--attempts',type=int,default=2)
    p.add_argument('--timeout',type=int,default=1800)
    p.add_argument('--scenario',choices=['clean','placement-pressure'],default='clean')
    a=p.parse_args()
    if not re.fullmatch(r'[a-zA-Z0-9_-]{1,60}',a.tag): p.error('tag must be 1-60 letters, digits, underscores or hyphens')
    if not 1<=a.attempts<=3 or not 30<=a.timeout<=7200: p.error('budget out of bounds')
    if a.command=='doctor':
        import subprocess
        import sys
        return subprocess.run([sys.executable, str(HERE / 'doctor.py')], check=False).returncode
    elif a.command=='run':
        if not a.input_dir: p.error('run requires --input-dir')
        result=execute(a.tag,a.input_dir,a.mode,a.attempts,a.timeout,a.scenario)
    else:
        result=read(RUNTIME/'runs'/a.tag/'summary.json')
    print(json.dumps(result,ensure_ascii=False,indent=2))
    return 0 if result.get('passed') else 1

if __name__=='__main__': raise SystemExit(main())

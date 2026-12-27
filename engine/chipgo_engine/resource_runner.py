"""Run a scoped EDA job and retain Docker resource and exit evidence."""
import json
import os
import subprocess
import sys
import threading
import time
from pathlib import Path
sys.path.insert(0, str(Path(__file__).resolve().parent))
from resources import resource_policy, docker_resources
from container_watch import merge_resource_records, MARKER
from common import prepare_docker_command
from task_cost import command_budget, CostExhausted

args = sys.argv[1:]
policy = resource_policy()
name = args[args.index('--name') + 1]
# The caller supplies docker run flags, without --rm so OOM state survives exit.
argv = ['docker', 'run', *docker_resources(policy), *args]
argv = prepare_docker_command(argv)
print('EDA_RESOURCES=' + json.dumps(policy), flush=True)
def run(deadline):
    process=subprocess.Popen(argv,stdout=subprocess.PIPE,stderr=subprocess.STDOUT,text=True,errors='replace')
    exhausted = threading.Event()
    def stop():
        exhausted.set()
        try:subprocess.run(['docker','kill',name],capture_output=True,timeout=5)
        finally:process.kill()
    timer = None if deadline is None else threading.Timer(max(0,deadline-time.monotonic()), stop)
    if timer:
        timer.daemon=True
        timer.start()
    try:
        cgroup=None
        for line in process.stdout:
            if line.startswith(MARKER):
                try:cgroup=json.loads(line[len(MARKER):])
                except ValueError:pass
            else:print(line,end='',flush=True)
        code=process.wait()
    finally:
        if timer:timer.cancel()
    if exhausted.is_set():
        raise CostExhausted('TASK_COST_BUDGET_EXHAUSTED: project command')
    state = subprocess.run(['docker', 'inspect', '--format', '{{json .State}}', name],
                           capture_output=True, text=True, timeout=20)
    inspection = json.loads(state.stdout) if state.returncode == 0 else {'inspectionError': state.stderr}
    print('EDA_CONTAINER_STATE=' + json.dumps(merge_resource_records(inspection,cgroup)), flush=True)
    return code

try:
    timeout=int(os.environ.get('CHIPGO_COMMAND_TIMEOUT','0')) or None
    with command_budget(policy['cpus'],timeout) as (_, deadline):
        try:code=run(deadline)
        finally:subprocess.run(['docker','rm','-f',name],capture_output=True,timeout=20)
except CostExhausted as error:
    print(error,flush=True)
    code=125
sys.exit(code)

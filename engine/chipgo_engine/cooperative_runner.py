"""Cooperative cancellation for standalone verification subprocesses.

The child inherits EDA_CANCEL_FILE, which common.command checks while owning
Docker tools. This lets it stop its containers before the outer caller exits.
"""
import os
from pathlib import Path
import signal
import subprocess
import sys
import time
from task_cost import available_wall, check_wall, CostExhausted

if __name__=='__main__':
    cancel=Path(sys.argv[1]);os.environ['EDA_CANCEL_FILE']=str(cancel)
    def stop(*_):cancel.write_text('cancel')
    signal.signal(signal.SIGTERM,stop);signal.signal(signal.SIGINT,stop)
    check_wall()
    child=subprocess.Popen(sys.argv[2:],start_new_session=True)
    deadline=None
    budget_exhausted=False
    while child.poll() is None:
        remaining=available_wall()
        if not budget_exhausted and remaining is not None and remaining <= 0:
            budget_exhausted=True
            stop()
        if cancel.exists():
            deadline=deadline or time.monotonic()+8
            if time.monotonic()>deadline:
                os.killpg(child.pid,signal.SIGKILL);child.wait(timeout=2);break
        time.sleep(.1)
    if budget_exhausted:
        raise CostExhausted('TASK_COST_BUDGET_EXHAUSTED: wallSeconds')
    raise SystemExit(child.returncode if child.returncode>=0 else 128-child.returncode)

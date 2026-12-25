"""WSL worker for the native desktop. Controls scoped EDA jobs; no model or API-key handling."""
import json
import os
from pathlib import Path
import signal
import subprocess
import threading
import time
from tool_runtime import read, save
from acceptance import read_desktop_status
from file_lock import exclusive_lock
from engine import Engine


def cleanup(job):
    """Only terminate containers mounting this job and descendants of this worker."""
    try:
        ids = subprocess.check_output(['docker','ps','-q'], text=True, timeout=10).split()
        if ids:
            info=json.loads(subprocess.check_output(['docker','inspect',*ids], text=True, timeout=10))
            targets=[c['Id'] for c in info if any(Path(m['Source']).is_relative_to(job) for m in c.get('Mounts',[]))]
            if targets: subprocess.run(['docker','rm','-f',*targets],capture_output=True,timeout=20)
    except (OSError,subprocess.SubprocessError,ValueError,KeyError): pass
    try:
        rows=subprocess.check_output(['ps','-eo','pid=,ppid='],text=True,timeout=5)
        pairs=[tuple(map(int,row.split())) for row in rows.splitlines()]
        children={os.getpid()}
        for _ in range(30):
            new={pid for pid,parent in pairs if parent in children}
            if new<=children: break
            children|=new
        for pid in sorted(children-{os.getpid()},reverse=True):
            try: os.kill(pid,signal.SIGKILL)
            except ProcessLookupError: pass
    except (OSError,subprocess.SubprocessError,ValueError): pass


class DesktopEngine(Engine):
    def __init__(self, *args, **kwargs):
        self.initialize_desktop_worker()
        super().__init__(*args,**kwargs)
        self.start_desktop_worker()

    def initialize_desktop_worker(self):
        self.ui_activity='Checking tools'
        self.ui_state='starting'
        self.guard=threading.RLock()
        self.stopped=threading.Event()
        self.audit_count=0

    def start_desktop_worker(self):
        self.ui_state='running'
        self.write_status()
        self.watcher=threading.Thread(target=self.watch,daemon=True)
        self.watcher.start()

    def write_status(self, **extra):
        with self.guard, exclusive_lock(self.job/'.acceptance-status.lock'):
            previous = read_desktop_status(self.job)
            state = self.ui_state
            if state == 'running' and getattr(self,'phase',None) == 'independent_verify' and previous.get('state') in ('passed','failed'):
                state = previous['state']
            save(self.job/'desktop-status.json',{**previous, 'state':state,'activity':self.ui_activity,
                 'pid':os.getpid(),'benchmark':self.benchmark,'mode':self.mode,'heartbeat':time.time(),**extra})

    def activity(self, text):
        self.ui_activity=text
        self.write_status()

    def watch(self):
        while not self.stopped.wait(.7):
            try:
                if (getattr(self,'flow_profile',None) or {}).get('runtime')=='ssh':
                    self.adapter.check_supervisor()
                control=read(self.job/'desktop-control.json') if (self.job/'desktop-control.json').exists() else {}
                if control.get('action')=='cancel':
                    self.ui_state='cancelling';self.write_status()
                    if getattr(self,'adapter',None):
                        # Let command() terminate the registered process group and
                        # settle the current budget receipt before the worker exits.
                        (self.job/'script-cancel').touch()
                        if self.adapter.active.is_set() or getattr(self,'remote_reconciling',False):
                            continue
                    else:
                        cleanup(self.job)
                    self.ui_state='cancelled';self.write_status(error='Stopped by user without claiming acceptance')
                    os._exit(130)
                if control.get('action')=='pause' and self.ui_state=='running': self.ui_state='pausing'
                if control.get('action')=='resume' and self.ui_state in ('paused','pausing'): self.ui_state='running'
                self.write_status()
            except (OSError,ValueError): pass

    def checkpoint(self):
        while True:
            try: control=read(self.job/'desktop-control.json')
            except (OSError,ValueError): control={}
            if control.get('action')=='cancel':
                time.sleep(1); continue  # watcher owns cancellation and process cleanup
            if control.get('action')!='pause':
                if self.ui_state in ('paused','pausing'): self.ui_state='running';self.write_status()
                return
            self.ui_state='paused';self.write_status();time.sleep(.3)

    def event(self, action, result):
        return super().event(action,result)

    def audit(self):
        self.audit_count+=1
        return super().audit()


def compact(result):
    from diagnostics import compact_verdict
    return compact_verdict(result)


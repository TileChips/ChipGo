"""An ORFS tool container owned by one managed, local implementation attempt."""
import os
import select
import subprocess
import threading
import uuid

from common import LOCAL_IMAGE, command, prepare_docker_command


class OrfsWorker:
    # Docker owns removal. The attached stdin pipe closes even if the controller
    # is killed. The idle timer only runs between stages, never during a tool.
    idle_seconds = 30

    def __init__(self):
        self.lock = threading.RLock()
        self.timer = self.process = None

    def close(self):
        with self.lock:
            if self.timer:
                self.timer.cancel()
                self.timer = None
            process, self.process = self.process, None
            if not process:
                return
            process.stdin.close()
            try:
                process.wait(timeout=4)
            except subprocess.TimeoutExpired:
                try:
                    subprocess.run(['docker', 'rm', '-fv', self.name], capture_output=True, timeout=5)
                except (OSError, subprocess.TimeoutExpired):
                    pass
                process.kill()
                process.wait()
            finally:
                process.stdout.close()

    def _expire(self):
        with self.lock:
            if self.timer is threading.current_thread():
                self.close()

    def _start(self, options):
        self.name = 'chipgo-orfs-' + uuid.uuid4().hex
        self.options = options
        # Docker can warn on stderr before the ready banner. Stage execution
        # and the one-shot fallback capture their own diagnostics.
        self.process = subprocess.Popen([
            *options, '-i', '--init', '--name', self.name, '--label', 'org.chipgo.role=orfs',
            '--read-only', '--tmpfs', '/tmp:rw,nosuid,mode=1777', '-e', 'HOME=/tmp',
            '--entrypoint', 'python3', LOCAL_IMAGE, '-I', '-u', '-c',
            'import sys; print("ready"); sys.stdin.buffer.read()',
        ], stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, start_new_session=True)
        stream = self.process.stdout
        if not select.select([stream], [], [], 15)[0] or stream.readline() != b'ready\n':
            raise OSError('ORFS worker failed to start')

    def _compatible(self, options):
        # MemAvailable fluctuates even on an idle VM. Update both limits
        # together, retaining the original budget calculation for each stage.
        if self.process.poll() is not None:
            return False
        current = self.options.copy()
        limits = []
        for flag in ('--memory', '--memory-swap'):
            index = current.index(flag) + 1
            current[index] = options[options.index(flag) + 1]
            limits.extend((flag, current[index]))
        if current != options:
            return False
        if current != self.options:
            try:
                subprocess.run(['docker', 'update', *limits, self.name], check=True, timeout=5, capture_output=True)
            except (OSError, subprocess.SubprocessError):
                return False
            self.options = current
        return True

    def _prepare(self, argv):
        # Keep the normal image pin, cgroup watcher, limits and bind mounts.
        args = prepare_docker_command(argv)
        pos = args.index('--entrypoint')
        image = args.index(LOCAL_IMAGE)
        options = [*args[:pos], *args[pos + 2:image]]
        if self.process and not self._compatible(options):
            self.close()
        if not self.process:
            try:
                self._start(options)
            except (OSError, subprocess.TimeoutExpired):
                # Older engines may lack init/tmpfs support. Fall back only
                # before the stage has started. Never replay a failed exec.
                self.close()
                return args
        return ['docker', 'exec', self.name, args[pos + 1], *args[image + 1:]]

    def run(self, argv, log, timeout, *, monitor=None, final=False):
        with self.lock:
            if self.timer:
                self.timer.cancel()
                self.timer = None
            try:
                result = command(argv, log, timeout, monitor=monitor, prepare=self._prepare)
                if self.process and result.get('argv', [])[:2] == ['docker', 'exec']:
                    result['container_options'] = self.options
                if self.process and not final and result['returncode'] == 0:
                    self.timer = threading.Timer(self.idle_seconds, self._expire)
                    self.timer.daemon = True
                    self.timer.start()
                return result
            finally:
                if not self.timer:
                    self.close()


def local_worker(engine):
    if not os.environ.get('CHIPGO_DOCKER_IMAGE_IDS') or os.environ.get('CHIPGO_SSH_PARALLEL') == '1':
        return None
    if not hasattr(engine, '_orfs_worker'):
        engine._orfs_worker = OrfsWorker()
    return engine._orfs_worker

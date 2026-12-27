import os
import subprocess
import sys
import tempfile
import threading
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import Mock, patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
import orfs_worker
from common import IMAGE, LOCAL_IMAGE, docker
from engine import Engine


def stage(root, memory=2048):
    policy = {'memoryMiB':memory, 'cpus':1, 'swapMiB':256}
    return [*docker(root, policy=policy), 'bash', IMAGE, '-c', 'true']


def command(argv, log, timeout, *, monitor, prepare):
    return dict(argv=prepare(argv), returncode=0)


class WorkerTests(unittest.TestCase):
    def setUp(self):
        self.worker = orfs_worker.OrfsWorker()
        self.addCleanup(self.worker.close)
        self.process = Mock()
        self.process.stdout.readline.return_value = b'ready\n'
        self.process.poll.return_value = None
        self.popen = subprocess.Popen
        self.launch = self.enterContext(patch('orfs_worker.subprocess.Popen',return_value=self.process))
        self.enterContext(patch('orfs_worker.select.select',return_value=([1],[],[])))
        self.execute = self.enterContext(patch('orfs_worker.command',side_effect=command))

    def run_stage(self, directory='/attempt/one', memory=2048, **kwargs):
        return self.worker.run(stage(directory, memory), 'stage.log', 30, **kwargs)

    def test_reuse_preserves_watcher_and_updates_limits_without_crossing_attempts(self):
        first = self.run_stage()
        launch = self.launch.call_args.args[0]
        self.assertIn(LOCAL_IMAGE, launch)
        self.assertIn('--read-only', launch)
        self.assertIn('--cap-drop=ALL', launch)
        self.assertNotIn('/var/run/docker.sock',' '.join(launch))
        self.assertEqual(first['argv'][:2], ['docker','exec'])
        self.assertIn('/eda-container-watch.py',first['argv'])
        with patch('orfs_worker.subprocess.run') as update:
            self.assertEqual(self.run_stage(memory=1960)['argv'], first['argv'])
            self.assertEqual(update.call_args.args[0],
                             ['docker','update','--memory','1960m','--memory-swap','2216m',first['argv'][2]])
        self.assertEqual(self.launch.call_count,1)
        second = self.run_stage('/attempt/two', final=True)
        self.assertNotEqual(first['argv'][2], second['argv'][2])
        self.assertEqual(self.launch.call_count,2)
        self.assertIsNone(self.worker.process)

    def test_only_small_upward_memory_jitter_keeps_the_previous_tighter_caps(self):
        self.run_stage()
        with patch('orfs_worker.subprocess.run') as update:
            result = self.run_stage(memory=2056)
            update.assert_not_called()
            self.assertIn('2048m', result['container_options'])
            self.run_stage(memory=2065)
            self.run_stage(memory=2064, final=True)
            self.assertEqual(update.call_count, 2)

    def test_dead_cli_does_not_prevent_reaping_the_worker(self):
        self.run_stage()
        self.process.stdin.close.side_effect = BrokenPipeError
        self.worker.close()
        self.process.wait.assert_called_once()
        self.process.stdout.close.assert_called_once()

    def test_timer_never_interrupts_active_execution_and_reaps_idle_container(self):
        self.worker.idle_seconds = .05
        done = threading.Event()
        self.process.stdin.close.side_effect = done.set
        def inspect(*args, **kwargs):
            result = command(*args, **kwargs)
            self.assertIsNone(self.worker.timer)
            return result
        self.execute.side_effect = inspect
        self.run_stage()
        self.run_stage()
        self.assertTrue(done.wait(5))
        self.worker.close()
        self.process.stdin.close.assert_called_once()

    def test_unavailable_init_falls_back_before_stage_only(self):
        self.process.stdout.readline.return_value = b''
        result = self.run_stage()
        self.assertEqual(result['argv'][:2], ['docker','run'])
        self.execute.assert_called_once()
        self.assertIsNone(self.worker.process)

    def test_cli_warning_before_ready_does_not_force_a_fallback(self):
        def launch(argv, **kwargs):
            # Docker attaches to the Linux container's byte stream even on Windows.
            warning = r'import sys; sys.stdout.reconfigure(newline="\n"); print("WARNING: swap limit unavailable", file=sys.stderr); '
            return self.popen([sys.executable, '-u', '-c', warning + argv[-1]], **kwargs)
        self.launch.side_effect = launch
        self.assertEqual(self.run_stage()['argv'][:2], ['docker', 'exec'])
        self.assertEqual(self.run_stage(final=True)['argv'][:2], ['docker', 'exec'])
        self.launch.assert_called_once()

    def test_cancelled_or_failed_execution_is_not_replayed(self):
        for status in (1,124,125):
            with self.subTest(status=status):
                self.execute.reset_mock()
                def failed(*args, **kwargs):
                    return {**command(*args, **kwargs), 'returncode':status}
                self.execute.side_effect = failed
                self.assertEqual(self.run_stage()['returncode'],status)
                self.execute.assert_called_once()
                self.assertIsNone(self.worker.process)

    def test_worker_is_local_and_per_engine(self):
        with patch.dict(os.environ, CHIPGO_EDA_IMAGE='sha256:'+'a'*64, CHIPGO_SSH_PARALLEL='0'):
            first, second = SimpleNamespace(), SimpleNamespace()
            self.assertIs(orfs_worker.local_worker(first),orfs_worker.local_worker(first))
            self.assertIsNot(orfs_worker.local_worker(first),orfs_worker.local_worker(second))
            os.environ['CHIPGO_SSH_PARALLEL']='1'
            self.assertIsNone(orfs_worker.local_worker(first))

    def test_rejects_changed_staged_inputs_before_reading_configuration(self):
        with tempfile.TemporaryDirectory() as temp, patch('orfs_adapter.OrfsAdapter.preflight',return_value={}):
            root = Path(temp)
            source = root/'source'
            source.mkdir()
            (source/'unlisted').write_text('changed')
            with self.assertRaisesRegex(ValueError,'Container input hash mismatch'):
                Engine(root/'run','fixture','fixed',input_dir=source,input_hashes={})


if __name__ == '__main__':
    unittest.main()

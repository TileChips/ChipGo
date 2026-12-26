import sys
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch
sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from runtime_probe import admission, log_tail, snapshot


class RuntimeProbeTests(unittest.TestCase):
    def test_bridge_accepts_long_stages_but_still_rejects_invalid_deadlines(self):
        from harness_bridge import Bridge
        spec = dict(tag='timeout-test', benchmark='design_a', input_dir='input', scenario='clean', attempts=None)
        for timeout in (21600, 86400):
            with patch('harness_bridge.DesktopEngine', side_effect=RuntimeError('admission-reached')) as engine:
                with self.assertRaisesRegex(RuntimeError, 'admission-reached'):
                    Bridge().begin(dict(spec, timeout=timeout))
                self.assertEqual(engine.call_args.args[4], timeout)
        for timeout in (29, 86401, True, 21600.5):
            with patch('harness_bridge.DesktopEngine') as engine:
                with self.assertRaisesRegex(ValueError, 'Invalid timeout'):
                    Bridge().begin(dict(spec, timeout=timeout))
                engine.assert_not_called()

    def test_completed_background_probe_does_not_block_admission(self):
        with patch('runtime_probe.resource_policy', return_value={'memoryMiB': 9000}), \
                patch('runtime_probe.docker', side_effect=['job', RuntimeError('No such object: job'), '']):
            value = snapshot()
        self.assertTrue(value['dockerAvailable'])
        self.assertTrue(value['admission']['ready'])
        self.assertEqual(value['jobs'], [])

    def test_contention_is_waiting_not_permission_to_kill(self):
        p = {'memoryMiB': 3200}
        self.assertEqual(admission(p, 6300)['status'], 'waiting-resources')
        self.assertFalse(admission(p, 6300)['ready'])
        self.assertTrue(admission(p, 3000)['ready'])

    def test_probe_failure_is_not_resource_availability(self):
        with patch('runtime_probe.resource_policy', return_value={'memoryMiB': 9000}), patch('runtime_probe.docker', side_effect=RuntimeError('daemon unavailable')):
            value = snapshot()
        self.assertFalse(value['admission']['ready'])
        self.assertEqual(value['admission']['status'], 'diagnostic-error')
        self.assertIsNone(value['acceptance'])

    def test_completed_container_and_bad_log_path_do_not_claim_docker_is_down(self):
        import json
        with patch('runtime_probe.resource_policy', return_value={'memoryMiB':9000}), patch('runtime_probe.docker',side_effect=[RuntimeError('No such object: finished-job'),'28.0']):
            value=snapshot(container='finished-job')
        self.assertTrue(value['dockerAvailable']);self.assertTrue(value['admission']['ready'])
        self.assertEqual(value['selectedContainerStatus'],'not-found')
        rows=[dict(Id='id',Name='/job',State={'Running':True},HostConfig={},Mounts=[])]
        with patch('runtime_probe.resource_policy', return_value={'memoryMiB':9000}), patch('runtime_probe.docker',return_value=json.dumps(rows)), patch('runtime_probe.log_tail',side_effect=FileNotFoundError('/work')):
            value=snapshot(container='job',log_path='/work/flow.log')
        self.assertTrue(value['dockerAvailable']);self.assertTrue(value['admission']['ready'])
        self.assertEqual(value['log']['status'],'unavailable')

    def test_tail_is_bounded_and_confined_after_symlink_resolution(self):
        with tempfile.TemporaryDirectory() as td:
            root = Path(td)
            mount = root/'work'; mount.mkdir()
            file = mount/'route.log'; file.write_text('x'*20000)
            mounts = [{'Type': 'bind', 'Source': str(mount)}]
            value = log_tail(str(file), mounts)
            self.assertEqual(len(value['tail']), 16000)
            self.assertTrue(value['truncated'])
            outside = root/'other.log'; outside.write_text('private')
            with self.assertRaises(ValueError): log_tail(str(outside), mounts)
            try: (mount/'link.log').symlink_to(outside)
            except OSError: return  # Windows may lack symlink privilege
            with self.assertRaises(ValueError): log_tail(str(mount/'link.log'), mounts)


if __name__ == '__main__':
    unittest.main()

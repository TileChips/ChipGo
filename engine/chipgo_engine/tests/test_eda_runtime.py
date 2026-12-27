import os
import sys
import unittest
from pathlib import Path
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

import doctor
import common
import resources


class RuntimeTests(unittest.TestCase):
    def test_managed_probe_never_accepts_partial_success(self):
        with patch.object(doctor,'probe_tools',return_value=('id',{})), patch.object(
                doctor,'probe_simulators',side_effect=ValueError('Simulator mismatch')):
            with self.assertRaisesRegex(ValueError,'Simulator mismatch'):
                doctor.managed_probes()

    def test_implementation_and_simulation_use_the_same_image(self):
        for ref in (common.IMAGE, common.PINS['image_id']):
            args=common.prepare_docker_command(['docker','run','--entrypoint','bash',ref,'-c','true'])
            self.assertIn(common.LOCAL_IMAGE,args)
            self.assertIn('--platform='+common.PINS['architecture'],args)
            self.assertIn('--pull=never',args)
            self.assertNotIn('docker.sock',' '.join(args))

    def test_capacity_never_crosses_docker_endpoints(self):
        env = {'CHIPGO_EDA_IMAGE':doctor.LOCAL_IMAGE, 'CHIPGO_EDA_PLATFORM':'linux/amd64'}
        with patch.dict(os.environ, env), patch.object(resources,'_capacity_sample',None), \
                patch('subprocess.check_output',side_effect=['4\nfirst','2\nsecond']):
            os.environ['DOCKER_HOST'] = 'unix:///first'
            self.assertEqual(resources.runtime_capacity(),(4,'first'))
            os.environ['DOCKER_HOST'] = 'unix:///second'
            self.assertEqual(resources.runtime_capacity(),(2,'second'))

    def test_capacity_comes_from_linux_and_is_short_lived(self):
        env={'CHIPGO_EDA_IMAGE':doctor.LOCAL_IMAGE,'CHIPGO_EDA_PLATFORM':'linux/amd64'}
        with patch.dict(os.environ,env),patch.object(resources,'_capacity_sample',None), \
                patch('time.monotonic',side_effect=[1,1.1,2,2]), \
                patch('subprocess.check_output',return_value='4\nMemTotal: 2048 kB') as run:
            for _ in range(3):
                self.assertEqual(resources.runtime_capacity(),(4,'MemTotal: 2048 kB'))
            self.assertEqual(run.call_count,2)
            args=run.call_args.args[0]
            self.assertIn('--network=none',args)
            self.assertNotIn('-v',args)

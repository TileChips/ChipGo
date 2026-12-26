import json
import os
from pathlib import Path
import sys
import tempfile
import time
import unittest
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from common import command
from task_cost import CostExhausted, command_budget, configure, phase


class TaskCostTests(unittest.TestCase):
    def test_shared_capacity_reserves_acceptance_and_settles_actual_usage(self):
        with tempfile.TemporaryDirectory() as directory, patch.dict(os.environ):
            configure(dict(directory=directory, startedAt=time.time()*1000,
                           limits={'edaCoreHours': .02}, reserve={'edaCoreHours': .005}))
            with phase('implementation'), command_budget(1, None) as (_, deadline):
                self.assertGreater(deadline, time.monotonic())
                with self.assertRaises(CostExhausted), command_budget(1, 1):
                    pass
                with phase('delivery'), command_budget(1, 1):
                    pass
            rows = [json.loads(file.read_text()) for file in Path(directory).glob('eda-*.json')]
            self.assertEqual({row['phase'] for row in rows}, {'implementation','delivery'})
            self.assertTrue(all(row.get('endedAt') for row in rows))
            self.assertLess(sum(row['edaCoreHours'] for row in rows), .005)

    @unittest.skipUnless(os.name == 'posix', 'EDA command workers run in Linux')
    def test_wall_budget_interrupts_a_running_command_but_delivery_can_start(self):
        with tempfile.TemporaryDirectory() as directory, patch.dict(os.environ):
            configure(dict(directory=directory, startedAt=time.time()*1000,
                           limits={'wallSeconds': 4}, reserve={'wallSeconds': 3.5}))
            log = Path(directory)/'tool.log'
            with phase('implementation'):
                result = command([sys.executable,'-c','import time; time.sleep(10)'],log,timeout=20)
                self.assertEqual(result['failure_category'],'task_cost_budget_exhausted')
            with phase('delivery'):
                result = command([sys.executable,'-c','print("accepted")'],log,timeout=20)
                self.assertEqual(result['returncode'],0)

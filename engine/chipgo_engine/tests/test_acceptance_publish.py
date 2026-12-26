import json
import sys
import tempfile
import unittest
import threading
from types import SimpleNamespace
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from acceptance import publish_acceptance, recover_failed_verdict
from common import sha
from runtime import DesktopEngine


class AcceptancePublishTests(unittest.TestCase):
    def test_recover_committed_failure_requires_matching_attempt_and_artifacts(self):
        with tempfile.TemporaryDirectory() as folder:
            job = Path(folder)
            work = job/'attempt-01'
            work.mkdir()
            gds = work/'chip.gds'
            gds.write_bytes(b'layout')
            (work/'verify-execution.json').write_text('{"returncode":1}')
            verdict = publish_acceptance(job, work, dict(passed=False, result_status='FAIL',
                artifacts={'gds':dict(path=gds.name, sha256=sha(gds))}))
            worker = SimpleNamespace(job=job, guard=threading.RLock(), ui_state='running',
                                     ui_activity='verify', phase='independent_verify', benchmark='test', mode='test')
            DesktopEngine.write_status(worker)
            desktop = json.loads((job/'desktop-status.json').read_text())
            self.assertEqual(desktop['state'], 'failed')
            self.assertEqual(desktop['acceptance_id'], verdict['acceptance_id'])
            (job/'desktop-status.json').unlink()
            self.assertEqual(recover_failed_verdict(job, work, 1), verdict)
            self.assertIsNone(recover_failed_verdict(job, work, 2))
            gds.write_bytes(b'new layout')
            self.assertIsNone(recover_failed_verdict(job, work, 1))

    def test_reverification_replaces_stale_pass_in_all_projections(self):
        with tempfile.TemporaryDirectory() as folder:
            job = Path(folder) / 'runs' / 'dsh-stale'
            work = job / 'attempt-01'
            work.mkdir(parents=True)
            delivery = work/'stages/07-delivery-acceptance'
            delivery.mkdir(parents=True)
            (delivery/'manifest.json').write_text(json.dumps({'files':{'outputs/verdict.json':{
                'source':'verdict.json','sha256':'stale','bytes':0}}}))
            (job / 'manifest.json').write_text(json.dumps({
                'benchmark': 'E2', 'mode': 'eda-harness', 'scenario': 'clean',
            }), encoding='utf-8')
            for name, value in (
                ('summary.json', {'passed': True, 'result_status': 'PASS', 'attempts': 1}),
                ('status.json', {'attempt': 1, 'stage_index': 3, 'failed': False}),
                ('desktop-status.json', {'state': 'passed', 'activity': '旧结果'}),
            ):
                (job / name).write_text(json.dumps(value), encoding='utf-8')

            verdict = publish_acceptance(job, work, {
                'passed': False,
                'result_status': 'INVALID_BENCHMARK',
                'invalid_benchmark': True,
                'rtl2gds_complete': False,
                'functional_pass': False,
                'physical_pass': True,
                'timing_pass': True,
                'problems': ['test_count_mismatch:rtl_gate'],
            })

            records = [json.loads((job / name).read_text(encoding='utf-8'))
                       for name in ('summary.json', 'status.json', 'desktop-status.json')]
            attempt_verdict = json.loads((work / 'verdict.json').read_text(encoding='utf-8'))
            self.assertEqual(verdict['result_status'], 'INVALID_BENCHMARK')
            self.assertTrue(all(record['acceptance_id'] == verdict['acceptance_id'] for record in records))
            self.assertEqual(attempt_verdict['acceptance_id'], verdict['acceptance_id'])
            self.assertTrue(all(record['passed'] is False for record in records))
            self.assertTrue(all(record['result_status'] == 'INVALID_BENCHMARK' for record in records))
            self.assertEqual(records[2]['state'], 'failed')
            self.assertEqual(records[0]['verdict_sha256'], records[1]['verdict_sha256'])
            self.assertEqual((delivery/'outputs/verdict.json').read_bytes(), (work/'verdict.json').read_bytes())
            entry = json.loads((delivery/'manifest.json').read_text())['files']['outputs/verdict.json']
            self.assertEqual(entry['sha256'], records[0]['verdict_sha256'])
            self.assertEqual(entry['bytes'], (work/'verdict.json').stat().st_size)

            original = (work/'verdict.json').read_bytes()
            refreshed = publish_acceptance(job, work, verdict, summary_patch={'decisions':3})
            self.assertEqual(refreshed, verdict)
            self.assertEqual((work/'verdict.json').read_bytes(), original)
            self.assertEqual((delivery/'outputs/verdict.json').read_bytes(), original)
            self.assertEqual(json.loads((job/'summary.json').read_text())['decisions'],3)


if __name__ == '__main__':
    unittest.main()

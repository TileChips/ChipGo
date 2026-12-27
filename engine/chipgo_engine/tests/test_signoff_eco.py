import json
from pathlib import Path
import shutil
from tempfile import TemporaryDirectory
from types import SimpleNamespace
import unittest

from common import save, sha
from script_adapter import ScriptFlow
from signoff_eco import options


class SignoffEcoTests(unittest.TestCase):
    def setUp(self):
        temp = TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        job = Path(temp.name)
        work = job / 'attempt-01'
        examples = Path(__file__).resolve().parents[3] / 'desktop' / 'examples/flow'
        registry = json.loads((examples / 'registry.json').read_text())
        profile = {**registry['profiles']['script-demo'], 'adapters': registry['adapters']}
        profile['adapters']['route']['repairParameters'] = {
            key: dict(type='integer', min=0, max=1, ecoTrigger=trigger, ecoValue=1)
            for key, trigger in (('HOLD', 'data_hold'), ('ANTENNA', 'antenna'))
        }
        self.engine = SimpleNamespace(job=job, work=work, adapter=ScriptFlow(profile),
                                      config={}, timeout=20, attempt=1, max_attempts=2)
        save(work / 'input/config.json', {})
        save(work / 'input/task-requirements.json', {})
        save(work / 'input-lock.json', {})
        save(work / 'checkpoints/cts.json', {'stage': 'cts'})
        physical = work / 'delivery.gds'
        physical.write_text('original delivery')
        handoffs = {role: dict(path=physical.name, sha256=sha(physical))
                    for role in profile['adapters'][profile['verifier']]['inputs']}
        save(work / 'handoffs.json', handoffs)
        save(work / 'signoff-execution.json', dict(passed=True, handoffs=handoffs))
        checks = {}
        reports = work / 'verify'
        reports.mkdir()
        hold = reports / 'hold.rpt'
        hold.write_text('Startpoint: a\nEndpoint: b\nPath Group: clk\nPath Type: min\nslack (VIOLATED) -0.13\n')
        drc = reports / 'drc.lyrdb'
        drc.write_text('<report-database><items>' +
                       "<item><category>'antenna.metal3'</category></item>" * 8 +
                       '</items></report-database>')
        lvs = reports / 'lvs.rpt'
        lvs.write_text('Error: Different numbers of ports.\n')
        for key, report, value in [('hold', hold, {'slackNs': {'typical': -.13}}),
                                   ('drc', drc, {'violations': 8}), ('antenna', drc, {'violations': 8}),
                                   ('lvs', lvs, {'violations': 1})]:
            checks[key] = dict(report=report.name, sha256=sha(report), passed=False, **value)
        receipt = reports / 'result.json'
        save(receipt, dict(checks=checks, inputManifestSha256=sha(work / 'input-lock.json'),
                          artifactHashes={role: row['sha256'] for role, row in handoffs.items()}))
        self.verdict = dict(acceptance_id='signoff-01', result_status='FAIL', artifacts=handoffs,
                            verification_receipt='verify/result.json', verification_sha256=sha(receipt),
                            checks={key: {**row, 'accepted': False, 'report': 'verify/' + row['report']}
                                    for key, row in checks.items()})
        save(work / 'verdict.json', self.verdict)

    def candidates(self):
        return options(self.engine, self.verdict)

    def test_report_scope_and_live_budget(self):
        plan = self.candidates()
        self.assertEqual([c['changes'] for c in plan['candidates']],
                         [{'HOLD': 1, 'ANTENNA': 1}, {'HOLD': 1}, {'ANTENNA': 1}])
        combo = plan['candidates'][0]
        self.assertEqual(combo['checkpoint']['checkpoint_stage'], 'cts')
        self.assertEqual(combo['recheck'], ('route', 'extracted_sta', 'signoff', 'verify'))
        self.assertEqual(plan['observations']['antenna']['rules'], {'antenna.metal3': 8})
        self.assertIn('Different numbers of ports', plan['observations']['lvs']['discrepancy'])
        self.assertTrue(combo['budget']['ready'])
        save(self.engine.job / 'desktop-task.json', {'autopilot_actions': 18})
        save(self.engine.job / 'model-action-budget.json', {'used': 14})
        self.assertFalse(self.candidates()['candidates'][0]['budget']['ready'])

    def test_changed_report_and_verdict_are_excluded(self):
        report = self.engine.work / 'verify/hold.rpt'
        report.write_text('stale')
        self.assertEqual([c['changes'] for c in self.candidates()['candidates']], [{'ANTENNA': 1}])
        report.unlink()
        self.assertEqual([c['changes'] for c in self.candidates()['candidates']], [{'ANTENNA': 1}])
        save(self.engine.work / 'verdict.json', {**self.verdict, 'acceptance_id': 'stale'})
        self.assertEqual(self.candidates()['blocked'], 'signoff_evidence_unavailable')

    def test_locked_and_attempted_configurations_are_excluded(self):
        save(self.engine.work / 'input/task-requirements.json',
             {'executionPolicy': {'physical_locks': {'HOLD': 0}}})
        self.assertEqual([c['changes'] for c in self.candidates()['candidates']], [{'ANTENNA': 1}])
        save(self.engine.job / 'attempt-02/input/config.json', {'adapterParameters': {'route': {'ANTENNA': 1}}})
        self.assertEqual(self.candidates()['candidates'], [])

    def test_required_checkpoint_and_registered_capability(self):
        (self.engine.work / 'checkpoints/cts.json').unlink()
        policy = self.candidates()
        self.assertEqual(policy['candidates'], [])
        self.assertEqual({row['reason'] for row in policy['unavailable']}, {'required_checkpoint_missing'})
        del self.engine.adapter.profile['adapters']['route']['repairParameters']
        self.assertIsNone(self.candidates())

    def test_targeted_action_uses_a_separate_baseline_and_sealed_observation(self):
        profile = self.engine.adapter.profile
        profile['technology'] = {'corners': ['typical']}
        profile['adapters']['route']['repairActions'] = {
            'targeted-hold': dict(trigger='data_hold', requires=['pin'], maxTargets=1, branch='baseline')
        }
        original = self.engine.work
        save(original / 'checkpoints/cts.json', {'artifacts': {'design': {'sha256': 'baseline'}}})
        work = self.engine.job / 'attempt-02'
        shutil.copytree(original, work)
        self.engine.work = work
        self.engine.attempt = 2
        self.engine.max_attempts = 4
        receipt = work / 'verify/result.json'
        observed = dict(check='hold', kind='data_hold', target={'pin':'sink.D'},
                        metric=dict(value=-.13, unit='ns', corner='typical'),
                        report='hold.rpt', sha256=sha(work/'verify/hold.rpt'), line=1)
        record = json.loads(receipt.read_text())
        save(receipt, {**record, 'evidenceSchema': 1, 'observations': [observed]})
        self.verdict.update(evidenceSchema=1, verification_sha256=sha(receipt),
                            observations=[{**observed, 'report': 'verify/hold.rpt'}])
        save(work/'verdict.json', self.verdict)
        plan = self.candidates()
        self.assertEqual(len(plan['candidates']), 1)
        candidate = plan['candidates'][0]
        self.assertEqual(candidate['checkpoint'], {'baseline_attempt':1, 'checkpoint_stage':'cts'})
        self.assertEqual(candidate['action']['targets'], [{'pin':'sink.D'}])
        self.assertTrue(all(ref['path'].startswith('attempt-02/') for ref in candidate['evidence']))
        save(work/'attempt-change.json', {'operationKey': candidate['operationKey']})
        self.assertEqual(self.candidates()['candidates'], [])
        (work/'verify/hold.rpt').write_text('modified')
        self.assertTrue(any(row['reason'] == 'signoff_observation_changed' for row in self.candidates()['unavailable']))

"""Repair pivots need two adjacent failed receipts from the same task."""

from pathlib import Path
import tempfile
from types import SimpleNamespace
import unittest

from optimization.strategy import strategy_change
from stage_failure import execution_failure
from tool_runtime import read, save


class RepairStrategyTests(unittest.TestCase):
    def setUp(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.root = Path(directory.name)
        self.prior = self.root / 'dsh-1000-abcdef'
        self.job = self.root / 'dsh-2000-123abc'
        self.manifest = dict(task=dict(id='task', version=2, requirementHash='frozen'),
                             flowSchema=2, flowProfile=dict(id='orfs'),
                             verificationPolicy='physical-signoff', pins=dict(platform='nangate45'))
        self.lineage = dict(supersedes=self.prior.name, recovery_reason='Re-admit the edited script')
        for job in (self.prior, self.job):
            save(job / 'desktop-task.json', dict(sessionId='one'))
        save(self.prior / 'manifest.json', dict(self.manifest, inputs={'grid.tcl': 'original'}))
        save(self.prior / 'desktop-status.json', dict(state='failed'))
        save(self.prior / 'status.json', dict(attempt=3, failed=True, last_event=dict(action='review')))
        save(self.job / 'manifest.json', dict(self.manifest, inputs={'grid.tcl': 'edited'}, harness=self.lineage))

    def engine(self, attempt, job=None):
        job = job or self.job
        return SimpleNamespace(job=job, work=job / f'attempt-{attempt:02d}', physical_only=True,
                               flow_schema=2, attempt=attempt, recovery_job=None)

    def failed_stage(self, engine, stage='floorplan', category='power_grid_connectivity', **details):
        save(engine.work / f'{stage}-execution.json', dict(returncode=1, failure_category=category, **details))
        return execution_failure(engine)

    def test_adjacent_execution_failures_in_one_job(self):
        self.failed_stage(self.engine(1), 'extracted_sta', 'tool_failure', failure_tail='[ERROR PSM-0069] floating')
        engine = self.engine(2)
        result = strategy_change(engine, self.failed_stage(engine), None)
        self.assertEqual(result['category'], 'power_grid_connectivity')
        self.assertIn('MACRO_PLACEMENTS', result['instruction'])
        self.assertEqual(result['attempts'], [1, 2])
        self.assertNotIn('previous_run', result)
        self.assertEqual(result['evidence_refs'], ['attempt-01/extracted_sta-execution.json',
                                                   'attempt-02/floorplan-execution.json'])

    def test_same_job_resets_do_not_search_older_failures(self):
        self.failed_stage(self.engine(3, self.prior))
        self.failed_stage(self.engine(1))
        engine = self.engine(3)
        current = self.failed_stage(engine)
        for receipt in [dict(returncode=0), dict(returncode=1, failure_category='global_route_timeout'),
                        dict(returncode=1, failure_category='cancelled', failure_tail='PSM-0069')]:
            with self.subTest(receipt=receipt):
                save(self.engine(2).work / 'floorplan-execution.json', receipt)
                self.assertIsNone(strategy_change(engine, current, None))
        self.failed_stage(self.engine(2))
        save(self.engine(2).work / 'verdict.json', dict(passed=True))
        self.assertIsNone(strategy_change(engine, current, None))

    def test_only_identifiable_tool_failures_match(self):
        engine = self.engine(2)
        for before, after, category in [
            ('', '', None), ('[ERROR GPL-0010]', '[ERROR DRT-0001]', None),
            ('[ERROR GPL-0010]', '[ERROR GPL-0010]', 'GPL-0010'),
        ]:
            self.failed_stage(self.engine(1), 'placement', 'tool_failure', failure_tail=before)
            failure = self.failed_stage(engine, 'placement', 'tool_failure', failure_tail=after)
            self.assertEqual((strategy_change(engine, failure, None) or {}).get('category'), category)

    def test_signoff_needs_a_shared_failure_and_skipped_lvs_never_counts(self):
        engine = self.engine(2)
        for category, fields in [('electrical', dict(electrical_pass=False)), ('timing', dict(timing_pass=False)),
                                 ('lvs', dict(lvs_pass=False)), ('layout_drc', dict(failed_physical=['route_or_klayout_drc'])),
                                 ('antenna', dict(antenna_check=dict(status='violations')))]:
            with self.subTest(category=category):
                verdict = dict(passed=False, result_status='FAIL', **fields)
                save(self.engine(1).work / 'verdict.json', verdict)
                self.assertEqual(strategy_change(engine, None, verdict)['category'], category)
                skipped = dict(passed=False, lvs_mode='skipped_non_native', lvs_pass=None)
                self.assertIsNone(strategy_change(engine, None, skipped))
                self.assertIsNone(strategy_change(engine, None, dict(verdict, result_status='INCOMPLETE')))
                self.assertIsNone(strategy_change(engine, None, dict(verdict, passed=True)))

    def test_re_admission_follows_last_attempt_even_without_checkpoint_reuse(self):
        self.failed_stage(self.engine(3, self.prior), 'extracted_sta', 'tool_failure',
                  failure_diagnosis=dict(code='PSM-0043'))
        engine = self.engine(1)
        result = strategy_change(engine, self.failed_stage(engine), None)
        self.assertEqual(result['category'], 'power_grid_connectivity')
        self.assertEqual(result['attempts'], [3, 1])
        self.assertEqual(result['evidence_refs'], ['attempt-01/floorplan-execution.json'])
        self.assertEqual(result['previous_run'], dict(tag=self.prior.name, attempt=3,
                                                     report='attempt-03/extracted_sta-execution.json'))
        # The new job now has its own predecessor. Never reach past it.
        another = self.engine(2)
        self.assertIsNone(strategy_change(another, self.failed_stage(another, 'route', 'global_route_timeout'), None))

    def test_re_admitted_signoff_distinguishes_marker_and_pass(self):
        engine = self.engine(1)
        current = dict(passed=False, antenna_sources=dict(markers=3))
        report = self.engine(3, self.prior).work / 'verdict.json'
        history = dict(passed=False, layout_verification=dict(categories={'ANTENNA.1': 10}))
        save(report, history)
        result = strategy_change(engine, None, current)
        self.assertEqual(result['category'], 'antenna')
        self.assertEqual(result['evidence_refs'], ['attempt-01/verdict.json'])
        self.assertEqual(result['previous_run']['report'], 'attempt-03/verdict.json')
        for previous in [dict(history, passed=True), dict(history, result_status='INVALID_BENCHMARK'),
                         dict(passed=False, timing_pass=False)]:
            save(report, previous)
            self.assertIsNone(strategy_change(engine, None, current))

    def test_no_reuse_across_sessions_contracts_platforms_or_branches(self):
        self.failed_stage(self.engine(3, self.prior))
        engine = self.engine(1)
        current = self.failed_stage(engine)
        for file, patch in [
            (self.prior / 'desktop-task.json', dict(sessionId='other')),
            (self.prior / 'desktop-status.json', dict(state='cancelled')),
            (self.prior / 'desktop-status.json', dict(state='interrupted')),
            (self.prior / 'status.json', dict(passed=True)),
            (self.prior / 'manifest.json', dict(task=dict(self.manifest['task'], id='other'))),
            (self.prior / 'manifest.json', dict(task=dict(self.manifest['task'], version=1))),
            (self.prior / 'manifest.json', dict(task=dict(self.manifest['task'], requirementHash='changed'))),
            (self.prior / 'manifest.json', dict(pins=dict(platform='sky130hd'))),
            (self.job / 'manifest.json', dict(harness=dict(self.lineage, rerun_of=self.prior.name))),
            (self.job / 'manifest.json', dict(harness=dict(self.lineage, recovery_reason=None))),
            (self.job / 'manifest.json', dict(harness=dict(self.lineage, supersedes='../elsewhere'))),
            (self.job / 'manifest.json', dict(harness=dict(self.lineage, supersedes=self.job.name))),
        ]:
            with self.subTest(file=file.name, patch=patch):
                original = read(file)
                save(file, dict(original, **patch))
                self.assertIsNone(strategy_change(engine, current, None))
                save(file, original)
        engine.physical_only = False
        self.assertIsNone(strategy_change(engine, current, None))

    def test_missing_unreadable_or_outdated_parent_is_not_a_failure(self):
        engine = self.engine(1)
        current = self.failed_stage(engine)
        self.failed_stage(self.engine(2, self.prior))
        self.assertIsNone(strategy_change(engine, current, None))
        self.failed_stage(self.engine(3, self.prior))
        save(self.prior / 'status.json', dict(attempt=2))
        self.assertIsNone(strategy_change(engine, current, None))
        (self.prior / 'status.json').write_text('{')
        self.assertIsNone(strategy_change(engine, current, None))

    def test_current_review_can_only_cite_its_own_attempt(self):
        self.failed_stage(self.engine(3, self.prior))
        engine = self.engine(1)
        current = self.failed_stage(engine)
        for path in ['attempt-03/floorplan-execution.json', '../other/attempt-01/floorplan-execution.json']:
            self.assertIsNone(strategy_change(engine, dict(current, report=path), None))

    def test_linked_job_cannot_supply_an_adjacent_failure(self):
        self.failed_stage(self.engine(3, self.prior))
        engine = self.engine(1)
        target = self.prior.rename(self.root / 'another-job')
        try:
            self.prior.symlink_to(target, target_is_directory=True)
        except OSError as error:
            self.skipTest(str(error))
        self.assertIsNone(strategy_change(engine, self.failed_stage(engine), None))

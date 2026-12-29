"""Run real admission, restoration, scheduling and ORFS command construction with a fake process."""
import json
import os
import re
from pathlib import Path
import tempfile
import threading
import time
from types import SimpleNamespace
import unittest
from unittest.mock import patch

import checkpoints
import common
import tool_runtime
from common import ACTION_PROVENANCE, read, save, sha
from harness_bridge import Bridge
import model_supervision
import orfs_exploration as batch
from optimization.pruning import _worse
from orfs_flow import CHECKPOINTS, output_path, verified_inputs
from test_verifier import fixture


class ExplorationTests(unittest.TestCase):
    def setUp(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        job = Path(directory.name).resolve()
        work, config = fixture(job)
        save(work/'input/task-requirements.json', {'executionPolicy': {'physical_locks': {'CAP_MARGIN': 1}}})
        save(work/'input-lock.json', {f.name: sha(f) for f in (work/'input').iterdir()})
        save(job/'desktop-task.json', {'model_supervised': True, 'autopilot_actions': 10})
        results = output_path(work, config, 'results')
        results.mkdir(parents=True)
        for name in ('2_floorplan.odb', '2_floorplan.sdc'):
            (results/name).write_text('sealed')
        self.e = SimpleNamespace(job=job, work=work, config=config, attempt=1, physical_only=True,
                                 physical_stage_index=2, flow_schema=2, failed=False, timeout=800,
                                 checkpoint=lambda: None, activity=lambda _: None, event=lambda name, row: row)
        checkpoints.seal(self.e, 'floorplan')
        self.bridge = Bridge()
        self.bridge.engine = self.e
        self.args = dict(checkpoint=dict(baseline_attempt=1, checkpoint_stage='floorplan'),
                         exploration=dict(candidates=[{}, {'PLACE_DENSITY': .61}], through='route', prune=True))
        self.addCleanup(ACTION_PROVENANCE.reset, ACTION_PROVENANCE.set(
            dict(source='model', model_step='test:1', request_id='batch-1')))
        self.calls = []
        self.containers = set()
        self.barrier = threading.Barrier(2, timeout=4)
        self.capacity = dict(cpus=4, memoryMiB=6144, swapMiB=500)
        for p in (patch.object(batch, 'resource_policy', return_value=self.capacity),
                  patch('orfs_flow.command', side_effect=self.command)):
            p.start()
            self.addCleanup(p.stop)

    def review(self):
        model_supervision.review(self.e, dict(phase='floorplan', findings='Compare placement density',
            evidence_refs=['attempt-01/checkpoints/floorplan.json'],
            decision=dict(action='route_probe', reason='Check timing and area', **self.args)))

    def command(self, argv, log, timeout, monitor):
        work = log.parent
        stage = log.stem
        self.calls.append((work.name, stage))
        self.containers.add(argv[argv.index('--name')+1])
        verified_inputs(work)
        config = read(work/'input/config.json')
        second = work.name == 'candidate-2'
        self.assertEqual(second, config.get('PLACE_DENSITY') == .61)
        self.assertEqual(timeout, 600)
        self.assertEqual(argv[argv.index('--cpus')+1], '2' if self.barrier else '1')
        self.assertEqual(argv[argv.index('--memory')+1], '3072m' if self.barrier else '6144m')
        if self.barrier and stage == 'placement':
            self.barrier.wait()
        (output_path(work, config, 'results')/CHECKPOINTS[stage]).write_text('fixture')
        save(output_path(work, config, 'logs')/(batch.REPORTS[stage]+'.json'), {
            stage+'__timing__setup__ws': -.25 if second else -.1,
            stage+'__design__instance__area__stdcell': 110 if second else 100})
        return dict(returncode=0, seconds=1)

    def execute(self):
        return self.bridge.execute('route_probe', self.args)

    def test_parallel_prune_and_replay(self):
        self.review()
        result = self.execute()
        self.assertEqual(result['parallelism'], 2)
        self.assertEqual(result, read(self.e.work/'exploration-progress.json'))
        self.assertEqual(result['candidates'][0]['status'], 'completed')
        loser = result['candidates'][1]
        self.assertEqual((loser['status'], loser['dominated_by']), ('pruned', 'candidate-1'))
        self.assertEqual(loser['evidence_stages'], ['placement', 'cts'])
        self.assertNotIn(('candidate-2', 'route'), self.calls)
        self.assertTrue(self.execute()['reused'])
        self.assertEqual(len(self.calls), 5)
        self.assertEqual(len(self.containers), 5)
        self.assertEqual(read(self.e.job/'model-action-budget.json')['used'], 6)
        self.assertIn(result['receipt'], model_supervision.generation(self.e))
        self.assertEqual(batch.options(self.e, True)['remaining'], 1)
        self.assertFalse((self.e.work/'placement-execution.json').exists())
        self.assertFalse((self.e.work/'verdict.json').exists())
        self.assertEqual(self.e.physical_stage_index, 2)

    def test_parallel_commands_share_available_core_hours(self):
        self.args['exploration'].update(through='placement', prune=False)
        self.review()
        cost = dict(directory=str(self.e.job/'cost'), limits={'edaCoreHours': .125},
                    reserve={'edaCoreHours': .025}, startedAt=time.time()*1000)

        def process(argv, log, timeout, **kwargs):
            self.assertAlmostEqual(timeout, 90)
            self.barrier.wait()
            cfg = read(log.parent/'input/config.json')
            (output_path(log.parent, cfg, 'results')/CHECKPOINTS[log.stem]).write_text('fixture')
            return dict(returncode=0, seconds=.01)

        with patch.dict(os.environ, CHIPGO_TASK_COST=json.dumps(cost)), \
                patch('orfs_flow.command', common.command), patch.object(tool_runtime, '_command', side_effect=process):
            result = self.execute()
        self.assertEqual(result['status'], 'completed')
        rows = [read(f) for f in (self.e.job/'cost').glob('eda-*.json')]
        self.assertEqual(len(rows), 2)
        self.assertTrue(all(r['endedAt'] and abs(r['reservedSeconds']-90) < .001 for r in rows))
        self.assertLess(sum(r['edaCoreHours'] for r in rows), .1)

    def test_initialization_failure_is_retryable_without_spending_a_slot_or_action(self):
        self.review()
        with patch.object(batch, 'copy_verified', side_effect=OSError('disk full')):
            with self.assertRaisesRegex(OSError, 'disk full'):
                self.execute()
        self.assertEqual(read(self.e.work/'exploration-progress.json')['status'], 'preparation_failed')
        self.assertEqual(batch.options(self.e, True)['remaining'], 3)
        self.assertFalse((self.e.job/'model-action-budget.json').exists())
        self.assertFalse(model_supervision.decision(self.e)['used'])
        self.assertFalse(self.calls)
        self.assertEqual(self.execute()['status'], 'partial')
        self.assertEqual(read(self.e.job/'model-action-budget.json')['used'], 6)

    def test_restore_failure_discards_all_staged_candidates(self):
        self.review()
        restore = checkpoints.restore

        def interrupted(engine, work, *args, **kwargs):
            if work.name == 'candidate-2':
                raise OSError('missing checkpoint')
            return restore(engine, work, *args, **kwargs)

        with patch.object(checkpoints, 'restore', side_effect=interrupted):
            with self.assertRaisesRegex(OSError, 'missing checkpoint'):
                self.execute()
        self.assertFalse(list(self.e.work.glob('.preparing-*')))
        self.assertEqual(batch.remaining_slots(self.e.work), 3)
        self.assertFalse((self.e.job/'model-action-budget.json').exists())
        self.assertEqual(self.execute()['status'], 'partial')

    def test_interruption_requires_fresh_review_and_clean_workspace(self):
        self.args['exploration'].update(through='placement')
        self.review()
        with patch.object(batch, '_schedule', side_effect=RuntimeError('interrupted')):
            with self.assertRaisesRegex(RuntimeError, 'interrupted'):
                self.execute()
        self.assertEqual(read(self.e.work/'exploration-progress.json')['status'], 'interrupted')
        root = next((self.e.work/'explorations').iterdir())
        (root/'candidate-1/stale').write_text('partial output')
        with self.assertRaisesRegex(ValueError, 'MODEL_REVIEW_REQUIRED'):
            self.execute()
        token = ACTION_PROVENANCE.set(dict(source='model', model_step='test:2', request_id='batch-2'))
        self.addCleanup(ACTION_PROVENANCE.reset, token)
        self.review()
        self.assertEqual(self.execute()['status'], 'completed')
        self.assertFalse((root/'candidate-1/stale').exists())
        self.assertEqual(batch.options(self.e, True)['remaining'], 1)
        self.assertEqual(read(self.e.job/'model-action-budget.json')['used'], 4)

    def test_cache_and_history_reject_modified_artifacts(self):
        self.review()
        result = self.execute()
        root = (self.e.job/result['receipt']).parent
        work = root/'candidate-1'
        step = result['candidates'][0]['history'][0]
        for path in (work/step['report'], work/'placement-execution.json', work/'input/config.json',
                     work/'input/task-requirements.json',
                     work/'input-lock.json', root/'receipt.json', root/'fixture.json'):
            with self.subTest(path=path.name):
                original = path.read_bytes()
                data = read(path)
                if path.name == 'receipt.json':
                    data['candidates'][0]['history'][0]['metrics']['setup_ns']['value'] = 999
                else:
                    data['unexpected'] = 1
                save(path, data)
                with self.assertRaisesRegex(ValueError, 'invalid exploration receipt'):
                    self.execute()
                options = batch.options(self.e, True, {})
                self.assertEqual(options['results'], [])
                self.assertEqual(options['matching_candidates'], [])
                self.assertEqual(options['invalid'][0]['status'], 'invalid')
                path.write_bytes(original)
        self.assertTrue(self.execute()['reused'])
        self.assertEqual(len(self.calls), 5)

    def test_matching_candidates_are_diagnostic_and_use_effective_configuration(self):
        self.review()
        self.execute()
        def matches(changes):
            return batch.options(self.e, True, changes)['matching_candidates']
        self.assertEqual(matches({'PLACE_DENSITY': .55})[0]['candidate'], 'candidate-1')
        hit, = matches({'PLACE_DENSITY': .61})
        self.assertEqual(hit['status'], 'pruned')
        self.assertEqual(hit['stages'], ['placement', 'cts'])
        self.assertEqual(matches({'PLACE_DENSITY': .62}), [])
        self.assertEqual(matches({'ROUTING_LAYER_ADJUSTMENT': .25}), [])
        self.assertEqual(matches({'PRE_CTS_TCL': 'custom.tcl'}), [])

    def test_reject_duplicate_defaults_and_parameters_after_short_probe(self):
        plan = self.args['exploration']
        plan['candidates'][1] = {'PLACE_DENSITY': .55}
        with self.assertRaisesRegex(ValueError, 'Duplicate effective'):
            self.execute()
        plan['through'] = 'global_route'
        for key in ('GRT_CAP_MARGIN_PCT', 'GRT_SLEW_MARGIN_PCT', 'GRT_DESIGN_REPAIR_MAX_CAP_PCT', 'GRT_DESIGN_REPAIR_MAX_SLEW_PCT'):
            plan['candidates'][1] = {key: 5}
            with self.assertRaisesRegex(ValueError, 'full route'):
                self.execute()
        plan['through'] = 'route'
        self.assertEqual(len(batch._validate(self.e, self.args)[2]), 2)
        self.assertFalse(self.calls)

    def test_incomplete_round_restart_invalidates_candidate_and_peer(self):
        reports = (Path(__file__).parent/'fixtures/routing-plateau.txt').read_text().split('Start 3th')[0]
        restart = 'Start 0th optimization iteration.\nNumber of violations = 0.\n'
        a, b = (self.e.work/name/'route.log' for name in ('a', 'b'))
        for log, count in ((a, 5), (b, 10)):
            log.parent.mkdir()
            log.write_text(re.sub(r'Number of violations = \d+', f'Number of violations = {count}', reports))
        patrol = batch.RoutePatrol([], True)
        patrol.observe(a)
        self.assertEqual(patrol.observe(b)['comparison']['round'], 1)
        for changed in (a, b):
            patrol = batch.RoutePatrol([], True)
            patrol.observe(a)
            original = changed.read_text()
            changed.write_text(original + restart)
            self.assertIsNone(patrol.observe(b))
            changed.write_text(original)

    def test_capacity_failure_and_retry_limits(self):
        self.capacity['cpus'] = 1
        self.barrier = None
        self.review()
        with patch('orfs_flow.command', side_effect=lambda *a, **kw:
                   dict(returncode=1, seconds=0) if a[1].parent.name == 'candidate-1' else self.command(*a, **kw)):
            result = self.execute()
        self.assertEqual(result['parallelism'], 1)
        self.assertEqual(result['status'], 'partial')
        self.assertEqual([x['status'] for x in result['candidates']], ['failed', 'completed'])
        self.args['exploration']['through'] = 'cts'
        with self.assertRaisesRegex(ValueError, 'diagnostic budget'):
            self.execute()

    def test_early_global_route_freezes_probe_hooks_from_placement(self):
        self.args['exploration'].update(through='global_route', prune=False)
        self.review()

        def command(argv, log, timeout, monitor):
            if log.stem != 'route':
                return self.command(argv, log, timeout, monitor)
            self.assertEqual(argv[-1], 'grt')
            self.assertIn(' -o /work/implementation/results/', argv[-3])
            self.assertNotIn('/work/implementation/boundaries.mk', argv[-3])
            self.assertIn('5 congestion iterations',
                          (log.parent/'implementation/GLOBAL_ROUTE_RECOVERY.tcl').read_text())
            log.write_text('CHIPGO_ROUTE_PROBE_RESULT=0\n')
            return dict(returncode=0, seconds=1)

        with patch('orfs_flow.command', side_effect=command):
            result = self.execute()
        self.assertEqual(result['status'], 'completed')
        for row in result['candidates']:
            self.assertEqual(row['history'][-1]['status'], 'initial_route_complete')
            self.assertEqual(row['history'][-1]['stage'], 'global_route')

    def test_batch_compares_matching_rounds_and_revalidates_raw_reports(self):
        self.args['exploration'].update(through='global_route', prune=False)
        self.review()

        def command(argv, log, timeout, monitor):
            if log.stem != 'route':
                return self.command(argv, log, timeout, monitor)
            config = read(log.parent/'input/config.json')
            report = output_path(log.parent, config, 'reports')/'congestion-1.rpt'
            report.parent.mkdir(parents=True, exist_ok=True)
            count = 4 if log.parent.name == 'candidate-1' else 2
            report.write_text(f'capacity:1 usage:5 congestion:{count}\n')
            log.write_text('[INFO GRT-0102] Start extra iteration 1/5\nCHIPGO_ROUTE_PROBE_RESULT=0\n')
            return dict(returncode=0, seconds=1)

        with patch('orfs_flow.command', side_effect=command):
            result = self.execute()
        pair, = result['comparisons']
        self.assertEqual((pair['baseline'], pair['candidate']), ('candidate-1', 'candidate-2'))
        self.assertEqual(pair['status'], 'comparable')
        values = pair['measurements']
        self.assertEqual((values['round'], values['iteration'], values['before'], values['after']), (1, 1, 4, 2))
        self.assertEqual(self.execute()['comparisons'], [pair])
        current = result['candidates'][1]['history'][-1]
        sample, = current['reports']
        for name in ('round', 'markers', 'iteration'):
            sample[name] += 1
            self.assertIsNone(batch.records.comparisons(result)[0]['measurements'])
            sample[name] -= 1
        current['probe_deadline_seconds'] -= 1
        self.assertIsNone(batch.records.comparisons(result)[0]['measurements'])
        report = (self.e.job/result['receipt']).parent/'candidate-2'/sample['path']
        report.write_text('changed')
        with self.assertRaisesRegex(ValueError, 'invalid exploration receipt'):
            self.execute()
        self.assertFalse(batch.options(self.e, True)['results'])

    def test_short_probe_rechecks_restored_targets_before_dispatch(self):
        self.args['exploration'].update(through='global_route', prune=False)
        self.review()
        dispatched = []

        def command(argv, log, timeout, monitor):
            work = log.parent
            if log.stem == 'route':
                dispatched.append(work.name)
                log.write_text('CHIPGO_ROUTE_PROBE_RESULT=0\n')
                return dict(returncode=0, seconds=1)
            result = self.command(argv, log, timeout, monitor)
            if log.stem == 'cts' and work.name == 'candidate-2':
                config = read(work/'input/config.json')
                (output_path(work, config, 'results')/'2_floorplan.odb').write_text('changed')
            return result

        with patch('orfs_flow.command', side_effect=command):
            result = self.execute()
        self.assertEqual(dispatched, ['candidate-1'])
        self.assertEqual(result['status'], 'partial')
        self.assertIn('Restored Make target changed', result['candidates'][1]['history'][-1]['error'])

    def test_live_pruning_uses_matching_complete_iterations(self):
        self.review()
        ready = threading.Event()
        reports = (Path(__file__).parent/'fixtures/routing-plateau.txt').read_text()
        reports = reports.split('Start 3th')[0]

        def command(argv, log, timeout, monitor):
            if log.stem != 'route':
                result = self.command(argv, log, timeout, monitor)
                if log.stem == 'placement':
                    # A tradeoff at placement keeps both candidates alive until detailed routing.
                    cfg = read(log.parent/'input/config.json')
                    save(output_path(log.parent, cfg, 'logs')/'3_5_place_dp.json', {})
                return result
            if log.parent.name == 'candidate-1':
                log.write_text(reports)
                self.assertIsNone(monitor())
                ready.set()
                return self.command(argv, log, timeout, monitor)
            self.assertTrue(ready.wait(3))
            log.write_text(re.sub(r'Number of violations = \d+', 'Number of violations = 12500', reports))
            decision = monitor()
            self.assertEqual(decision['failure_category'], 'exploration_pruned')
            return dict(decision, returncode=125, seconds=1)

        with patch('orfs_flow.command', side_effect=command):
            result = self.execute()
        self.assertEqual(result['candidates'][1]['status'], 'pruned')
        self.assertEqual(result['candidates'][1]['history'][-1]['comparison']['iterations'], [0, 1, 2])
        self.assertEqual(result['candidates'][0]['status'], 'completed')

    def test_no_live_prune_on_restarted_round_or_improving_candidate(self):
        reports = (Path(__file__).parent/'fixtures/routing-plateau.txt').read_text().split('Start 3th')[0]
        a, b = self.e.work/'a'/'route.log', self.e.work/'b'/'route.log'
        for log in (a, b):
            log.parent.mkdir()
        a.write_text(re.sub(r'Number of violations = \d+', 'Number of violations = 1', reports))
        for content in (reports, reports+reports):
            patrol = batch.RoutePatrol([], True)
            self.assertIsNone(patrol.observe(a))
            b.write_text(content)
            self.assertIsNone(patrol.observe(b))

    def test_checkpoint_modification_prevents_replay(self):
        self.review()
        self.execute()
        (output_path(self.e.work, self.e.config, 'results')/'2_floorplan.odb').write_text('modified')
        with self.assertRaisesRegex(ValueError, 'Checkpoint evidence changed'):
            self.execute()

    def test_do_not_prune_before_a_routing_parameter_has_been_applied(self):
        self.args['exploration']['candidates'][1]['ROUTING_LAYER_ADJUSTMENT'] = .25
        self.review()
        result = self.execute()
        self.assertEqual(result['status'], 'completed')
        self.assertIn(('candidate-2', 'route'), self.calls)

    def test_stage_before_cts_change_cannot_count_toward_early_stop(self):
        self.args['exploration']['candidates'][1]['HOLD_SLACK_MARGIN'] = .05
        self.review()
        self.assertEqual(self.execute()['status'], 'completed')
        self.assertIn(('candidate-2', 'route'), self.calls)

    def test_ssh_and_registered_flows_cannot_launch_local_diagnostics(self):
        self.e.flow_profile = {'runtime': 'ssh'}
        self.assertIsNone(batch.options(self.e, True))
        with self.assertRaisesRegex(ValueError, 'local built-in'):
            batch.run(self.e, self.args)
        self.e.flow_profile = None
        self.e.adapter = object()
        self.assertIsNone(batch.options(self.e, True))
        with self.assertRaisesRegex(ValueError, 'local built-in'):
            batch.run(self.e, self.args)
        self.assertEqual(self.calls, [])

    def test_no_prune_by_default_or_on_missing_or_conflicting_evidence(self):
        del self.args['exploration']['prune']
        self.review()
        self.assertTrue(all(row['status'] == 'completed' for row in self.execute()['candidates']))
        a = dict(stage='cts', corner='typ', metrics={})
        self.assertFalse(_worse(a, a))
        def evidence(setup, hold, area):
            return dict(a, metrics={k: dict(key=k,value=v) for k, v in
                        [('setup_ns', setup), ('hold_ns', hold), ('area_um2', area)]})
        x, y = evidence(-1, 1, 300), evidence(0, 0, 200)
        self.assertFalse(_worse(x, y))
        self.assertFalse(_worse(x, dict(y, corner='fast')))
        self.assertFalse(_worse(x, dict(y, stage='route')))

    def test_review_locks_and_phase(self):
        self.review()
        for params, error in [({'CLOCK_PERIOD': 20}, 'numeric'), ({'CAP_MARGIN': 2}, 'locked'),
                              ({'CORE_UTILIZATION': 40}, 'first use'), ({}, 'Duplicate'),
                              ({'PLACE_DENSITY': .64}, 'MODEL_DECISION_MISMATCH')]:
            self.args['exploration']['candidates'][1] = params
            with self.assertRaisesRegex(ValueError, error):
                self.execute()
        self.assertEqual(self.calls, [])
        self.assertFalse(model_supervision.decision(self.e)['used'])

    def test_cost_limit_is_checked_before_launch(self):
        save(self.e.job/'desktop-task.json', {'model_supervised': True, 'autopilot_actions': 5})
        self.review()
        with self.assertRaisesRegex(ValueError, 'action_budget_exhausted'):
            self.execute()
        self.assertEqual(self.calls, [])
        self.assertEqual(batch.remaining_slots(self.e.work), 3)
        self.assertFalse(model_supervision.decision(self.e)['used'])

    def test_cancel_before_dispatch(self):
        self.review()
        with patch.dict(os.environ, EDA_CANCEL_FILE=str(self.e.work/'input-lock.json')):
            rows = self.execute()['candidates']
        self.assertEqual([r['status'] for r in rows], ['cancelled', 'cancelled'])
        self.assertFalse(self.calls)

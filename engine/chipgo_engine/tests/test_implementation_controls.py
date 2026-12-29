"""Structured backend controls must survive admission, checkpointing and repair."""

from pathlib import Path
from tempfile import TemporaryDirectory
from types import SimpleNamespace
import unittest

import checkpoints
from common import save
from optimization.repair import _measured_repairs, automatic_repair
from orfs_flow import config_text, freeze_stage_hooks
from repair_policy import validate_changes
from test_verifier import fixture


def drivers(start, stop):
    return [dict(instance=f'cell_{i}', **{'from': 'INV_X1', 'to': 'INV_X2'}) for i in range(start, stop)]


class ImplementationControls(unittest.TestCase):
    def setUp(self):
        tmp = TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.job = Path(tmp.name)
        self.work, self.config = fixture(self.job)
        self.folder = self.work / 'implementation'
        self.folder.mkdir()
        self.engine = SimpleNamespace(work=self.work, job=self.job, config=self.config,
                                      attempt=1, max_attempts=4, physical_only=True)
        self.bridge = SimpleNamespace(engine=self.engine, verdict={})

    def test_structured_controls_map_to_consumed_orfs_inputs(self):
        controls = dict(ABC_AREA=1, GPL_PLACE_IOS=1, MACRO_ROWS_HALO_X=6, MACRO_ROWS_HALO_Y=10,
                        RTLMP_MIN_CHANNEL_SIZE=[10, 12], MAX_ROUTING_LAYER='metal6', CAP_MARGIN=45,
                        SLEW_MARGIN=40, ROUTING_LAYER_ADJUSTMENT=.3)
        validate_changes(controls)
        config = {**self.config, **controls}
        text = config_text(config, self.work/'input', folder=self.folder)
        freeze_stage_hooks(config, self.folder, False)
        for line in ('export MACRO_PLACE_HALO = 5.0 6.0', 'override export MAX_ROUTING_LAYER := metal6',
                     'export ABC_AREA = 1', 'export CAP_MARGIN = 45', 'export SLEW_MARGIN = 40',
                     'export PRE_TAPCELL_TCL = /work/implementation/MACRO_ROWS_HALO.tcl',
                     'export PRE_GLOBAL_PLACE_SKIP_IO_TCL = /work/implementation/GPL_PLACE_IOS.tcl'):
            self.assertIn(line, text.splitlines())
        self.assertIn('cut_rows -halo_width_x 6 -halo_width_y 10', (self.folder/'MACRO_ROWS_HALO.tcl').read_text())
        self.assertIn('-place_ios', (self.folder/'GPL_PLACE_IOS.tcl').read_text())
        self.assertIn('metal2-metal6 0.3', (self.folder/'GLOBAL_ROUTE_RECOVERY.tcl').read_text())

    def test_bounds_and_invalid_inputs_are_explicit(self):
        for width in ('8 12', 8, [8, 12]):
            validate_changes({'RTLMP_MIN_CHANNEL_SIZE': width})
        for key, bad in (
            ('MAX_ROUTING_LAYER', ['met4', 'metal6\ninclude bad.mk', 'metal11', 6]),
            ('RTLMP_MIN_CHANNEL_SIZE', [[], [1], [-2, 3], '8 8 8', '1;exit', True, float('nan')]),
            ('ABC_AREA', [2, .5]), ('CAP_MARGIN', [61]), ('SLEW_MARGIN', [-1, float('inf')]),
            ('ANTENNA_BUFFER_PORTS', [['*', 'clk'], ['clk', 'clk']]),
            ('ANTENNA_BUFFER_MACRO_OUTPUTS', [['pin'], ['cell/pin;exit']]),
        ):
            for value in bad:
                with self.subTest(key=key, value=value), self.assertRaises(ValueError):
                    validate_changes({key: value})
        with self.assertRaisesRegex(ValueError, 'BUF_X4'):
            validate_changes({'ANTENNA_BUFFER_MACRO_OUTPUTS': ['*']},
                             {'ADDITIONAL_DONT_USE_CELLS': ['BUF_X4']})

    def test_locked_geometry_does_not_disable_full_measured_batches(self):
        save(self.work/'input/task-requirements.json', {'executionPolicy': {'physical_locks': {
            'DIE_AREA': [0, 0, 300, 300], 'CORE_AREA': [1, 1, 299, 299]}}})
        self.config.update(ANTENNA_BUFFER_PORTS=['clk'], ELECTRICAL_UPSIZE=drivers(0, 20))
        ports = [f'input[{i}]' for i in range(300)]
        macros = [f'bank[{i}]/out[0]' for i in range(45)]
        self.bridge.verdict = dict(passed=False, measured_repairs=dict(
            ANTENNA_BUFFER_PORTS=ports, ANTENNA_BUFFER_MACRO_OUTPUTS=macros, ELECTRICAL_UPSIZE=drivers(20, 100)))
        proposal = automatic_repair(self.bridge, None)
        self.assertEqual(proposal['deferred']['count'], 100)
        self.assertNotIn('ELECTRICAL_UPSIZE', proposal['changes'])
        changes = _measured_repairs(self.engine, self.bridge.verdict, {})
        self.assertEqual(changes['ANTENNA_BUFFER_PORTS'], ['*'])
        self.assertEqual(changes['ANTENNA_BUFFER_MACRO_OUTPUTS'], ['*'])
        # Explicit lists are still supported for a reviewed exception.
        changes.update(ANTENNA_BUFFER_PORTS=['clk', *ports], ANTENNA_BUFFER_MACRO_OUTPUTS=macros)
        self.assertCountEqual(changes['ELECTRICAL_UPSIZE'], drivers(0, 100))
        validate_changes(changes, self.config)
        config = {**self.config, **changes}
        rendered = config_text(config, self.work/'input', folder=self.folder)
        freeze_stage_hooks(config, self.folder, False)
        self.assertIn('export POST_CTS_TCL = /work/implementation/ANTENNA_REPAIR.tcl', rendered)
        script = (self.folder/'ANTENNA_REPAIR.tcl').read_text()
        self.assertEqual(script.count('chipgo_buffer_port '), 301)
        self.assertEqual(script.count('chipgo_buffer_macro_output '), 45)
        self.assertEqual(script.count('chipgo_finish_antenna_repair'), 1)
        self.assertEqual((self.folder/'ELECTRICAL_UPSIZE.tcl').read_text().count('CHIPGO_REPAIR_APPLIED'), 100)
        self.config.update(ANTENNA_BUFFER_PORTS=['*'], ANTENNA_BUFFER_MACRO_OUTPUTS=['*'])
        self.assertCountEqual(automatic_repair(self.bridge, None)['changes']['ELECTRICAL_UPSIZE'], drivers(0, 100))
        self.config.update(changes, ANTENNA_BUFFER_PORTS=['*'], ANTENNA_BUFFER_MACRO_OUTPUTS=['*'])
        self.assertIsNone(automatic_repair(self.bridge, None))

    def test_measured_driver_names_cannot_be_reused_after_resynthesis(self):
        from orfs_control import _stale_driver_batch
        patch = {'ELECTRICAL_UPSIZE': drivers(0, 30)}
        verdict = {'measured_repairs': patch}
        same = dict(baseline_attempt=1, checkpoint_stage='cts')
        self.assertFalse(_stale_driver_batch(self.engine, verdict, patch, same))
        self.assertTrue(_stale_driver_batch(self.engine, verdict, patch, None))
        self.assertTrue(_stale_driver_batch(self.engine, verdict, patch, {**same, 'checkpoint_stage': 'placement'}))
        self.assertTrue(_stale_driver_batch(self.engine, verdict, patch, {**same, 'baseline_attempt': 2}))
        self.assertFalse(_stale_driver_batch(self.engine, verdict, {'CAP_MARGIN': 15}, None))

    def test_route_headroom_aliases_preserve_limits_and_do_not_bypass_locks(self):
        from orfs_flow import effective_parameters, grt_margin_commands
        for kind in ('CAP', 'SLEW'):
            key, old = f'GRT_{kind}_MARGIN_PCT', f'GRT_DESIGN_REPAIR_MAX_{kind}_PCT'
            for name in (key, old):
                validate_changes({name: 25})
                self.assertEqual(grt_margin_commands({name: 25}), [f'set ::env({kind}_MARGIN) 25'])
                self.assertEqual(checkpoints.latest_allowed({name: 25}), 'cts')
                for bad in (-1, 0.25, 100, True):
                    with self.assertRaises(ValueError):
                        validate_changes({name: bad})
            self.assertEqual(effective_parameters({key: 25}), effective_parameters({old: 25}))
            with self.assertRaisesRegex(ValueError, 'only one spelling'):
                config_text({**self.config, old: 75, key: 25}, self.work/'input')
            with self.assertRaisesRegex(ValueError, 'only one spelling'):
                validate_changes({key: 25}, {old: 10})

    def test_checkpoint_boundaries_invalidate_dependent_hooks(self):
        for key, step in (('ABC_AREA', 'yosys'), ('MAX_ROUTING_LAYER', 'floorplan_init'),
                          ('RTLMP_MIN_CHANNEL_SIZE', 'macro_place'), ('MACRO_ROWS_HALO_X', 'tapcell'),
                          ('GPL_PLACE_IOS', 'global_place_skip_io'), ('SLEW_MARGIN', 'resize'),
                          ('ANTENNA_BUFFER_PORTS', 'cts_build'), ('ANTENNA_BUFFER_MACRO_OUTPUTS', 'cts_build'),
                          ('ELECTRICAL_UPSIZE', 'global_route')):
            self.assertEqual(checkpoints.first_use({key: None}), {key: step})
        self.assertTrue(checkpoints.changed_hook('implementation/ANTENNA_REPAIR.tcl', {},
                                                {'ANTENNA_BUFFER_MACRO_OUTPUTS': ['*']}))
        self.assertEqual(checkpoints.latest_allowed({'ANTENNA_BUFFER_PORTS': ['*']}), 'placement')

    def test_evidence_switches_strategy_after_consecutive_failures(self):
        self.engine.attempt = 2
        self.engine.work = self.job/'attempt-02'
        verdict = dict(passed=False, antenna_sources={'markers': 4, 'ports': ['en']},
                       measured_repairs={'ANTENNA_BUFFER_PORTS': ['en']})
        self.bridge.verdict = verdict
        self.assertEqual(automatic_repair(self.bridge, None)['changes'], {'ANTENNA_BUFFER_PORTS': ['*']})
        save(self.work/'verdict.json', verdict)
        repair = automatic_repair(self.bridge, None)
        self.assertEqual(repair['changes'], {'ANTENNA_BUFFER_PORTS': ['*']})
        self.assertEqual(repair['evidence_refs'], ['attempt-01/verdict.json', 'attempt-02/verdict.json'])
        self.bridge.verdict = dict(passed=False, electrical_pass=False,
                                   electrical_checks={'max_cap': {'status': 'violations'}})
        save(self.work/'verdict.json', self.bridge.verdict)
        repair = automatic_repair(self.bridge, None)
        self.assertEqual(repair['changes'], {'GRT_CAP_MARGIN_PCT': 15})
        self.engine.max_attempts = 2
        self.assertIsNone(automatic_repair(self.bridge, None))

"""Six-project trajectory regressions, independent of the tool container."""
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from constraint_checks import constraint_admission
from diagnostics import compact_verdict, next_actions, log_tail
from electrical import electrical_diagnosis
from engine import Engine
from common import save
from unittest.mock import patch


class ConstraintAdmissionTests(unittest.TestCase):
    def check_report(self, text, netlist=''):
        with tempfile.TemporaryDirectory() as folder:
            report = Path(folder)/'nom_tt'/'checks.rpt'
            report.parent.mkdir()
            if text is not None:
                report.write_text(text)
            return constraint_admission(folder, ['nom_tt'], netlist, 'top', 'frozen.sdc')

    def test_dynamic_oe_rejected_before_pnr(self):
        report = 'check_setup -verbose -unconstrained_endpoints\nWarning: There is 1 unconstrained endpoint.\n  uio_oe[3]\n'
        result = self.check_report(report)
        self.assertFalse(result['passed'])
        self.assertIn('uio_oe[3]', result['failures'][0]['detail'])
        self.assertEqual(result['failures'][0]['corner'], 'nom_tt')

    def test_constant_output_waiver_requires_netlist_proof(self):
        report = 'check_setup -verbose -unconstrained_endpoints\nWarning: There is 1 unconstrained endpoint.\n  oe\n'
        netlist = 'module top;\noutput oe;\nLOGIC0_X1 tie (.Z(oe));\nendmodule'
        self.assertTrue(self.check_report(report, netlist)['passed'])
        self.assertFalse(self.check_report(report, netlist.replace('module top', 'module child'))['passed'])

    def test_missing_reports_and_input_delay_fail_closed(self):
        for text in (None, 'No actual checks', 'check_setup -verbose -unconstrained_endpoints\nWarning: There is 1 input port missing input delay.\n  rst_n\n'):
            with self.subTest(text=text):
                self.assertFalse(self.check_report(text)['passed'])

    def test_ideal_clock_is_not_required_to_be_propagated_at_admission(self):
        self.assertTrue(self.check_report('check_setup -verbose -unconstrained_endpoints\n')['passed'])


class DiagnosticTests(unittest.TestCase):





    def test_electrical_diagnosis_connects_reports_to_diode_loaded_nets(self):
        with tempfile.TemporaryDirectory() as folder:
            work=Path(folder)/'attempt-02'
            flow=work/'input/runs/flow'
            corner='max_ss_100C_1v60'
            report=flow/'57-openroad-stapostpnr'/corner/'checks.rpt'
            report.parent.mkdir(parents=True)
            report.write_text('max slew\nreceiver/A 1.500 2.149 -0.649 (VIOLATED)\nANTENNA_receiver_A/A 1.500 2.149 -0.649 (VIOLATED)\nmax capacitance\n')
            diode=flow/'42-odb-heuristicdiodeinsertion/1-odb-fuzzydiodeplacement/odb-fuzzydiodeplacement.log'
            diode.parent.mkdir(parents=True)
            diode.write_text('Inserted 8350 diodes.\n')
            save(flow/'resolved.json',{'RUN_ANTENNA_REPAIR':True,'RUN_POST_GRT_DESIGN_REPAIR':False})
            netlist=''' BUF_X1 driver (.Z(net369));
 INV_X1 receiver (.A(net369));
 ANTENNA_X1 ANTENNA_receiver_A (.A(net369));
 ANTENNA_X1 ANTENNA_1 (.A(net369));'''
            result=electrical_diagnosis(work,{f'design__max_slew_violation__count__corner:{corner}':2},netlist)
            self.assertEqual(result['checks'][0]['nets'],[dict(net='net369',violating_pins=2,endpoints=4,diode_loads=2)])
            self.assertEqual(result['checks'][0]['worst']['actual'],2.149)
            self.assertNotIn('repair_hypothesis',result)

    def test_verifier_process_failure_cannot_reuse_a_previous_pass(self):
        with tempfile.TemporaryDirectory() as folder:
            e=Engine.__new__(Engine)
            e.job=Path(folder).resolve()
            e.work=e.job/'attempt-01'
            e.event=lambda action, verdict: verdict
            e.functional_timeout=None
            save(e.work/'verdict.json',{'passed':True,'result_status':'PASS','acceptance_id':'stale'})
            with patch('orfs_adapter.command',return_value={'returncode':124}):
                result=e.audit()
            self.assertFalse(result['passed'])
            self.assertEqual(result['result_status'],'INCOMPLETE')
            self.assertNotEqual(result['acceptance_id'],'stale')

    def test_verifier_starts_with_controller_python_without_a_python3_alias(self):
        with tempfile.TemporaryDirectory(prefix='verification host ') as folder:
            engine = Engine.__new__(Engine)
            engine.job = Path(folder).resolve()
            engine.work = engine.job / 'attempt-01'
            engine.work.mkdir()
            engine.event = lambda action, result: result
            engine.functional_timeout = None
            with patch('orfs_adapter.command', return_value={'returncode': 124}) as execute:
                engine.audit()
            argv = execute.call_args.args[0]
            self.assertEqual(argv[0], sys.executable)
            self.assertEqual(argv[-2:], ['--work', engine.work])
            # Exercise the actual entry point and sibling imports without running a design.
            probe = subprocess.run([*argv[:-2], '--help'], cwd=folder, env={**os.environ, 'PATH': folder},
                                   capture_output=True, check=True, timeout=30)
            self.assertIn(b'--work', probe.stdout)

    def test_physical_verifier_uses_persisted_signoff_budget_and_legacy_default(self):
        with tempfile.TemporaryDirectory() as folder:
            engine=Engine.__new__(Engine)
            engine.job=Path(folder).resolve()
            engine.work=engine.job/'attempt-01'
            engine.event=lambda action,result:result
            engine.physical_only=True
            engine.timeout=60
            engine.work.mkdir()
            for manifest, expected in (({'timeout_per_stage':3600},3690), ({},900)):
                save(engine.job/'manifest.json',manifest)
                with patch('orfs_adapter.command',return_value={'returncode':124}) as execute:
                    engine.audit()
                    self.assertEqual(execute.call_args.args[2],expected)


    def test_empty_problem_list_preserves_timing_and_model_failures(self):
        result = compact_verdict(dict(passed=False, problems=[], failed_timing=['design__max_slew_violation__count__corner:max_ss'],
            rtl=dict(passed=True), gate=dict(passed=False, error='Missing official physical-cell model', failure_tail='model.log: missing fill'),
            artifacts={'nl': {'path': 'final/design.v', 'sha256': 'identity'}}))
        self.assertEqual(result['failure_count'], 2)
        self.assertEqual(result['failures'][1]['phase'], 'gate')
        self.assertIn('missing fill', result['failures'][1]['tail'])
        self.assertTrue(result['repair_hints'])
        self.assertIn('nl', result['artifact_index'])

    def test_logs_are_bounded_and_missing_files_are_safe(self):
        with tempfile.TemporaryDirectory() as folder:
            file = Path(folder)/'compile.log'
            file.write_text('x'*10000+'error')
            self.assertEqual(log_tail(file, 10), 'xxxxxerror')
            self.assertEqual(log_tail(file.with_suffix('.missing')), '')

    def test_review_is_required_before_verify_or_restart(self):
        self.assertIn('review:signoff', next_actions(3, False, True, ['plan'], set(), None))
        self.assertNotIn('verify', next_actions(3, False, True, ['plan'], set(), None))
        self.assertIn('verify', next_actions(3, False, True, ['plan'], {'signoff'}, None))
        self.assertIn('review:failure', next_actions(1, True, True, ['plan'], set(), None))
        self.assertIn('restart', next_actions(1, True, True, ['plan'], {'failure'}, None))


if __name__ == '__main__':
    unittest.main()

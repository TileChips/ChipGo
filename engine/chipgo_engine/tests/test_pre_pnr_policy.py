"""An explicit pre-PnR contract must reject missing/mismatched test evidence."""
from pathlib import Path
import sys
import unittest
import tempfile
from unittest.mock import Mock, patch
sys.path.insert(0,str(Path(__file__).resolve().parents[1]))
from functional import verify
from verification.results import simulation_summary
from engine import Engine
from common import save, sha
from functional_preview import completed_synthesis


class PrePnrPolicyTests(unittest.TestCase):
    def test_interrupted_gate_replay_requires_actual_synthesis_and_locked_inputs(self):
        with tempfile.TemporaryDirectory() as td:
            attempt=Path(td);frozen=attempt/'input'
            config=frozen/'config.json'
            save(config,{'DESIGN_NAME':'top','PNR_SDC_FILE':'dir::timing.sdc'})
            save(attempt/'input-lock.json',{'config.json':sha(config)})
            save(attempt/'synthesis-execution.json',{'returncode':0})
            mapped=attempt/'implementation/results/nangate45/top/base/1_2_yosys.v'
            mapped.parent.mkdir(parents=True)
            mapped.write_text('module top; endmodule')
            self.assertEqual(completed_synthesis(attempt),(frozen,mapped))
            mapped.unlink()
            with self.assertRaisesRegex(ValueError,'Mapped synthesis view'):completed_synthesis(attempt)
            save(config,{'PNR_SDC_FILE':'other.sdc'})
            with self.assertRaisesRegex(ValueError,'Frozen input'):completed_synthesis(attempt)

    def test_cpp_runner_cannot_hide_a_fatal_behind_a_success_marker(self):
        with tempfile.TemporaryDirectory() as td:
            bench=Path(td)/'input'
            save(bench/'config.json',{'DESIGN_NAME':'dut'})
            save(bench/'task-requirements.json',{'verificationPolicy':'pre-pnr'})
            save(bench/'verification-contract.json',{'kind':'cpp-python','pass_marker':'FUNCTIONAL_PASS'})
            def fake_cpp(bench,out,config,contract,netlist,run,execute,verdict):
                (out/'simulation.log').write_text('FATAL: mismatch\nFUNCTIONAL_PASS checks=1\n')
                verdict.update(passed=True,simulation_returncode=0)
            with patch('functional.load_benchmark_spec',return_value={}),patch('functional.oracle_identity_errors',return_value=[]),patch('functional.resource_policy',return_value={}),patch('cpp_verifier.verify_cpp',side_effect=fake_cpp):
                result=verify(bench,Path(td)/'result')
            self.assertFalse(result['passed'])
            self.assertTrue(result['simulation_error'])

    def test_direct_synthesis_call_cannot_skip_strict_rtl_failure(self):
        with tempfile.TemporaryDirectory() as td:
            engine=Engine.__new__(Engine)
            engine.work=Path(td)
            engine.failed=False
            engine.stage_index=0
            save(engine.work/'input/task-requirements.json',{'verificationPolicy':'pre-pnr'})
            engine.functional=Mock(return_value={'passed':False})
            engine.event=Mock(side_effect=lambda name,result:result)
            with patch('orfs_adapter.command') as tool:
                result=engine.stage('synthesis')
            self.assertFalse(result['passed'])
            self.assertEqual(result['failure_category'],'rtl_regression')
            tool.assert_not_called()
            engine.functional.assert_called_once()

    def test_strict_regression_does_not_inherit_legacy_diagnostic_leniency(self):
        log='FUNCTIONAL_PASS checks=3\n'
        contract={'expected_checks':4,'coverage_bins':{'overflow':1}}
        legacy=simulation_summary(log,0,'FUNCTIONAL_PASS',contract,lightweight=True)
        strict=simulation_summary(log,0,'FUNCTIONAL_PASS',contract,lightweight=False)
        self.assertTrue(legacy['passed'])
        self.assertFalse(strict['passed'])
        self.assertIn('declared_check_count_not_matched',strict['diagnostics'])
        self.assertIn('overflow',strict['coverage_evidence']['missing'])

    def test_positive_strict_receipt_requires_actual_simulation(self):
        log='COVERAGE_HIT overflow count=1\nFUNCTIONAL_PASS checks=4\n'
        contract={'expected_checks':4,'coverage_bins':{'overflow':1}}
        self.assertTrue(simulation_summary(log,0,'FUNCTIONAL_PASS',contract)['passed'])
        self.assertFalse(simulation_summary(log,1,'FUNCTIONAL_PASS',contract)['passed'])
        self.assertFalse(simulation_summary(log+'FATAL: bad output\n',0,'FUNCTIONAL_PASS',contract)['passed'])


if __name__=='__main__':unittest.main()

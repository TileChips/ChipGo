import sys
import unittest
from pathlib import Path
sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from verification.simulation_protocol import parse_simulation_checks
from verification.coverage_results import parse_coverage_bins
from acceptance_preflight import fault_detected
from verification.results import simulation_summary

class EvidenceProtocolTests(unittest.TestCase):
    def test_light_simulation_accepts_no_counts_or_coverage_and_rejects_real_failures(self):
        contract={'expected_checks':99,'coverage_bins':{'unused_statistic':99}}
        self.assertTrue(simulation_summary('FUNCTIONAL_PASS',0,'FUNCTIONAL_PASS',contract,lightweight=True)['passed'])
        self.assertTrue(simulation_summary('FUNCTIONAL_PASS checks=4',0,'FUNCTIONAL_PASS',contract,lightweight=True)['passed'])
        for text,code in [('FUNCTIONAL_FAIL\nFUNCTIONAL_PASS',0),('ERROR: arithmetic mismatch\nFUNCTIONAL_PASS',0),('ASSERT_FAIL_RESET\nFUNCTIONAL_PASS',0),('FUNCTIONAL_PASS checks=0',0),('CHECKS=2 FAILS=1\nFUNCTIONAL_PASS',0),('FUNCTIONAL_PASS',124),('test started',0)]:
            self.assertFalse(simulation_summary(text,code,'FUNCTIONAL_PASS',{},lightweight=True)['passed'],(text,code))

    def test_verilator_assertion_abort_and_unrelated_crashes(self):
        v = dict(passed=False, simulator='verilator', simulation_returncode=134)
        self.assertTrue(fault_detected(v,'%Fatal: tb.v:11: Assertion failed in TOP.tb: OUTPUT_MISMATCH','OUTPUT_MISMATCH','FUNCTIONAL_PASS'))
        self.assertTrue(fault_detected(v,'OUTPUT_MISMATCH\nFUNCTIONAL_FAIL checks=17 errors=1\n%Fatal: tb.v:11: Assertion failed in TOP.tb: ASSERTION_ABORT','OUTPUT_MISMATCH','FUNCTIONAL_PASS'))
        for log in ['OUTPUT_MISMATCH\nAborting...', '%Fatal: Assertion failed: OTHER_ERROR', '%Fatal: Assertion failed: OUTPUT_MISMATCH\nFUNCTIONAL_PASS']:
            self.assertFalse(fault_detected(v,log,'OUTPUT_MISMATCH','FUNCTIONAL_PASS'))
        self.assertFalse(fault_detected({**v,'simulation_returncode':None},'%Fatal: Assertion failed: OUTPUT_MISMATCH','OUTPUT_MISMATCH','FUNCTIONAL_PASS'))

    def test_equivalent_summaries(self):
        for text in ['FUNCTIONAL_PASS checks=37', 'CHECKS_PASSED=37 CHECKS_TOTAL=37', 'FUNCTIONAL_PASS\nCHECKS=37 FAILS=0']:
            self.assertEqual(parse_simulation_checks(text)['count'],37)
        self.assertEqual(parse_coverage_bins({'coverage_bins':{'arithmetic':3}},'COVERAGE_BIN arithmetic 3')['hits'],{'arithmetic':3})

    def test_failure_conflict_and_missing_are_not_repaired(self):
        for text in ['FUNCTIONAL_PASS checks=37\nCHECKS=37 FAILS=1', 'FUNCTIONAL_PASS checks=37\nCHECKS_PASSED=36 CHECKS_TOTAL=37', 'FUNCTIONAL_PASS checks=37\nFUNCTIONAL_PASS checks=38', 'CHECKS=37', 'WITNESS count=37']:
            self.assertIsNone(parse_simulation_checks(text)['count'],text)
        self.assertFalse(parse_coverage_bins({'coverage_bins':{'arithmetic':3}},'COVERAGE_BIN arithmetic 2')['passed'])
        self.assertFalse(parse_coverage_bins({'coverage_bins':{'arithmetic':3}},'WITNESS arithmetic')['passed'])
        with self.assertRaises(ValueError):
            parse_coverage_bins({'coverage_bins':{'arithmetic':3}},'COVERAGE_BIN arithmetic 3\nCOVERAGE_HIT arithmetic count=3')

if __name__=='__main__': unittest.main()

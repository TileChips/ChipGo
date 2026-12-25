"""D1 failure regressions. No acceptance thresholds or RTL are changed."""
import sys
import tempfile
import unittest
from pathlib import Path
sys.path.insert(0,str(Path(__file__).resolve().parents[1]))
from constraint_checks import proven_constant_endpoints
from diagnostics import classify_failure, compact_verdict
from report_summary import summarize
from engine import Engine
from timing_diagnosis import timing_diagnosis
from rtl_feedback import frontend_feedback


class D1Failures(unittest.TestCase):
    def test_physical_filler_does_not_invalidate_constant_proof(self):
        base="module top;\noutput [2:0] dbg;\nLOGIC0_X1 t (.Z(n));\nassign dbg[2] = n;\n%s\nendmodule\n"
        for pins in ('', '.VDD(vdd), .VSS(gnd)'):
            with self.subTest(pins=pins):
                self.assertEqual(proven_constant_endpoints(base%('FILLCELL_X1 f ('+pins+');'),'top'),['dbg[2]'])
        for cell in ('unknown_physical_cell f ();', 'FILLCELL_X1 f (.Z(n));', 'FILLCELL_X1 f (n);'):
            self.assertEqual(proven_constant_endpoints(base%cell,'top'),[])
        self.assertEqual(proven_constant_endpoints(base%('FILLCELL_X1 f ();\nassign n = dynamic;'),'top'),[])

    def test_constraint_coverage_is_not_a_filesystem_error(self):
        self.assertEqual(classify_failure(['unconstrained_paths:max_ss']),['constraint_coverage_failure'])
        self.assertEqual(classify_failure(['missing_artifact:nl']),['evidence_expired_or_path_error'])

    def test_tool_errors_retain_causal_messages(self):
        for text,category in [('[ERROR PPL-0024] Number of IO pins (1703) exceeds available positions (836).','io_pin_capacity'),
                              ("ERROR: Assert `!sv_mode' failed in AST import",'tool_internal_assertion')]:
            result=summarize(text)
            self.assertIn(text,result['errors'])
            self.assertIn(category,result['failure_categories'])

    def test_report_read_keeps_worst_path_and_end(self):
        with tempfile.TemporaryDirectory() as td:
            e=Engine.__new__(Engine); e.job=Path(td)
            (e.job/'min.rpt').write_text('Startpoint: rst_n\n'+'x'*24000+'\nEND')
            result=e.read_report('min.rpt')
            self.assertTrue(result['truncated'])
            self.assertTrue(result['text'].startswith('Startpoint: rst_n'))
            self.assertTrue(result['text'].endswith('END'))

    def test_removal_evidence_stops_blind_escalation_not_acceptance(self):
        with tempfile.TemporaryDirectory() as td:
            work=Path(td)
            f=work/'input/runs/flow/58-openroad-stapostpnr/max_ss/min.rpt'
            f.parent.mkdir(parents=True)
            f.write_text('Startpoint: rst_n (input port clocked by clk)\nEndpoint: reg (removal check against rising-edge clock clk)\nPath Group: asynchronous\n -0.093475 slack (VIOLATED)\n')
            diagnosis=timing_diagnosis(work)
            self.assertEqual(diagnosis['paths'][0]['check_type'],'removal')
            self.assertTrue(diagnosis['reset_release_review_required'])
            verdict=dict(passed=False,functional_pass=True,physical_pass=True,problems=[],
                         failed_timing=['timing__hold__ws__corner:max_ss'],timing_diagnosis=diagnosis)
            self.assertIsNone(frontend_feedback(None,verdict,False))
            self.assertFalse(compact_verdict(verdict)['passed'])
            self.assertTrue(compact_verdict(verdict)['repair_hints'])
            f.write_text(f.read_text().replace('removal check','hold check'))
            self.assertFalse(timing_diagnosis(work)['reset_release_review_required'])

    def test_missing_reports_are_not_claimed_analyzed(self):
        with tempfile.TemporaryDirectory() as td:
            self.assertEqual(timing_diagnosis(Path(td))['status'],'unavailable')


if __name__=='__main__': unittest.main()

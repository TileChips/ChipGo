import sys
import tempfile
import unittest
from pathlib import Path
from types import SimpleNamespace
sys.path.insert(0,str(Path(__file__).resolve().parents[1]))
from common import save, sha
from electrical import trace_sources
from rtl_feedback import frontend_feedback
from harness_bridge import Bridge


def verdict(root='rst_n'):
    return dict(passed=False,functional_pass=True,physical_pass=True,problems=[],
        failed_timing=['design__max_slew_violation__count__corner:max_ss'],
        electrical_diagnosis={'checks':[dict(metric='slew_violations',corner='max_ss',
            nets=[dict(net='n2',endpoints=159,violating_pins=92)],
            source_traces=[dict(net='n2',root_net=root,status='terminal_net',buffer_chain=[])])]})


class FeedbackTests(unittest.TestCase):
    def setUp(self):
        self.tmp=tempfile.TemporaryDirectory(); self.addCleanup(self.tmp.cleanup)
        job=Path(self.tmp.name);work=job/'attempt-02'
        self.e=SimpleNamespace(job=job,work=work,attempt=2,max_attempts=3,
            config={'VERILOG_FILES':['dir::src/*.v']})
        save(job/'manifest.json',{'admitted_config':{},'task':{'requirementHash':'frozen'}})
        rtl=work/'input/src/top.v';rtl.parent.mkdir(parents=True)
        rtl.write_text('module top(input rst_n);\n always @* if (!rst_n) q = 0;\nendmodule')
        save(work/'input-lock.json',{'src/top.v':sha(rtl)})
        save(work/'verdict.json',verdict())

    def test_buffer_trace_stops_at_logic_and_handles_cycles_ambiguity(self):
        text='''CLKBUF_X3 b0 (.A(rst_n),.Z(n1));
INV_X1 b1 (.A(n1),.ZN(n2));
AND2_X1 logic (.A(n2),.B(data),.Z(n3));
BUF_X1 a (.A(c2),.Z(c1));
BUF_X1 b (.A(c1),.Z(c2));
BUF_X1 other (.A(data),.Z(n1));'''
        self.assertEqual(trace_sources(text,['n2'])[0]['status'],'ambiguous_driver')
        text=text[:text.index('BUF_X1 other')]
        traced=trace_sources(text,['n2','n3','c1'])
        self.assertEqual(traced[0]['root_net'],'rst_n')
        self.assertEqual(len(traced[0]['buffer_chain']),2)
        self.assertEqual(traced[1]['root_net'],'n3')
        self.assertEqual(traced[1]['status'],'logic_boundary')
        self.assertEqual(traced[2]['status'],'cycle')

    def test_first_physical_trial_allowed_then_persistent_root_returns_to_rtl(self):
        self.assertIsNone(frontend_feedback(self.e,verdict(),True))
        save(self.e.job/'attempt-01/verdict.json',verdict())
        result=frontend_feedback(self.e,verdict(),True)
        self.assertEqual(result['reason'],'persistent_high_fanout_source')
        self.assertEqual(result['persistent_sources'],['rst_n'])
        self.assertEqual(result['requirement_hash'],'frozen')
        self.assertEqual(result['rtl_search_locations'][1]['line'],2)
        self.assertEqual(len(result['rtl_hashes']),1)
        self.assertIn('independent verification',result['revalidation'])

    def test_no_hypothesis_and_budget_escalate_but_failures_do_not(self):
        self.assertEqual(frontend_feedback(self.e,verdict(),False)['reason'],'no_admitted_physical_hypothesis')
        self.e.attempt=3
        self.assertEqual(frontend_feedback(self.e,verdict(),True)['reason'],'physical_attempt_budget_exhausted')
        for change in ({'passed':True},{'functional_pass':False},{'physical_pass':False},
                       {'problems':['timeout']},{'failed_timing':['missing_checks']},{'failed_timing':[]}):
            self.assertIsNone(frontend_feedback(self.e,{**verdict(),**change},False))

    def test_physical_only_preserves_remaining_repairs_and_never_authorizes_rtl(self):
        save(self.e.job/'manifest.json',{'task':{'executionPolicy':{'mode':'physical-only'}}})
        save(self.e.job/'attempt-01/verdict.json',verdict())
        self.assertIsNone(frontend_feedback(self.e,verdict(),True))
        result=frontend_feedback(self.e,verdict(),False)
        self.assertEqual(result['status'],'physical_only_scope_exhausted')
        self.assertFalse(result['rtl_edit_authorized'])
        self.assertFalse(result['proof_of_infeasibility'])
        b=Bridge();b.engine=self.e;b.verdict=verdict();b.frontend_feedback=result;b.reviewed={'failure'}
        self.e.failed=False;self.e.checkpoint=lambda:None
        self.assertEqual(b.recovery_state()['status'],'scope_blocked')
        with self.assertRaisesRegex(ValueError,'SCOPE_BLOCKED'):
            b.execute('restart',{'changes':{'FP_CORE_UTIL':25}})

    def test_configured_budget_above_three_is_respected(self):
        self.e.max_attempts=6;self.e.attempt=3
        self.assertIsNone(frontend_feedback(self.e,verdict(),True))
        self.e.attempt=6
        self.assertEqual(frontend_feedback(self.e,verdict(),True)['reason'],'physical_attempt_budget_exhausted')
        b=Bridge();b.engine=self.e;self.e.failed=True
        state=b.recovery_state()
        self.assertEqual(state['status'],'budget_exhausted')
        self.assertEqual(state['run_attempt_limit'],6)
        self.assertFalse(state['proof_of_infeasibility'])

    def test_changed_root_does_not_claim_persistence(self):
        save(self.e.job/'attempt-01/verdict.json',verdict('enable'))
        self.assertIsNone(frontend_feedback(self.e,verdict(),True))

    def test_bridge_handoff_persists_and_forbids_restart(self):
        save(self.e.job/'attempt-01/verdict.json',verdict())
        b=Bridge();b.engine=self.e;b.verdict=verdict();b.reviewed={'failure'}
        self.e.failed=False;self.e.checkpoint=lambda:None
        b.state=lambda:{'frontend_feedback':b.frontend_feedback}
        result=b.execute('advance',{'autonomous':True})
        self.assertEqual(result['next']['action'],'optimize_rtl')
        self.assertTrue(result['blocked']);self.assertFalse(result['complete'])
        self.assertTrue((self.e.work/'rtl-feedback.json').is_file())
        with self.assertRaisesRegex(ValueError,'RTL_REVISION_REQUIRED'):
            b.execute('restart',{'changes':{'FP_CORE_UTIL':25}})


if __name__=='__main__': unittest.main()

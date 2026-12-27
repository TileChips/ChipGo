"""Admission tests for the desktop's actual Harness EDA service."""
import sys
import tempfile
import unittest
import json
import time
from unittest.mock import Mock, patch
from pathlib import Path
sys.path.insert(0,str(Path(__file__).resolve().parents[1]))
from harness_bridge import Bridge

class EngineStub:
    stage_index=0
    failed=False
    attempt=1
    def __init__(self,root):
        # Mirror Engine's canonical job path. Windows runners may expose TEMP
        # through an 8.3 alias, while reviewed evidence is resolved to its long path.
        self.job=root.resolve(); self.work=self.job/'attempt-01';self.work.mkdir()
    def checkpoint(self): pass
    def event(self,action,record):return record
    def activity(self,text):pass
    def metrics(self):return {}
    def timing_evidence(self):return {'scope':'pre-pnr','source':None,'corners':{}}
    def stage(self,name):self.stage_index+=1;return {'returncode':0}
    def new_attempt(self,changes,**_):
        self.attempt+=1;self.work=self.job/'attempt-02';self.work.mkdir();self.stage_index=0;self.failed=False;return changes

class HarnessAdmission(unittest.TestCase):
    def setUp(self):
        self.temp=tempfile.TemporaryDirectory();self.b=Bridge();self.e=EngineStub(Path(self.temp.name));self.b.engine=self.e
    def tearDown(self):self.temp.cleanup()

    def test_power_error_is_reviewable_from_both_entry_points(self):
        from contextlib import nullcontext
        self.e.stage_commands = lambda phase: nullcontext()
        self.e.physical_only = True
        self.e.stage_index = 3
        self.b.reviewed.add('signoff')
        with patch('workload_power.evaluate_power',side_effect=ValueError('invalid waveform')):
            for action in ('power','verify'):
                self.e.failed = False
                result = self.b.execute(action,{})
                self.assertTrue(self.e.failed)
                self.assertFalse(result['passed'])
                self.assertEqual(self.b.stage_failure()['category'],'power_analysis_failed')
                self.assertTrue((self.e.job/result['report']).is_file())
                self.assertFalse((self.e.work/'verdict.json').exists())

    def test_verify_keeps_new_failed_verdict_after_status_io_error(self):
        from acceptance import publish_acceptance
        from common import save, sha
        self.e.stage_index = 3
        self.b.functional_ok = True
        self.b.reviewed.add('signoff')
        save(self.e.work/'power-estimate.json', {})
        gds = self.e.work/'chip.gds'
        gds.write_bytes(b'layout')
        def interrupted_audit():
            save(self.e.work/'verify-execution.json', {'returncode':1})
            publish_acceptance(self.e.job, self.e.work, {'passed':False, 'result_status':'FAIL',
                'artifacts':{'gds':{'path':gds.name, 'sha256':sha(gds)}}})
            (self.e.job/'desktop-status.json').unlink()
            raise FileNotFoundError('desktop-status.json')
        self.e.audit = interrupted_audit
        with patch.object(self.b, 'write_summary') as summary, patch('layout_preview.render_preview', return_value={'returncode':0}):
            verdict = self.b.execute('verify', {})
        summary.assert_called_once()
        self.assertIs(verdict['passed'], False)
        self.assertEqual(self.b.verdict['result_status'], 'FAIL')

    def test_lowering_memory_limit_cannot_consume_a_repair_attempt(self):
        self.e.failed=True
        self.e.physical_only=True
        self.e.max_attempts=8
        self.e.input_dir=self.e.job
        self.e.config={'SYNTH_MEMORY_MAX_BITS':802816}
        self.b.reviewed.add('failure')
        with patch('orfs_control.config_text',return_value='config.mk'), \
                patch.object(self.b,'assess_frontend_feedback',return_value=None), \
                patch('orfs_control.memory_preflight',return_value={'status':'exceeds_limit','required_bits':802816}):
            result=self.b.execute('restart',{'changes':{'SYNTH_MEMORY_MAX_BITS':4096}})
        self.assertEqual(result['failure_category'],'synthesis_memory_limit')
        self.assertEqual(self.e.attempt,1)

    def test_legacy_probe_reuse_checks_image_and_deadline(self):
        from common import IMAGE, save
        from hashlib import sha256
        self.e.physical_only=True
        self.e.config={'PLACE_DENSITY':0.5}
        self.e.timeout=3600
        save(self.e.job/'desktop-task.json',{'model_supervised':True})
        save(self.e.work/'input/task-requirements.json',{})
        digest='c'*64
        folder=sha256(json.dumps([digest,self.e.config],sort_keys=True).encode()).hexdigest()
        fixture=self.e.work/'route-probes'/folder
        receipt=fixture/'receipt.json'
        save(fixture/'fixture.json',{'config':self.e.config})
        save(receipt,{'checkpoint_sha256':digest,'image':IMAGE,'probe_deadline_seconds':600,
                      'probe_iterations':5,'receipt':receipt.relative_to(self.e.job).as_posix()})
        args={'checkpoint':{'baseline_attempt':1,'checkpoint_stage':'cts'}}
        with patch.object(self.b,'stage_failure',return_value={'category':'global_route_timeout'}), \
                patch('checkpoints.restore',return_value=digest), \
                patch('model_supervision.authorize',side_effect=ValueError('new dispatch')) as authorize:
            self.assertTrue(self.b.execute('route_probe',args)['reused'])
            authorize.assert_not_called()
            self.e.timeout=90
            with self.assertRaisesRegex(ValueError,'new dispatch'):
                self.b.execute('route_probe',args)
            self.e.timeout=3600
            with patch('orfs_control.IMAGE','other-image'), self.assertRaisesRegex(ValueError,'new dispatch'):
                self.b.execute('route_probe',args)
    def test_delivery_only_advance_refuses_physical_work_but_runs_ready_verification(self):
        with patch.object(self.b,'assess_frontend_feedback',return_value=None), patch.object(self.b,'state',return_value={}):
            with patch('harness_bridge.next_action',return_value={'action':'stage','arguments':{'name':'route'}}):
                self.assertEqual(self.b.execute('advance',{'delivery_only':True})['failure_category'],'task_cost_delivery_reserve')
                self.assertEqual(self.e.stage_index,0)
            execute=self.b.execute
            with patch('harness_bridge.next_action',return_value={'action':'verify','arguments':{}}), \
                 patch.object(self.b,'execute',side_effect=lambda action,args: {'passed':True} if action=='verify' else execute(action,args)):
                result=execute('advance',{'delivery_only':True})
                self.assertEqual(result['executed']['action'],'verify')
                self.assertTrue(result['result']['passed'])
    def test_stage_requires_plan_functional_and_route_review(self):
        with self.assertRaises(ValueError):self.b.execute('stage',{'name':'synthesis'})
        self.b.plan=['a']*5
        with self.assertRaises(ValueError):self.b.execute('stage',{'name':'synthesis'})
        self.b.functional_ok=True;self.b.execute('stage',{'name':'synthesis'})
        self.e.stage_index=2
        with self.assertRaises(ValueError):self.b.execute('stage',{'name':'signoff'})
        with self.assertRaises(ValueError):self.b.execute('verify',{})
    def test_review_requires_actual_current_attempt_evidence(self):
        self.e.stage_index=2
        (self.e.work/'route.json').write_text('{}')
        with self.assertRaises(ValueError):self.b.execute('review',{'phase':'route','findings':'x','evidence_refs':['../outside.json']})
        result=self.b.execute('review',{'phase':'route','findings':'route complete','evidence_refs':['attempt-01/route.json']})
        self.assertEqual(len(result['evidence'][0]['sha256']),64)
        self.assertIn('route',self.b.reviewed)
    def test_repair_is_failure_gated_and_invalidates_prior_pass(self):
        changes={'CORE_UTILIZATION':25}
        with self.assertRaises(ValueError):self.b.execute('restart',{'changes':changes})
        self.e.failed=True
        with self.assertRaises(ValueError):self.b.execute('restart',{'changes':changes})
        (self.e.work/'failure.json').write_text('{}')
        self.b.execute('review',{'phase':'failure','findings':'density failure','evidence_refs':['attempt-01/failure.json']})
        self.b.functional_ok=True;self.b.execute('restart',{'changes':changes})
        self.assertFalse(self.b.functional_ok);self.assertEqual(self.b.reviewed,set())
        self.e.failed=True;self.b.reviewed.add('failure')
        with self.assertRaises(ValueError):self.b.execute('restart',{'changes':changes})
        self.e.stage_index=2
        with self.assertRaises(ValueError):self.b.execute('review',{'phase':'route','findings':'old result','evidence_refs':['attempt-01/failure.json']})
    def test_verified_run_cannot_be_restarted_or_reimplemented(self):
        self.b.verdict={'passed':True}
        with self.assertRaises(ValueError):self.b.execute('restart',{'changes':{'CORE_UTILIZATION':25}})
        with self.assertRaises(ValueError):self.b.execute('stage',{'name':'synthesis'})

    def test_gate_mismatch_returns_actual_first_failure_after_review(self):
        from common import save
        self.e.failed = True
        self.b.reviewed.add('failure')
        save(self.e.work/'synthesis-admission.json', dict(passed=False, expected_checks=200,
             error='test count missing', failure_tail='FATAL: tb.v:121: expected=02 got=80\nScope: tb'))
        result = self.b.execute('advance', {'autonomous':True})
        self.assertTrue(result['blocked'])
        self.assertEqual(result['state']['stage_failure']['category'], 'mapped_gate_regression')
        self.assertIn('expected=02 got=80', result['next']['reason'])
        with self.assertRaisesRegex(ValueError, 'mapped_gate_regression'):
            self.b.execute('restart', {'changes':{'CORE_UTILIZATION':25}})


    def test_numeric_power_review_requires_analyzed_corner_evidence(self):
        self.e.stage_index=3
        (self.e.work/'signoff.json').write_text('{}')
        args=dict(phase='signoff',findings='nom_tt power 1.9116 mW',evidence_refs=['attempt-01/signoff.json'])
        with self.assertRaisesRegex(ValueError,'POWER_EVIDENCE_REQUIRED'):self.b.execute('review',args)
        (self.e.work/'power-estimate.json').write_text(json.dumps({'status':'estimated','corner':'max_ff_n40C_1v95','corners':[{'corner':'max_ff_n40C_1v95','total_w':.00191162}]}))
        with self.assertRaisesRegex(ValueError,'POWER_CORNER_REQUIRED'):self.b.execute('review',args)
        args['findings']='max_ff_n40C_1v95 power 1.9116 mW'
        self.assertEqual(self.b.execute('review',args)['analysis_evidence']['power']['corner'],'max_ff_n40C_1v95')

    def test_inactive_repair_knob_is_rejected_before_new_attempt(self):
        self.e.failed=True
        self.b.reviewed.add('failure')
        with self.assertRaisesRegex(ValueError,'UNSUPPORTED_IMPLEMENTATION_PARAMETER'):
            self.b.execute('restart',{'changes':{'FP_IO_MIN_DISTANCE':1.36}})
        self.assertEqual(self.e.attempt,1)
        with self.assertRaisesRegex(ValueError,'READMISSION_REQUIRED'):
            self.b.execute('restart',{'changes':{'VERILOG_FILES':['replacement.v']}})
        self.assertEqual(self.e.attempt,1)
        self.b.execute('restart',{'changes':{'PLACE_DENSITY':.55}})
        self.assertEqual(self.e.attempt,2)

    def test_close_preserves_unknown_pass_and_fail_without_inventing_failure(self):
        self.e.benchmark='fixture';self.e.started=time.time()
        self.e.stopped=Mock();self.e.watcher=Mock();self.e.write_status=Mock()
        (self.e.job/'manifest.json').write_text('{"scenario":"fixed"}')
        for verdict in (None,{'passed':True,'functional_pass':True},{'passed':False,'functional_pass':False}):
            self.b.verdict=verdict
            self.e.release_worker=Mock()
            with patch('harness_bridge.cleanup'),patch('harness_bridge.RUNTIME',self.e.job/'runtime'):
                self.b.close()
            self.e.release_worker.assert_called_once_with()
            result=json.loads((self.e.job/'summary.json').read_text())
            self.assertEqual(result['passed'],None if verdict is None else verdict['passed'])
            self.assertEqual(result['functional_pass'],None if verdict is None else verdict['functional_pass'])
            self.assertIsNone(result['error'])
            self.assertEqual(self.e.ui_state,'closed' if verdict is None else 'passed' if verdict['passed'] else 'failed')

if __name__=='__main__':unittest.main()

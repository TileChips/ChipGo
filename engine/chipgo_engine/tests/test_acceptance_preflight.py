import sys
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch
sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from common import save, sha, read
from acceptance_preflight import qualify, receipt_valid
from engine import Engine


class AcceptancePreflightTests(unittest.TestCase):
    def test_agent_candidate_cannot_replace_assertions_to_fake_fault_detection(self):
        with tempfile.TemporaryDirectory() as td:
            root=Path(td);inp=self.fixture(root)
            task=read(inp/'task-requirements.json');task['acceptanceSource']='specification-reference';save(inp/'task-requirements.json',task)
            with patch('reference_model.qualify_model',return_value={'passed':True}),patch('acceptance_preflight.verify',side_effect=self.verifier()):
                result=qualify(inp,root/'out')
            self.assertFalse(result['ready'])
            self.assertIn('NEGATIVE_CONTROL_REQUIRES_DUT_FORCE',str(result['blockers']))

    def test_bad_vector_hash_stops_before_any_simulator(self):
        with tempfile.TemporaryDirectory() as td:
            root=Path(td);inp=self.fixture(root)
            c=read(inp/'verification-contract.json');c['test_vector_hash']='0'*64;save(inp/'verification-contract.json',c)
            with patch('acceptance_preflight.verify') as simulator:
                result=qualify(inp,root/'out')
                self.assertFalse(result['ready']);simulator.assert_not_called()
                self.assertIn('ORACLE_IDENTITY_INVALID',str(result['blockers']))

    def fixture(self, root):
        inp=root/'input';ref=inp/'_acceptance';ref.mkdir(parents=True)
        (inp/'core.v').write_text('original design')
        (ref/'tb.v').write_text('GOOD_DRIVER')
        c=dict(testbench='_acceptance/tb.v',design_name='core',top='tb',expected_checks=3,pass_marker='FUNCTIONAL_PASS',coverage_bins={'signed':1},scope='digital macro')
        save(ref/'acceptance.json',{**c,'testbench':'tb.v'})
        save(ref/'preflight.json',dict(negative_controls=[dict(id='flip-output',failure_marker='OUTPUT_MISMATCH',edits=[dict(file='tb.v',find='GOOD_DRIVER',replace='FAULT_DRIVER')])]))
        save(inp/'config.json',dict(DESIGN_NAME='core'))
        save(inp/'acceptance-contract.json',c)
        save(inp/'verification-contract.json',c)
        save(inp/'task-requirements.json',dict(acceptanceSource='maintainer',acceptancePreflightRequired=True,acceptanceAssets={p.name:sha(p) for p in ref.iterdir()},requirements={'definition':dict(functionalSpec='signed counter',interfaceSpec='clk/reset/result',period=20)}))
        return inp

    def verifier(self, mode='detected'):
        def run(inp,out,**kwargs):
            out.mkdir(parents=True)
            fault=(inp/'_acceptance/tb.v').read_text()=='FAULT_DRIVER'
            positive=dict(passed=True,observed_checks=3,coverage_evidence={'passed':True},simulation_returncode=0)
            if not fault:
                return {**positive,'coverage_evidence':{'passed':mode!='coverage-missing'}}
            (out/'simulation.log').write_text('FUNCTIONAL_PASS' if mode=='survived' else 'OUTPUT_MISMATCH')
            return dict(passed=mode=='survived',simulation_returncode=None if mode=='compile-failed' else 124 if mode=='timeout' else 1)
        return run

    def test_positive_and_killed_fault_required_and_inputs_unchanged(self):
        for mode in ['detected','survived','compile-failed','timeout','coverage-missing']:
            with self.subTest(mode=mode),tempfile.TemporaryDirectory() as td:
                root=Path(td);inp=self.fixture(root);before={str(p.relative_to(inp)):sha(p) for p in inp.rglob('*') if p.is_file()}
                with patch('acceptance_preflight.verify',side_effect=self.verifier(mode)):
                    v=qualify(inp,root/'out')
                self.assertEqual(v['ready'],mode=='detected')
                self.assertEqual(before,{str(p.relative_to(inp)):sha(p) for p in inp.rglob('*') if p.is_file()})
                if v['ready']:
                    self.assertTrue(receipt_valid(inp,v))
                    (inp/'core.v').write_text('changed implementation')
                    self.assertFalse(receipt_valid(inp,v))

    def test_unknown_and_corrupt_references_never_launch_simulator(self):
        for mode in ['unknown','corrupt','missing-contract']:
            with self.subTest(mode=mode),tempfile.TemporaryDirectory() as td:
                root=Path(td);inp=self.fixture(root)
                if mode=='corrupt':(inp/'_acceptance/tb.v').write_text('tampered')
                else:
                    task=read(inp/'task-requirements.json')
                    if mode=='unknown':task['acceptanceSource']='self-test-only'
                    else:task['requirements']['definition']['interfaceSpec']=''
                    save(inp/'task-requirements.json',task)
                with patch('acceptance_preflight.verify') as simulator:
                    self.assertFalse(qualify(inp,root/'out')['ready']);simulator.assert_not_called()

    def test_synthesis_reaches_tool_without_acceptance_receipt(self):
        with tempfile.TemporaryDirectory() as td:
            root=Path(td);self.fixture(root)
            e=Engine.__new__(Engine);e.work=root;e.job=root;e.attempt=1;e.stage_index=0;e.failed=False;e.timeout=60;e.functional_timeout=None;e.physical_only=True;e.physical_stage_index=0;e.config={}
            with patch('acceptance_preflight.qualify') as qualify_mock, patch('orfs_flow.run_stage',side_effect=RuntimeError('tool reached')) as command:
                with self.assertRaisesRegex(RuntimeError,'tool reached'):e.stage('synthesis')
                command.assert_called_once();qualify_mock.assert_not_called()

    def test_deferred_verification_is_pending_not_a_fake_pass(self):
        from workflow import next_action
        with tempfile.TemporaryDirectory() as td:
            root=Path(td);self.fixture(root)
            save(root/'input/task-requirements.json',{'verificationPolicy':'post-route'})
            e=Engine.__new__(Engine);e.work=root;e.event=lambda name,result:result
            with patch('functional.verify') as run:
                result=e.functional();run.assert_not_called()
            self.assertIsNone(result['passed']);self.assertTrue(result['deferred'])
            action=next_action({'plan':['x']*5,'functional_pass':None,'functional_deferred':True,'stage_index':0})
            self.assertEqual(action['arguments']['name'],'synthesis')

    def test_actual_functional_failure_cannot_reach_synthesis(self):
        with tempfile.TemporaryDirectory() as td:
            root=Path(td);self.fixture(root)
            save(root/'input/task-requirements.json',{'verificationPolicy':'rtl-simulation-before-synthesis'})
            e=Engine.__new__(Engine);e.work=root;e.stage_index=0;e.failed=False;e.event=lambda name,result:result
            e.functional=lambda:dict(passed=False,error='assertion mismatch')
            with patch('orfs_adapter.command') as tool:
                result=e.stage('synthesis');tool.assert_not_called()
            self.assertFalse(result['passed']);self.assertEqual(result['failure_category'],'rtl_regression')

    def test_negative_control_cannot_edit_design(self):
        with tempfile.TemporaryDirectory() as td:
            root=Path(td);inp=self.fixture(root)
            controls=read(inp/'_acceptance/preflight.json');controls['negative_controls'][0]['edits'][0]['file']='../core.v'
            save(inp/'_acceptance/preflight.json',controls)
            t=read(inp/'task-requirements.json');t['acceptanceAssets']['preflight.json']=sha(inp/'_acceptance/preflight.json');save(inp/'task-requirements.json',t)
            with patch('acceptance_preflight.verify',side_effect=self.verifier()):
                self.assertFalse(qualify(inp,root/'out')['ready'])
            self.assertEqual((inp/'core.v').read_text(),'original design')

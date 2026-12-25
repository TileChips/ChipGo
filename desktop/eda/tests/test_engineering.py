"""Regressions for failures observed in the real TestDesign trajectory."""
import sys
import tempfile
import unittest
from subprocess import CompletedProcess
from pathlib import Path
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from engineering import physical_contract_check, verification_scope
from orfs_review import placement_admission, review_power_evidence
from acceptance import publish_acceptance
from common import save, read, sha
from power import collect
from coverage_evidence import coverage_evidence
from workflow import next_action
from orfs_review import review_metric_evidence


class EngineeringTests(unittest.TestCase):
    def test_duplicate_coverage_cannot_leave_a_prior_pass_flag_set(self):
        from functional import verify
        with tempfile.TemporaryDirectory() as td:
            inp=Path(td)/'input'; inp.mkdir()
            save(inp/'config.json',{'DESIGN_NAME':'chip','VERILOG_FILES':[]})
            (inp/'tb.v').write_text('module tb; endmodule')
            save(inp/'verification-contract.json',{'testbench':'tb.v','top':'tb','scope':'test','pass_marker':'FUNCTIONAL_PASS','coverage_bins':{'x':1}})
            output='COVERAGE_HIT x count=1\nCOVERAGE_HIT x count=1\nFUNCTIONAL_PASS checks=1\n'
            with patch('functional.command',return_value={'returncode':0}),patch('functional.subprocess.run',return_value=CompletedProcess([],0,output,'')):
                v=verify(inp,Path(td)/'out')
            self.assertFalse(v['passed'])
            self.assertIn('Duplicate coverage witness',v['error'])

    def test_required_coverage_requires_real_hits_on_both_simulators(self):
        c={'coverage_bins':{'saturation127':1}}
        missing=coverage_evidence(c,'FUNCTIONAL_PASS checks=22\n')
        hit=coverage_evidence(c,'COVERAGE_HIT saturation127 count=32\n')
        self.assertFalse(missing['passed'])
        self.assertTrue(hit['passed'])
        task={'acceptanceSource':'maintainer'}
        passed={'passed':True,'coverage_evidence':hit}
        self.assertFalse(verification_scope(c,task,passed,{'passed':True,'coverage_evidence':missing})['coverage_measured'])
        self.assertFalse(verification_scope(c,task,passed,{**passed,'passed':False})['coverage_measured'])
        self.assertEqual(verification_scope(c,task,passed,passed)['effective_coverage']['covered'],['saturation127'])
        self.assertFalse(verification_scope(c,{'acceptanceSource':'self-test-only'},passed,passed)['coverage_measured'])

    def test_state_driven_advance_inserts_plan_and_does_not_retry_failures(self):
        self.assertEqual(next_action({})['action'],'plan')
        state=dict(plan=['fixed plan'],functional_pass=True,stage_index=2,reviewed=[])
        self.assertEqual(next_action(state)['arguments']['phase'],'route')
        self.assertEqual(next_action({**state,'reviewed':['route']})['arguments']['name'],'signoff')
        self.assertEqual(next_action({**state,'failed':True})['arguments']['phase'],'failure')
        self.assertTrue(next_action({**state,'failed':True,'reviewed':['failure']})['blocked'])
        self.assertIsNone(next_action({'current_verdict':{'passed':True}}))

    def test_review_rejects_wrong_area_and_unverified_percentage(self):
        m={'design__instance__area':43641.9,'timing__setup__ws__corner:ss':3.372}
        review_metric_evidence(m,'Area 43641.9 um2; setup 3.372 ns',{'area_um2':43641.9})
        with self.assertRaisesRegex(ValueError,'METRIC_VALUE_MISMATCH'):
            review_metric_evidence(m,'面积 43050 μm²')
        with self.assertRaisesRegex(ValueError,'CROSS_RUN_CLAIM_REQUIRES_COMPARE'):
            review_metric_evidence(m,'面积增加 +0.9%')

    def test_review_validates_named_timing_corner_and_accepts_density_percent(self):
        m={'timing__setup__ws__corner:nom_tt_025C_1v80':30.9778,'timing__setup__ws__corner:max_ss_100C_1v60':-4.245436}
        facts=review_metric_evidence(m,'nom_tt_025C_1v80 setup 30.9778 ns。目标密度 45%',
            {'timing_corner':'nom_tt_025C_1v80','setup_ns':30.9778,'target_density_pct':45}, {'PL_TARGET_DENSITY_PCT':45})
        self.assertEqual(facts['setup_ns'],-4.245436)
        review_metric_evidence(m,'setup 30.9778 ns',{'timing_corner':'nom_tt_025C_1v80','setup_ns':30.9778})
        with self.assertRaisesRegex(ValueError,'METRIC_VALUE_MISMATCH'):
            review_metric_evidence(m,'setup 30.9778 ns')
        with self.assertRaisesRegex(ValueError,'METRIC_CORNER_NOT_AVAILABLE'):
            review_metric_evidence(m,'min_ss_100C_1v60 setup 30.9778 ns')
    def test_density_failure_is_detected_before_any_route_process(self):
        config = dict(FP_CORE_UTIL=45, PL_TARGET_DENSITY_PCT=40)
        check = placement_admission(config, {'design__core__area':80547.3, 'design__instance__area':37891.3})
        self.assertFalse(check['ready'])
        self.assertAlmostEqual(check['occupancy_pct'], 47.0423, places=3)
        self.assertTrue(placement_admission({**config, 'PL_TARGET_DENSITY_PCT':50})['ready'])

    def test_die_contract_is_independently_checked_against_gds_geometry(self):
        definition={'physical':{'die_area_um':[0,0,281.22,291.94]}}
        layout={'bbox':'(0,0;281220,291940)','dbu':.001}
        self.assertEqual(physical_contract_check({},definition,layout)[0], [])
        layout['bbox']='(0,0;295835,306555)'
        self.assertEqual(physical_contract_check({},definition,layout)[0], ['physical_boundary_mismatch'])
        self.assertFalse(physical_contract_check({},None,layout)[1]['integration_boundary_verified'])

    def test_check_count_never_turns_into_exhaustive_coverage(self):
        result=verification_scope({'expected_checks':22}, {'acceptanceSource':'self-test-only'}, {'observed_checks':22},{'observed_checks':22})
        self.assertTrue(result['independent_process'])
        self.assertFalse(result['independent_oracle'])
        self.assertFalse(result['coverage_measured'])
        self.assertIn('No formal equivalence proof',result['limitations'])

    def test_worst_power_mislabeled_as_nominal_corner_is_rejected_in_either_language(self):
        power={'status':'estimated','corners':[{'corner':'nom_tt_025C_1v80','total_w':.001626838},{'corner':'max_ff_n40C_1v95','total_w':.00191162}]}
        for text in ('nom_tt_025C_1v80 power 1.9116 mW','nom_tt_025C_1v80 功耗 1.9116 mW'):
            with self.assertRaisesRegex(ValueError,'POWER_VALUE_MISMATCH'): review_power_evidence(power,text)
        review_power_evidence(power,'max_ff_n40C_1v95 功耗 1.9116 mW; nom_tt_025C_1v80 power 1.6268 mW')
        review_power_evidence(power,'max_ff_n40C_1v95 power 1.9116 mW, nom_tt_025C_1v80 power 1.6268 mW')

    def test_power_corner_after_amount_does_not_bind_to_an_earlier_timing_corner(self):
        power={'status':'estimated','corners':[{'corner':'min_ff_n40C_1v95','total_w':.001779636},{'corner':'max_ff_n40C_1v95','total_w':.001821723,'internal_w':.00123227,'switching_w':.0005894082,'leakage_w':4.408483e-8}]}
        for text in ('Worst hold at min_ff_n40C_1v95. Power total 1.8217 mW at max_ff_n40C_1v95 (internal 1.2323 mW, switching .5894 mW, leakage 44.1 nW).',
                     '最差 hold 为 min_ff_n40C_1v95。功耗 1.8217 mW 对应 max_ff_n40C_1v95'):
            review_power_evidence(power,text)
        with self.assertRaisesRegex(ValueError,'POWER_VALUE_MISMATCH'):
            review_power_evidence(power,'Power 1.8217 mW at min_ff_n40C_1v95; max_ff_n40C_1v95 was also analyzed')

    def test_power_groups_are_cited_against_their_own_corner_and_component(self):
        power={'status':'estimated','corners':[{'corner':'max_ff_n40C_1v95','total_w':.001821723,'groups':{'clock':{'total_w':.000769266,'switching_w':.0004130684},'sequential':{'total_w':.0007817763}}}]}
        review_power_evidence(power,'max_ff_n40C_1v95 clock group is 0.000769266 W, sequential group 0.0007817763 W')
        review_power_evidence(power,'max_ff_n40C_1v95 时钟组功耗为 0.7693 mW；时序组功耗为 0.7818 mW')
        review_power_evidence(power,'max_ff_n40C_1v95 clock group switching 0.4130684 mW')
        for text in ('max_ff_n40C_1v95 clock group 1.821723 mW','max_ff_n40C_1v95 clock group 0.7817763 mW'):
            with self.assertRaisesRegex(ValueError,'POWER_VALUE_MISMATCH'):review_power_evidence(power,text)

    def test_field_style_power_and_fractional_notation_cannot_bypass_corner_checks(self):
        power={'status':'estimated','corners':[{'corner':'max_ff_n40C_1v95','total_w':.001821723,'switching_w':.0005894082}]}
        review_power_evidence(power,'max_ff_n40C_1v95 total_w: 0.001821723; switching .5894082 mW')
        for text in ('max_ff_n40C_1v95 total_w: 0.002000000', 'max_ff_n40C_1v95 switching .9 mW', 'max_ff_n40C_1v95 switching_w=0.001821723','max_ff_n40C_1v95 total 0 W'):
            with self.assertRaisesRegex(ValueError,'POWER_VALUE_MISMATCH'):review_power_evidence(power,text)

    def test_power_report_exposes_groups_and_job_relative_read_references(self):
        with tempfile.TemporaryDirectory() as td:
            work=Path(td)/'attempt-01'; folder=work/'power-analysis'; corner=folder/'max_ff_n40C_1v95'; corner.mkdir(parents=True)
            save(folder/'config.json',{'STA_CORNERS':['max_ff_n40C_1v95']});save(work/'input/config.json',{'CLOCK_PERIOD':20})
            report=corner/'power.rpt';report.write_text('Power (Watts)\nClock 0.0004 0.0001 0 0.0005 50.0%\nSequential 0.0004 0.0001 0 0.0005 50.0%\nTotal 0.0008 0.0002 0 0.001 100.0%\n')
            result=collect(work,folder)
            self.assertEqual(result['corners'][0]['groups']['clock']['total_w'],.0005)
            self.assertEqual(result['evidence_refs'][0],{'path':'attempt-01/power-analysis/max_ff_n40C_1v95/power.rpt','sha256':sha(report)})
            review_power_evidence(result,'max_ff_n40C_1v95 clock group 0.5 mW')
            report.write_text('Power (Watts)\nClock 0.0004 0.0001 0 0.0007 50.0%\nTotal 0.0008 0.0002 0 0.001 100.0%\n')
            with self.assertRaisesRegex(ValueError,'Invalid power group'):collect(work,folder)

    def repair_fixture(self, job):
        work=job/'attempt-02'; work.mkdir()
        save(job/'repair-attempts.json',[{'attempt':2,'reacceptance':{'status':'pending'}}])
        save(work/'input/config.json',{'PL_TARGET_DENSITY_PCT':50})
        save(work/'input-lock.json',{'config.json':sha(work/'input/config.json')})
        for name in ('rtl-functional/verdict.json','synthesis-admission.json'):
            save(work/name,{'passed':True})
        for stage in ('synthesis','route','signoff'):
            execution=work/(stage+'-execution.json'); save(execution,{'returncode':0})
            if stage!='synthesis': save(work/('harness-review-'+stage+'.json'),{'attempt':2,'evidence':[{'path':str(execution.relative_to(job)),'sha256':sha(execution)}]})
        return work

    def test_repair_acceptance_closes_and_reverification_failure_reopens_it(self):
        with tempfile.TemporaryDirectory() as td:
            job=Path(td).resolve(); work=self.repair_fixture(job)
            verdict=dict(passed=True,result_status='PASS',functional_pass=True,physical_pass=True,timing_pass=True,
                         agent_process_quality={'score':.5,'base_score':1,'failed_repair_penalty':.5})
            published=publish_acceptance(job,work,verdict)
            repair=read(job/'repair-attempts.json')[0]['reacceptance']
            self.assertEqual(repair['status'],'passed')
            self.assertEqual(repair['acceptance_id'],published['acceptance_id'])
            self.assertEqual(published['agent_process_quality']['score'],1)
            self.assertNotIn('failed_repair_penalty',published['agent_process_quality'])
            failed=publish_acceptance(job,work,{**published,'passed':False,'result_status':'FAIL','verifier_exit':1})
            self.assertEqual(read(job/'repair-attempts.json')[0]['reacceptance']['status'],'failed')
            self.assertEqual(failed['agent_process_quality']['score'],.5)

    def test_stale_or_incomplete_repair_evidence_cannot_close_from_pass_text(self):
        for tamper in ('input','review','stage'):
            with self.subTest(tamper=tamper), tempfile.TemporaryDirectory() as td:
                job=Path(td).resolve(); work=self.repair_fixture(job)
                target={'input':'input/config.json','review':'harness-review-route.json','stage':'signoff-execution.json'}[tamper]
                save(work/target, {})
                publish_acceptance(job,work,dict(passed=True,functional_pass=True,physical_pass=True,timing_pass=True))
                self.assertEqual(read(job/'repair-attempts.json')[0]['reacceptance']['status'],'pending')


if __name__=='__main__': unittest.main()

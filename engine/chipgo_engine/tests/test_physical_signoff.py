import tempfile
from contextlib import nullcontext
from pathlib import Path
from types import SimpleNamespace
import unittest
from unittest.mock import Mock, patch

from common import save, sha
from physical_flow import metric_index, select_metrics
from workflow import next_action


class PhysicalSignoff(unittest.TestCase):

    def test_reverification_after_runtime_recovery_preserves_real_violations(self):
        from physical_checks import repeated_verification
        with tempfile.TemporaryDirectory() as tmp, patch('physical_checks.verifier_identity',return_value='pinned'):
            work=Path(tmp)
            check={'status':'tool_unavailable','tool':'pinned_klayout'}
            verdict={'passed':False,'verifier_identity':'pinned','physical_timeout_seconds':90,
                     'physical_checks':{'lvs_compare':check}}
            save(work/'verdict.json',verdict)
            with patch('klayout_runtime.command',side_effect=ValueError('missing library')):
                self.assertTrue(repeated_verification(work,90))
            with patch('klayout_runtime.command',return_value=['klayout']):
                self.assertFalse(repeated_verification(work,90))
                check['status']='violations'
                save(work/'verdict.json',verdict)
                self.assertTrue(repeated_verification(work,90))

    def test_abstract_lef_export_binds_the_final_odb_and_reuses_valid_output(self):
        from orfs_flow import export_lef, verified_lef
        with tempfile.TemporaryDirectory() as tmp:
            work=Path(tmp)
            odb=work/'input/runs/flow/final/odb/chip.odb'
            odb.parent.mkdir(parents=True)
            odb.write_bytes(b'final database')
            entry={'path':odb.relative_to(work).as_posix(),'sha256':sha(odb)}
            def openroad(argv, log, timeout):
                self.assertIn(f'{odb}:/chipgo-final.odb:ro',argv)
                out=next(work.glob('lef-export-*'))/'macro.lef'
                out.write_text('MACRO chip\n  PIN clk\n  END clk\nEND chip\nEND LIBRARY\n')
                return {'returncode':0}
            with patch('orfs_flow.docker',return_value=['docker','run','--entrypoint']), \
                    patch('orfs_flow.command',side_effect=openroad) as execute:
                artifact=export_lef(work,'chip',entry,120)
                self.assertEqual(export_lef(work,'chip',entry,120),artifact)
                execute.assert_called_once()
                (work/artifact['path']).write_text('broken')
                with self.assertRaisesRegex(ValueError,'does not match'):
                    verified_lef(work,'chip',entry)
                odb.write_bytes(b'changed database')
                with self.assertRaisesRegex(ValueError,'export input hash'):
                    export_lef(work,'chip',entry,120)

    def test_delivery_metrics_preserve_historical_schema_and_missing_electrical_checks(self):
        from orfs_flow import read_flow_metrics, output_path
        with tempfile.TemporaryDirectory() as tmp:
            work=Path(tmp)
            config={'DESIGN_NAME':'chip','CLOCK_PERIOD':20}
            logs=output_path(work,config,'logs')
            save(logs/'5_2_route.json',{'detailedroute__route__drc_errors':0,
                'detailedroute__antenna__violating__nets':0,'detailedroute__route__wirelength':42})
            save(logs/'6_report.json',{'finish__timing__setup__ws':1,'finish__timing__hold__ws':.1,
                'finish__design__instance__count__stdcell':12,'finish__timing__drv__max_slew':0,
                'finish__timing__drv__max_fanout':0,'finish__timing__drv__max_fanout_limit':0})
            metrics,_=read_flow_metrics(work,config,final=True)
            schema2,_=read_flow_metrics(work,config,final=True,schema=2)
            legacy,_=read_flow_metrics(work,config,final=True,schema=1)
            self.assertEqual(metrics['route__drc_errors'],legacy['route__drc_errors'])
            self.assertEqual(metrics['antenna__violating__nets'],0)
            self.assertEqual(metrics['design__instance__count'],12)
            self.assertEqual(metrics['timing__drv__max_slew'],0)
            self.assertEqual(metrics['timing__drv__max_fanout'],0)
            self.assertIsNone(schema2['timing__drv__max_fanout'])
            self.assertNotIn('antenna__violating__nets',legacy)
            self.assertNotIn('timing__drv__max_slew',legacy)

    def test_reviewed_cts_buffer_failure_gets_a_bounded_same_contract_retry(self):
        from harness_bridge import Bridge
        from orfs_flow import cts_repair_failure
        signature='[WARNING RSZ-0066] Unable to repair all hold violations.\n[ERROR RSZ-0060] Max buffer count reached.\nError: cts.tcl, 83 RSZ-0060'
        self.assertTrue(cts_repair_failure('route',signature))
        self.assertFalse(cts_repair_failure('placement',signature))
        self.assertFalse(cts_repair_failure('route','RSZ-0060\nError: grt.tcl'))
        with tempfile.TemporaryDirectory() as tmp:
            bridge=Bridge()
            bridge.engine=SimpleNamespace(work=Path(tmp),physical_only=True,attempt=1,max_attempts=3,config={})
            failure={'category':'cts_hold_buffer_budget','report':'attempt-01/route-execution.json'}
            recovery=bridge.automatic_repair(failure)
            state=dict(failed=True,stage_failure={**failure,'error':'CTS'},automatic_repair=recovery,reviewed=['failure'])
            self.assertEqual(next_action(state)['arguments']['changes'],{'CTS_REPAIR_MAX_BUFFER_PERCENT':50})
            bridge.engine.config['CTS_REPAIR_MAX_BUFFER_PERCENT']=50
            self.assertEqual(bridge.automatic_repair(failure)['changes'],{'CTS_REPAIR_MAX_BUFFER_PERCENT':80})
            bridge.engine.attempt=3
            self.assertIsNone(bridge.automatic_repair(failure))
            bridge.engine.attempt=2
            save(Path(tmp)/'input/task-requirements.json',{'executionPolicy':{'physical_locks':{'CTS_REPAIR_MAX_BUFFER_PERCENT':50}}})
            self.assertIsNone(bridge.automatic_repair(failure))
            bridge.engine.job=Path(tmp).parent
            bridge.verdict=dict(physical_pass=True,timing_pass=False,
                                metrics={'timing__setup__ws':15.3,'timing__hold__ws':-.00115})
            self.assertEqual(bridge.automatic_repair(None)['changes'],{'HOLD_SLACK_MARGIN':.02})
            bridge.verdict['physical_pass']=False
            self.assertEqual(bridge.automatic_repair(None)['changes'],{'HOLD_SLACK_MARGIN':.02})

    def test_antenna_only_drc_repair_respects_frozen_geometry_and_does_not_repeat(self):
        from harness_bridge import Bridge
        with tempfile.TemporaryDirectory() as tmp:
            job=Path(tmp)
            work=job/'attempt-01'
            bridge=Bridge()
            bridge.engine=SimpleNamespace(job=job,work=work,physical_only=True,attempt=1,max_attempts=3,config={})
            bridge.verdict=dict(passed=False,failed_physical=['route_or_klayout_drc'],timing_pass=True,lvs_pass=True,
                                metrics={'route__drc_errors':0},
                                layout_verification={'violations':7,'categories':{'METAL4_ANTENNA':4,'METAL5_ANTENNA':2,'METAL6_ANTENNA':1}})
            repair=bridge.automatic_repair(None)
            state=dict(current_verdict=bridge.verdict,reviewed=['failure'],automatic_repair=repair)
            self.assertEqual(next_action(state)['action'],'restart')
            self.assertEqual(repair['evidence_refs'],['attempt-01/verdict.json'])
            self.assertEqual(repair['changes']['HOLD_SLACK_MARGIN'],.02)
            bridge.verdict.update(lvs_pass=None,problems=['lvs_compare: timeout'])
            self.assertEqual(bridge.automatic_repair(None),repair)
            save(work/'input/task-requirements.json',{'executionPolicy':{'physical_locks':{'CORE_MARGIN':4}}})
            self.assertIsNone(bridge.automatic_repair(None))
            (work/'input/task-requirements.json').unlink()
            bridge.verdict['layout_verification']['categories']['METAL6_ANTENNA']=0
            self.assertIsNone(bridge.automatic_repair(None))
            bridge.verdict['layout_verification']['categories']['METAL6_ANTENNA']=1
            save(job/'attempt-02/input/config.json',repair['changes'])
            self.assertIsNone(bridge.automatic_repair(None))

    def test_next_action_has_no_functional_gate_and_tracks_subphases(self):
        state=dict(verificationPolicy='physical-signoff',plan=['planned'],functional_pass=None,
                   stage_index=1,physical_stage_index=1,reviewed=[])
        self.assertEqual(next_action(state)['arguments']['name'],'floorplan')
        state.update(stage_index=2,physical_stage_index=4,reviewed=['route'])
        self.assertEqual(next_action(state)['arguments']['name'],'extracted_sta')
        state['physical_stage_index']=5
        self.assertEqual(next_action(state)['arguments']['name'],'signoff')
        legacy={**state,'verificationPolicy':'pre-pnr'}
        self.assertEqual(next_action(legacy)['action'],'functional')

    def test_physical_verifier_fails_missing_evidence_without_starting_simulation(self):
        from verify import audit
        from common import IMAGE,PINS
        with tempfile.TemporaryDirectory() as tmp:
            job=Path(tmp); work=job/'attempt-01'
            config=dict(DESIGN_NAME='chip',CLOCK_PORT='clk',CLOCK_PERIOD=20,VERILOG_FILES=['dir::chip.v'],
                        PNR_SDC_FILE='dir::constraints.sdc',SIGNOFF_SDC_FILE='dir::constraints.sdc')
            save(work/'input/config.json',config)
            save(work/'input/implementation-policy.json',{'verificationPolicy':'physical-signoff'})
            save(work/'input-lock.json',{'config.json':sha(work/'input/config.json')})
            save(job/'manifest.json',{'project_design':True,'inputs':{},'admitted_config':config,'image':IMAGE,'pins':PINS})
            with patch('verify.simulate',side_effect=AssertionError('Simulator launched')):
                verdict=audit(work)
            self.assertIsNone(verdict['functional_pass'])
            self.assertFalse(verdict['passed'])
            self.assertTrue(any('physical-evidence.json' in item for item in verdict['problems']))
            self.assertEqual(verdict['verification_policy'],'physical-signoff')

    def test_required_vector_power_does_not_accept_a_cached_vectorless_report(self):
        from harness_bridge import Bridge
        with tempfile.TemporaryDirectory() as tmp:
            work = Path(tmp)
            save(work/'input/power-policy.json', {'method':'gate_vcd'})
            save(work/'power-estimate.json', {'measurement_type':'vectorless'})
            bridge = Bridge()
            bridge.reviewed.add('signoff')
            bridge.engine = SimpleNamespace(
                job=work, work=work, config={'DESIGN_NAME':'chip'},
                physical_only=True, failed=False, stage_index=3,
                checkpoint=Mock(), activity=Mock(), stage_commands=lambda _: nullcontext(), audit=Mock(),
                event=lambda action,result:result,
            )
            result = bridge.execute('verify', {})
            self.assertEqual(result['failure_category'],'power_analysis_failed')
            self.assertIn('Missing tests/power/tb.sv',result['error'])
            self.assertTrue(bridge.engine.failed)
            bridge.engine.audit.assert_not_called()

    def test_metric_references_distinguish_skew_slack_and_reject_stale_source(self):
        with tempfile.TemporaryDirectory() as tmp:
            job=Path(tmp); work=job/'attempt-01'; flow=work/'input/runs/flow'
            final=flow/'final/metrics.json'
            save(final,{'timing__setup__ws__corner:max_ss':4.922917,
                        'clock__skew__worst_setup__corner:max_ss':0.6267})
            power_report=work/'power-analysis/nom_tt/power.rpt'
            power_report.parent.mkdir(parents=True)
            power_report.write_text('Nominal-corner power')
            save(work/'power-estimate.json',{'corners':[dict(corner='nom_tt',total_w=.002,
                 internal_w=.001,groups={'clock':{'total_w':.0001}},
                 path=power_report.relative_to(work).as_posix(),sha256=sha(power_report))]})
            engine=SimpleNamespace(job=job,work=work,flow=flow,attempt=1,stage_index=3,config={})
            rows={item['key']:item for item in metric_index(engine,'signoff')}
            self.assertEqual(rows['setup_ns']['value'],4.922917)
            self.assertEqual(rows['clock_skew_setup_ns']['value'],0.6267)
            self.assertEqual(select_metrics(engine,'signoff',[rows['setup_ns']['id']]),[rows['setup_ns']])
            self.assertEqual(rows['power_total_w']['value'],.002)
            self.assertEqual(rows['power_clock_total_w']['value'],.0001)
            self.assertEqual(rows['power_total_w']['corner'],'nom_tt')
            self.assertEqual(select_metrics(engine,'signoff',[rows['power_total_w']['id']])[0]['report']['sha256'],sha(power_report))
            with self.assertRaisesRegex(ValueError,'current run, attempt and phase'):
                select_metrics(engine,'route',[rows['setup_ns']['id']])
            save(final,{})
            with self.assertRaisesRegex(ValueError,'missing or changed'):
                select_metrics(engine,'signoff',[rows['setup_ns']['id']])



if __name__=='__main__':
    unittest.main()

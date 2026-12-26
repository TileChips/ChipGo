import tempfile
import unittest
from pathlib import Path
from types import SimpleNamespace
from common import ACTION_PROVENANCE, save
from orfs_flow import config_text, diagnose_synthesis_failure, route_diagnosis, run_stage
from unittest.mock import patch
from repair_policy import change_plan, validate_changes
from model_supervision import review, authorize
from checkpoints import latest_allowed
from harness_bridge import Bridge
from routing_progress import RouteLog, compare_congestion, congestion_reports, final_congestion, route_progress


class ModelSupervisionTests(unittest.TestCase):
    def test_duplicate_failed_verify_does_not_consume_a_review_or_execution_budget(self):
        with tempfile.TemporaryDirectory() as folder:
            job = Path(folder)
            save(job/'desktop-task.json', {'model_supervised':True})
            bridge = Bridge()
            bridge.engine = SimpleNamespace(job=job, work=job/'attempt-01', physical_only=True,
                                            timeout=3600, checkpoint=lambda:None)
            with patch('physical_checks.repeated_verification', return_value=True), patch('model_supervision.authorize') as authorize:
                result = bridge.execute('verify', {})
            self.assertEqual(result['failure_category'], 'identical_signoff_already_recorded')
            self.assertEqual(result['next_action'], {'name':'eda_review','arguments':{
                'phase':'failure', 'evidence_refs':['attempt-01/verdict.json']}})
            authorize.assert_not_called()

    def test_new_legal_placement_cannot_be_abandoned_using_hpwl_alone(self):
        with tempfile.TemporaryDirectory() as folder:
            job=Path(folder)
            work=job/'attempt-02'
            save(job/'desktop-task.json',{'model_supervised':True})
            save(job/'attempt-01/route-execution.json',{'failure_category':'global_route_timeout'})
            save(work/'checkpoints/placement.json',{})
            bridge=Bridge()
            bridge.engine=SimpleNamespace(job=job,work=work,attempt=2,max_attempts=8,
                physical_stage_index=3,physical_only=True,failed=False,config={'PLACE_DENSITY':.4},
                checkpoint=lambda:None)
            result=bridge.execute('restart',{'changes':{'PLACE_DENSITY':.5}})
            self.assertEqual(result['failure_category'],'placement_route_evidence_required')
            self.assertFalse((job/'model-action-budget.json').exists())

            from common import sha
            receipt=work/'route-probes/first/receipt.json'
            measurements={'coverage':'reported-markers-only','round':1,'iteration':4,'markers':20000,'after':241761}
            row={'status':'timeout','checkpoint_sha256':sha(work/'checkpoints/placement.json'),
                 'comparisons':[{'status':'comparable','measurements':measurements}]}
            save(receipt,row)
            self.assertTrue(bridge.placement_probe_observed())
            measurements['round']=None
            save(receipt,row)
            self.assertFalse(bridge.placement_probe_observed())

    def test_incremental_routing_handles_partial_lines_rotation_and_rewrites(self):
        with tempfile.TemporaryDirectory() as folder:
            work = Path(folder)
            log = work/'route.log'
            reader = RouteLog()
            log.write_bytes(b'flow.sh 5_1_grt start\r\n[INFO GRT-0102] Start extra iteration 1/3')
            self.assertEqual(reader.read(work, log)['iteration']['limit'], 3)
            with log.open('ab') as output:
                output.write(b'0\n[INFO GRT-0102] Start extra iteration 2/30\n')
            for _ in range(2):
                state = reader.read(work, log)
                self.assertEqual(state['iteration_count'], 2)
                self.assertEqual(state['iteration'], dict(round=1, iteration=2, limit=30))
            log.write_bytes(b'flow.sh 5_2_route done\n' + b'x\n' * 100)
            self.assertEqual(reader.read(work, log)['current_step'], 'detailed_route')
            log.write_bytes(b'pin_access\n')
            self.assertEqual(reader.read(work, log)['current_step'], 'cts')
            log.rename(work/'old.log')
            log.write_bytes(b'flow.sh 5_3_fillcell final')
            self.assertEqual(reader.read(work, log)['current_step'], 'fill')

    def test_congestion_report_comparison_preserves_round_and_coverage(self):
        with tempfile.TemporaryDirectory() as folder:
            work=Path(folder)
            log=work/'route.log'
            log.write_text('flow.sh 5_1_grt global_route\npin_access\n'
                           '[INFO GRT-0102] Start extra iteration 5/30\n'
                           '[WARNING GRT-0273] Disabled NDR\n'
                           '[INFO GRT-0102] Start extra iteration 1/30\n',encoding='utf8')
            self.assertEqual(route_progress(work,log)['iteration'],{'round':2,'iteration':1,'limit':30})
            report=work/'implementation/reports/nangate45/top/base/congestion-5.rpt'
            report.parent.mkdir(parents=True)
            report.write_text('capacity:21 usage:57 congestion:36\ncapacity:20 usage:57 congestion:37\n')
            row,=congestion_reports(work,{'DESIGN_NAME':'top'})
            self.assertEqual((row['markers'],row['overflow_sum'],row['peak']),(2,73,37))
            before={'checkpoint_sha256':'cts','reports':[{**row,'round':1}]}
            after={'checkpoint_sha256':'cts','reports':[{**row,'round':1,'overflow_sum':61}]}
            self.assertEqual(compare_congestion(before,after)['after'],61)
            after['reports'][0]['round']=2
            self.assertIsNone(compare_congestion(before,after))
            after['reports'][0]['round']=1
            after['reports'][0]['markers']=1
            self.assertIsNone(compare_congestion(before,after))
            self.assertEqual(congestion_reports(work,{'DESIGN_NAME':'top'},since=report.stat().st_mtime_ns+1),[])
            before['final_congestion']=final_congestion('[INFO GRT-0096] Final congestion report:\n'
                'Total          2183372       3013722          138.03%            94 / 120 / 1291435\n')
            after['final_congestion']={'peak':105,'overflow_sum':1110677}
            self.assertEqual(compare_congestion(before,after)['coverage'],'whole-design')
            self.assertEqual(compare_congestion(before,after)['before'],1291435)

    def test_route_timeout_records_measured_hold_and_suggests_a_distinct_repair(self):
        with tempfile.TemporaryDirectory() as folder:
            job = Path(folder)
            work = job/'attempt-01'
            save(work/'input/config.json', {'DESIGN_NAME':'top'})
            (work/'route.log').write_text(
                '/flow/scripts/flow.sh 4_1_cts cts\n'
                'final | 24 | 50964 | 0 | +27.5% | -0.333 | -1862.011 | endpoint\n'
                '/flow/scripts/flow.sh 5_1_grt global_route\n'
                '[INFO GRT-0102] Start extra iteration 14/30\n'
                'make: do-5_1_grt Terminated\n', encoding='utf-8')
            result = {'returncode':124}
            route_diagnosis(work, result)
            save(work/'route-execution.json', result)
            self.assertEqual(result['failure_category'], 'global_route_timeout')
            self.assertEqual(result['failure_diagnosis']['cts_hold_buffers'], 50964)
            self.assertEqual(result['failure_diagnosis']['cts_resized_instances'], 24)
            self.assertEqual(result['failure_diagnosis']['cts_hold_wns_ns'], -.333)
            bridge = Bridge()
            bridge.engine = SimpleNamespace(job=job,work=work,config={'DESIGN_NAME':'top'},failed=True,
                                             physical_only=True,attempt=1,max_attempts=2)
            candidate = bridge.automatic_repair(bridge.stage_failure())
            self.assertEqual(candidate['changes'], {'CTS_DEFER_HOLD_REPAIR':1,
                                                    'ROUTING_LAYER_ADJUSTMENT':.25,
                                                    'CTS_REPAIR_MAX_BUFFER_PERCENT':80})
            self.assertEqual(latest_allowed(candidate['changes']), 'placement')
            self.assertEqual(latest_allowed({'ROUTING_LAYER_ADJUSTMENT':.25}), 'cts')
            save(job/'desktop-task.json', {'model_supervised':True, 'autopilot_actions':60})
            bridge.engine.checkpoint = lambda: None
            decision = bridge.execute('review', {'phase':'failure', 'decision':{'action':'terminate'}})
            self.assertTrue(decision['blocked'])
            self.assertEqual(decision['failure_category'], 'untried_evidence_backed_repair')
            self.assertEqual(decision['candidate'], candidate)
            self.assertFalse((work/'model-decision.json').exists())
            bridge.engine.attempt = 2
            self.assertIsNone(bridge.automatic_repair(bridge.stage_failure()))

    def test_large_rom_recovery_preserves_frozen_inputs_and_restarts_synthesis(self):
        with tempfile.TemporaryDirectory() as folder:
            work = Path(folder)
            inputs = work/'input'
            (inputs/'hex').mkdir(parents=True)
            (inputs/'top.v').touch()
            (inputs/'constraints.sdc').touch()
            (work/'synthesis.log').write_text(
                'Largest single memory instance: 802816 bits (module top)\n'
                'SYNTH_MEMORY_MAX_BITS: 4096\n'
                'Error: Synthesized memory size 4096 exceeds SYNTH_MEMORY_MAX_BITS\n',
                encoding='utf-8',
            )
            failure = {}
            diagnose_synthesis_failure(work, failure)
            self.assertEqual(failure['failure_category'], 'synthesis_memory_limit')
            self.assertEqual(failure['failure_diagnosis']['required_bits'], 802816)
            changes = {'SYNTH_MEMORY_MAX_BITS': 802816}
            validate_changes(changes)
            self.assertEqual(change_plan(changes)['earliest_stage'], 'synthesis')
            self.assertEqual(latest_allowed(changes), 'canonicalize')
            with self.assertRaisesRegex(ValueError, 'outside admitted space'):
                validate_changes({'SYNTH_MEMORY_MAX_BITS': 100000000})
            config = dict(PDK='nangate45', STD_CELL_LIBRARY='NangateOpenCellLibrary',
                          DESIGN_NAME='top', CLOCK_PORT='clk', CLOCK_PERIOD=40,
                          VERILOG_FILES=['top.v'], PNR_SDC_FILE='constraints.sdc', **changes)
            make = config_text(config, inputs)
            self.assertIn('export SYNTH_MEMORY_MAX_BITS = 802816\n', make)
            save(work/'input-lock.json', {})
            with (patch('orfs_flow.docker', return_value=['docker', 'image']),
                  patch('orfs_flow.command', return_value={'returncode': 1}) as execute):
                run_stage(work, config, 'synthesis', 3600)
            self.assertIn(f'{inputs/"hex"}:/OpenROAD-flow-scripts/flow/hex:ro', execute.call_args.args[0])

    def test_model_can_repair_a_measured_warning_without_fabricating_failure(self):
        with tempfile.TemporaryDirectory() as folder:
            job=Path(folder);work=job/'attempt-01'
            config={'DESIGN_NAME':'top','PLACE_DENSITY':.05}
            save(work/'input/config.json',config)
            save(work/'input-lock.json',{})
            save(work/'placement-execution.json',{'returncode':0,'warning':'Target density automatically adjusted'})
            save(job/'desktop-task.json',{'model_supervised':True,'autopilot_actions':2})
            calls=[]
            def restart(changes,**kwargs):
                calls.append(changes)
                return {'attempt':2}
            engine=SimpleNamespace(job=job,work=work,config=config,attempt=1,max_attempts=8,
                                   physical_only=True,physical_stage_index=3,failed=False,
                                   checkpoint=lambda:None,new_attempt=restart,event=lambda name,row:row)
            bridge=Bridge();bridge.engine=engine
            token=ACTION_PROVENANCE.set({'source':'model','model_step':'step1','request_id':'repair'})
            try:
                bridge.execute('review',dict(phase='placement',findings='Density was automatically clamped; use an explicit feasible target',
                    evidence_refs=['attempt-01/placement-execution.json'],decision=dict(action='restart',reason='Measured density warning')))
                result=bridge.execute('restart',{'changes':{'PLACE_DENSITY':.65},'reason':'Use explicit density'})
                self.assertEqual(result['attempt'],2)
                self.assertEqual(calls,[{'PLACE_DENSITY':.65}])
                self.assertFalse(engine.failed)
            finally:ACTION_PROVENANCE.reset(token)

    def test_execution_budget_survives_readmission_but_queries_do_not_consume_it(self):
        with tempfile.TemporaryDirectory() as folder:
            root=Path(folder)
            for ordinal in (1,2):
                job=root/str(ordinal)
                work=job/'attempt-01'
                save(work/'input-lock.json',{'top.v':'rtl'})
                save(job/'desktop-task.json',{'autopilot_actions':1,'taskCost':{'directory':str(root/'cost')}})
                engine=SimpleNamespace(job=job,work=work,attempt=1,physical_stage_index=0,failed=False)
                token=ACTION_PROVENANCE.set({'source':'model','model_step':str(ordinal),'request_id':str(ordinal)})
                try:
                    review(engine,dict(phase='input',findings='Checked frozen source',evidence_refs=['attempt-01/input-lock.json'],
                                       decision=dict(action='stage',stage='synthesis',reason='Inputs valid')))
                    if ordinal==1:authorize(engine,'stage',{'name':'synthesis'})
                    else:
                        with self.assertRaisesRegex(ValueError,'action_budget_exhausted'):
                            authorize(engine,'stage',{'name':'synthesis'})
                finally:ACTION_PROVENANCE.reset(token)

    def test_each_execution_needs_a_fresh_evidence_bound_model_review(self):
        with tempfile.TemporaryDirectory() as folder:
            job=Path(folder)
            work=job/'attempt-01'
            save(work/'input-lock.json',{'top.v':'rtl'})
            save(job/'desktop-task.json',{'autopilot_actions':2})
            engine=SimpleNamespace(job=job,work=work,attempt=1,physical_stage_index=0,failed=False)
            token=ACTION_PROVENANCE.set({'source':'model','model_step':'turn1:1','request_id':'r1'})
            try:
                with self.assertRaisesRegex(ValueError,'MODEL_REVIEW_REQUIRED'):
                    authorize(engine,'stage',{'name':'synthesis'})
                args=dict(phase='input',findings='Read input identity',
                          evidence_refs=['attempt-01/input-lock.json'],
                          decision=dict(action='stage',stage='synthesis',reason='Inputs match task'))
                review(engine,args)
                authorize(engine,'stage',{'name':'synthesis'})
                with self.assertRaisesRegex(ValueError,'MODEL_REVIEW_REQUIRED'):
                    authorize(engine,'stage',{'name':'synthesis'})
                with self.assertRaisesRegex(ValueError,'new model step'):
                    review(engine,args)
                ACTION_PROVENANCE.set({'source':'model','model_step':'turn1:2','request_id':'r2'})
                review(engine,args)
                save(work/'synthesis-execution.json',{'returncode':0})
                with self.assertRaisesRegex(ValueError,'MODEL_REVIEW_STALE'):
                    authorize(engine,'stage',{'name':'synthesis'})
            finally:ACTION_PROVENANCE.reset(token)

    def test_external_api_review_requires_provenance_and_a_separate_execution(self):
        with tempfile.TemporaryDirectory() as folder:
            job = Path(folder)
            work = job/'attempt-01'
            save(work/'input-lock.json', {'top.v': 'rtl'})
            save(job/'desktop-task.json', {'model_supervised': True})
            engine = SimpleNamespace(job=job, work=work, attempt=1, physical_stage_index=0, failed=False)
            args = dict(phase='input', findings='Checked frozen sources',
                        evidence_refs=['attempt-01/input-lock.json'],
                        decision=dict(action='stage', stage='synthesis', reason='Inputs match task'))

            token = ACTION_PROVENANCE.set({'source': 'external-api'})
            try:
                with self.assertRaisesRegex(ValueError, 'authenticated external API request'):
                    review(engine, args)
                ACTION_PROVENANCE.set({'source': 'external-api', 'request_id': 'review-1'})
                receipt = review(engine, args)
                self.assertEqual(receipt['source'], 'external-api')
                self.assertIsNone(receipt['model_step'])
                with self.assertRaisesRegex(ValueError, 'separate API request'):
                    authorize(engine, 'stage', {'name': 'synthesis'})
                ACTION_PROVENANCE.set({'source': 'model', 'model_step': 'step', 'request_id': 'model-execution'})
                with self.assertRaisesRegex(ValueError, 'fresh review from the execution source'):
                    authorize(engine, 'stage', {'name': 'synthesis'})
                ACTION_PROVENANCE.set({'source': 'external-api', 'request_id': 'execution-1'})
                with self.assertRaisesRegex(ValueError, 'MODEL_DECISION_MISMATCH'):
                    authorize(engine, 'stage', {'name': 'route'})
                authorize(engine, 'stage', {'name': 'synthesis'})
                with self.assertRaisesRegex(ValueError, 'MODEL_REVIEW_REQUIRED'):
                    authorize(engine, 'stage', {'name': 'synthesis'})
            finally:
                ACTION_PROVENANCE.reset(token)

    def test_recovery_dependency_chooses_latest_valid_boundary(self):
        self.assertEqual(latest_allowed({'CAP_MARGIN':8}),'global_place')
        self.assertEqual(latest_allowed({'SETUP_SLACK_MARGIN':.05}),'synthesis')
        self.assertIsNone(latest_allowed({'UNKNOWN_EXTRACTION_PARAMETER':1}))
        self.assertIsNone(latest_allowed({'CLOCK_PERIOD':30}))
        self.assertEqual(latest_allowed({'ELECTRICAL_UPSIZE':[]}), 'cts')
        self.assertEqual(latest_allowed({'ANTENNA_BUFFER_PORTS':['clk']}),'placement')
        self.assertEqual(latest_allowed({'CORE_UTILIZATION':40}),'synthesis')
        self.assertEqual(latest_allowed({'PLACE_DENSITY':.6}),'floorplan')
        self.assertEqual(latest_allowed({'ELECTRICAL_UPSIZE':[],'HOLD_SLACK_MARGIN':.02}),'placement')

    def test_cugr_selection_is_a_route_only_orfs_switch(self):
        with tempfile.TemporaryDirectory() as folder:
            inputs = Path(folder)
            (inputs/'top.v').touch()
            (inputs/'constraints.sdc').touch()
            config = dict(PDK='nangate45', STD_CELL_LIBRARY='NangateOpenCellLibrary',
                          DESIGN_NAME='top', CLOCK_PORT='clk', CLOCK_PERIOD=20,
                          VERILOG_FILES=['top.v'], PNR_SDC_FILE='constraints.sdc')
            changes = {'GLOBAL_ROUTE_USE_CUGR': 1}
            self.assertNotIn('GLOBAL_ROUTE_USE_CUGR', config_text(config, inputs))
            self.assertIn('export GLOBAL_ROUTE_USE_CUGR = 1\n', config_text({**config, **changes}, inputs))
            self.assertEqual(latest_allowed(changes), 'cts')
            with self.assertRaisesRegex(ValueError, 'outside admitted space'):
                validate_changes({'GLOBAL_ROUTE_USE_CUGR': 2})

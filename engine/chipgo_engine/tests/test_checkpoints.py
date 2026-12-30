import os
import shutil
import tempfile
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch

from common import IMAGE, save, sha, read
from checkpoints import ORDER, latest_allowed, completed, script_dependencies, seal, restore, available, verify_reuse, power_recovery_changes
from repair_policy import CONTRACT
from orfs_flow import freeze_script, checkpoint_make_args
from engine import Engine


class CheckpointTests(unittest.TestCase):
    def test_every_native_option_and_hook_has_a_replay_boundary(self):
        self.assertEqual(set(CONTRACT['firstUse']), set(CONTRACT['implementation']) | set(CONTRACT['orfsTcl']))
        for key, first in CONTRACT['firstUse'].items():
            i = ORDER.index(first)
            self.assertEqual(latest_allowed({key: None}), ORDER[i-1] if i else None)
        self.assertEqual(latest_allowed({'PRE_PDN_TCL': 'test.tcl'}), 'tapcell')
        self.assertEqual(latest_allowed({'POST_FINAL_REPORT_TCL': 'report.tcl'}), 'density_fill')
        self.assertEqual(latest_allowed({'CAP_MARGIN': 8, 'GPL_TIMING_DRIVEN': 1}), 'io_placement')
        self.assertEqual(latest_allowed({'PLACE_DENSITY': .5}, {'ADDITIONAL_LEFS':['m.lef']}), 'floorplan_init')
        self.assertEqual(latest_allowed({'IO_PIN_MIN_DISTANCE_TRACKS':3},{'IO_PIN_GROUPS':[{}]}),'floorplan')
        engine = SimpleNamespace(flow_schema=2)
        self.assertEqual([completed(engine, name) for name in ORDER],
                         [0,0,1, 1,1,1,1,2, 2,2,2,2,2,3, 3,4, 4,4,4,5, 5,5,5,6,7])

    def test_failed_stage_seals_only_native_successes_and_skips_verified_prefix(self):
        with tempfile.TemporaryDirectory() as root:
            work = Path(root)/'attempt-01'
            config = {'DESIGN_NAME':'top'}
            engine = SimpleNamespace(job=work.parent,work=work,config=config,attempt=1,flow_schema=2)
            save(work/'input-lock.json',{})
            save(work/'placement-execution.json',{'returncode':1})
            results = work/'implementation/results/nangate45/top/base'
            results.mkdir(parents=True)
            args = checkpoint_make_args(work,'placement')
            self.assertLess(args.index('chipgo-global_place '),args.index('chipgo-resize'))
            odb = results/'3_3_place_gp.odb'
            odb.write_bytes(b'completed')
            stat = odb.stat()
            secs,ns = divmod(stat.st_mtime_ns,10**9)
            rel = odb.relative_to(work/'implementation').as_posix()
            marker = work/'implementation/boundaries/global_place'
            marker.write_bytes(f'{rel}\0{stat.st_size}\0{secs}.{ns:09d}0\0'.encode())
            (results/'3_4_place_resized.odb').write_bytes(b'partial')
            (results/'late-report').write_bytes(b'late')
            seal(engine,'placement',partial=True)
            options = available(engine,{'CAP_MARGIN':8})
            self.assertEqual([row['stage'] for row in options['checkpoints']],['global_place'])
            self.assertEqual(options['recommended']['resume_step'],'resize')
            target = work.parent/'attempt-02'
            receipt = restore(engine,target,options['recommended']['checkpoint'],{**config,'CAP_MARGIN':8})
            self.assertEqual(receipt['review_phase'],'floorplan')
            self.assertEqual(list(receipt['files']),['implementation/'+rel])
            goals = checkpoint_make_args(target,'placement')
            self.assertNotIn('chipgo-global_place',goals)
            self.assertIn('chipgo-resize',goals)
            self.assertIn('-o /work/implementation/'+rel,goals)
            (target/'implementation'/rel).write_bytes(b'changed')
            with self.assertRaisesRegex(ValueError,'target changed'):
                checkpoint_make_args(target,'placement')

    def test_earlier_project_hook_read_and_shared_tcl_hash_invalidate_later_steps(self):
        with tempfile.TemporaryDirectory() as root:
            source,target = self.fixture(Path(root)/'source')
            save(source.job/'status.json',{'attempt':1})
            config = {**source.config,'PRE_DETAIL_ROUTE_TCL':'dir::hook.tcl','PRE_RESIZE_TCL':'dir::hook.tcl'}
            for folder,text in ((source.work,'puts $::env(HOLD_SLACK_MARGIN)'),(target,'puts fixed')):
                save(folder/'input/config.json',config)
                (folder/'input/hook.tcl').write_text(text)
                save(folder/'input-lock.json',{p.name:sha(p) for p in (folder/'input').iterdir() if p.is_file()})
            for stage in ('floorplan','placement'):
                file = source.work/'checkpoints'/f'{stage}.json'
                save(file,{**read(file),'config':config,'inputs':read(source.work/'input-lock.json')})
            deps = script_dependencies(config,source.work/'input')
            self.assertEqual(latest_allowed({'HOLD_SLACK_MARGIN':.01},config,deps),'global_place')
            def select(stage):
                return restore(source,target,{'baseline_attempt':1,'checkpoint_stage':stage},config,source_job=source.job)
            with self.assertRaisesRegex(ValueError,'downstream'):
                select('placement')
            receipt = select('floorplan')
            self.assertEqual(receipt['first_use'],{'PRE_DETAIL_ROUTE_TCL':'detail_route','PRE_RESIZE_TCL':'resize'})
            (target/'input/top.v').write_text('tamper')
            save(target/'input-lock.json',{**read(target/'input-lock.json'),'top.v':sha(target/'input/top.v')})
            with self.assertRaisesRegex(ValueError,'inputs changed'):
                select('floorplan')

    def test_power_recovery_only_accepts_isolated_workload_and_unchanged_contract(self):
        with tempfile.TemporaryDirectory() as root:
            source=Path(root)/'baseline'
            target=Path(root)/'new-input'
            save(source/'power-failure.json',{'failure_category':'power_analysis_failed'})
            old={'tests/power/tb.sv':'old','rtl/top.v':'frozen','task-requirements.json':'a'}
            new={**old,'tests/power/tb.sv':'new','task-requirements.json':'b'}
            save(source/'input/task-requirements.json',{'implementationHash':'a','version':1})
            save(target/'task-requirements.json',{'implementationHash':'b','version':1})
            self.assertIsNone(power_recovery_changes(source,target,old,new))
            save(source/'synthesis-admission.json',{'power_inputs_isolated':True})
            self.assertEqual(power_recovery_changes(source,target,old,new),['task-requirements.json','tests/power/tb.sv'])
            self.assertIsNone(power_recovery_changes(source,target,old,{**new,'rtl/top.v':'modified'}))
            save(target/'task-requirements.json',{'implementationHash':'b','version':2})
            self.assertIsNone(power_recovery_changes(source,target,old,new))

    def fixture(self, root):
        job=Path(root)
        work=job/'attempt-01'
        config={'DESIGN_NAME':'top','CLOCK_PERIOD':20,'CORE_UTILIZATION':35}
        save(work/'input/config.json',config)
        (work/'input/top.v').write_text('module top; endmodule')
        save(work/'input-lock.json',{p.name:sha(p) for p in (work/'input').iterdir()})
        engine=SimpleNamespace(job=job,work=work,config=config,attempt=1)
        results=work/'implementation/results/nangate45/top/base'
        results.mkdir(parents=True)
        save(work/'input/runs/flow/final/metrics.json',{'route__drc_errors':0})
        save(work/'lef-export.json',{'odb_sha256':'fixture'})
        for stage,name in [('synthesis','1_synth.odb'),('floorplan','2_floorplan.odb'),
                           ('placement','3_place.odb'),('route','4_cts.odb'),
                           ('route','5_1_grt.odb'),('route','5_route.odb'),
                           ('extracted_sta','6_final.odb'),('signoff','6_final.odb')]:
            (results/name).write_text(name)
            save(work/f'{stage}-execution.json',dict(returncode=0,seconds=10))
            if name!='4_cts.odb' and name!='5_1_grt.odb':seal(engine,stage)
        target=job/'candidate'
        save(target/'input/config.json',config)
        (target/'input/top.v').write_text('module top; endmodule')
        return engine,target

    def test_latest_boundaries_preserve_source_and_skip_future_outputs(self):
        with tempfile.TemporaryDirectory() as root:
            engine,target=self.fixture(root)
            for name,changes,completed in [('placement',{'HOLD_SLACK_MARGIN':.02},3),
                                           ('cts',{'ELECTRICAL_UPSIZE':[]},3),('route',{},4),('signoff',{},6)]:
                chosen={'baseline_attempt':1,'checkpoint_stage':name}
                receipt=restore(engine,target,chosen,{**engine.config,**changes})
                self.assertEqual(receipt['completed'],completed)
                self.assertEqual(receipt['manifest_sha256'],sha(engine.work/'checkpoints'/f'{name}.json'))
                verify_reuse(target)
            cts=read(engine.work/'checkpoints/cts.json')
            self.assertFalse(any('5_route' in p or '6_final' in p for p in cts['files']))
            self.assertEqual(available(engine,{'CAP_MARGIN':8})['recommended']['stage'],'floorplan')
            self.assertEqual(read(target/'input/runs/flow/final/metrics.json'),{'route__drc_errors':0})
            self.assertEqual(read(target/'lef-export.json'),{'odb_sha256':'fixture'})

    def test_rejects_late_checkpoint_changed_rtl_missing_and_tampered_files(self):
        with tempfile.TemporaryDirectory() as root:
            engine,target=self.fixture(root)
            chosen={'baseline_attempt':1,'checkpoint_stage':'cts'}
            with self.assertRaisesRegex(ValueError,'downstream'):
                restore(engine,target,chosen,{**engine.config,'CORE_UTILIZATION':55})
            (target/'input/top.v').write_text('changed')
            with self.assertRaisesRegex(ValueError,'inputs changed'):
                restore(engine,target,chosen,engine.config)
            (target/'input/top.v').write_text('module top; endmodule')
            odb=engine.work/'implementation/results/nangate45/top/base/4_cts.odb'
            odb.write_text('tampered')
            with self.assertRaisesRegex(ValueError,'evidence changed'):
                restore(engine,target,chosen,engine.config)
            odb.unlink()
            with self.assertRaisesRegex(ValueError,'evidence changed'):
                restore(engine,target,chosen,engine.config)

    def test_legacy_outputs_without_manifest_are_not_available(self):
        with tempfile.TemporaryDirectory() as root:
            job=Path(root)
            (job/'attempt-01').mkdir()
            result=available(SimpleNamespace(job=job),{})
            self.assertEqual(result['checkpoints'],[])
            self.assertIn('No sealed',result['unavailable'][0]['reason'])

    def test_floorplan_constraint_changes_invalidate_only_affected_checkpoints(self):
        with tempfile.TemporaryDirectory() as root:
            engine, target = self.fixture(root)
            for changes, expected, too_late in (
                ({'MACRO_PLACEMENTS': [{'instance': 'ram', 'x_um': 15, 'y_um': 20, 'orientation': 'R0'}]},
                 'synthesis', 'floorplan'),
                ({'IO_PIN_GROUPS': [{'pins': ['in[0]'], 'edge': 'left', 'start_um': 15, 'end_um': 20}]},
                 'floorplan', 'placement'),
            ):
                with self.subTest(changes=changes):
                    config = {**engine.config, **changes}
                    self.assertEqual(available(engine, changes)['recommended']['stage'], expected)
                    with self.assertRaisesRegex(ValueError, 'downstream'):
                        restore(engine, target, {'baseline_attempt': 1, 'checkpoint_stage': too_late}, config)
                    self.assertEqual(restore(engine, target, {'baseline_attempt': 1, 'checkpoint_stage': expected},
                                             config)['stage'], expected)

    def test_manifest_cannot_restore_over_frozen_inputs(self):
        with tempfile.TemporaryDirectory() as root:
            engine, target = self.fixture(root)
            record = engine.work/'checkpoints/synthesis.json'
            manifest = read(record)
            manifest['files']['input/config.json'] = sha(engine.work/'input/config.json')
            save(record, manifest)
            updated = {**engine.config, 'CAP_MARGIN': 8}
            save(target/'input/config.json', updated)
            with self.assertRaisesRegex(ValueError, 'checkpoint evidence path'):
                restore(engine, target, {'baseline_attempt': 1, 'checkpoint_stage': 'synthesis'}, updated)
            self.assertEqual(read(target/'input/config.json'), updated)
            self.assertFalse((target/'checkpoint-reuse.json').exists())

    def test_invalid_manifest_does_not_hide_other_checkpoints(self):
        with tempfile.TemporaryDirectory() as root:
            engine, _ = self.fixture(root)
            (engine.work/'checkpoints/signoff.json').write_text('{', encoding='utf8')
            listed = available(engine, {})
            self.assertEqual(listed['recommended']['stage'], 'extracted_sta')
            self.assertTrue(any(row.get('stage') == 'signoff' for row in listed['unavailable']))

    def test_verifier_requires_complete_reuse_receipt(self):
        with tempfile.TemporaryDirectory() as root:
            engine, target = self.fixture(root)
            with patch('checkpoints.time.time_ns', return_value=1796629627123456789):
                receipt = restore(engine, target, {'baseline_attempt': 1, 'checkpoint_stage': 'placement'}, engine.config)
            self.assertEqual(read(target/'checkpoint-reuse.json')['reused_at_ms'], 1796629627123)
            del receipt['files']['placement-execution.json']
            save(target/'checkpoint-reuse.json', receipt)
            with self.assertRaisesRegex(ValueError, 'differs from sealed checkpoint'):
                verify_reuse(target)

    def test_approved_optimization_forks_a_frozen_accepted_run(self):
        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary)
            baseline, _ = self.fixture(root/'baseline')
            source = baseline.job/'admitted-input'
            source.mkdir()
            for name in ('config.json', 'top.v'):
                shutil.copyfile(baseline.work/'input'/name, source/name)
            toolchain = {'image_id': 'fixture'}
            save(baseline.job/'manifest.json', dict(verificationPolicy='physical-signoff', tool_identity=toolchain,
                 inputs={file.name: sha(file) for file in source.iterdir()}, admitted_config=baseline.config))
            save(baseline.job/'status.json', {'attempt': 1})
            save(baseline.work/'verdict.json', {'passed': True})
            selection = {'checkpoint_stage': 'floorplan', 'baseline_attempt': 1}
            receipt = baseline.work/'checkpoints/floorplan.json'
            request = dict(request_id='fixture', reason='Measure placement density', changes={'PLACE_DENSITY': .41},
                           baseline_attempt=1, checkpoint_sha256=sha(receipt))
            with (patch('orfs_adapter.OrfsAdapter.preflight', return_value=toolchain),
                  patch('orfs_flow.config_text'), patch('engine.physical_only', return_value=True)):
                candidate = Engine(root/'experiment', 'fixture', 'eda-harness', input_dir=source,
                                   recovery_job=baseline.job, recovery_checkpoint=selection, optimization_experiment=request)
                self.assertEqual(candidate.config['PLACE_DENSITY'], .41)
                self.assertEqual(read(candidate.work/'checkpoint-reuse.json')['completed'], 2)
                self.assertEqual(candidate.latest_checkpoint['resume_step'], 'global_place_skip_io')
                self.assertEqual(available(candidate, {'CORE_UTILIZATION':44})['recommended']['stage'], 'synthesis')
                self.assertEqual(read(candidate.work/'attempt-change.json')['diff'], {'PLACE_DENSITY': .41})
                self.assertEqual(read(baseline.work/'input/config.json'), baseline.config)
                self.assertEqual(read(baseline.work/'verdict.json'), {'passed': True})
                request['checkpoint_sha256'] = 'stale'
                with self.assertRaisesRegex(ValueError, 'checkpoint changed'):
                    Engine(root/'stale', 'fixture', 'eda-harness', input_dir=source, recovery_job=baseline.job,
                           recovery_checkpoint=selection, optimization_experiment=request)
                save(baseline.job/'status.json', {'attempt':1, 'failed':True})
                (baseline.work/'verdict.json').unlink()
                request.update(operator_direct=True,checkpoint_sha256=sha(receipt))
                failed_fork = Engine(root/'failed-fork', 'fixture', 'eda-harness', input_dir=source,
                                     recovery_job=baseline.job, recovery_checkpoint=selection, optimization_experiment=request)
                self.assertEqual(read(failed_fork.work/'attempt-change.json')['source'], 'operator')
                self.assertEqual(read(failed_fork.work/'checkpoint-reuse.json')['stage'], 'floorplan')

    def test_recovery_seals_published_global_route_after_detailed_route_timeout(self):
        with tempfile.TemporaryDirectory() as root:
            source, target = self.fixture(Path(root)/'dsh-source')
            work = source.work
            record = work/'checkpoints/global_route.json'
            record.unlink()
            save(source.job/'status.json', {'attempt': 1})
            base = Path('implementation/results/nangate45/top/base')
            output = work/base
            (output/'5_1_grt.sdc').write_text('frozen clock')
            (output/'route.guide').write_text('global guides')
            hook_rel = Path('implementation/GLOBAL_ROUTE_RECOVERY.tcl')
            hook = work/hook_rel
            script = 'set_global_routing_layer_adjustment metal2-metal10 0.15'
            freeze_script(hook, [script])
            odb_mtime = (output/'5_1_grt.odb').stat().st_mtime_ns
            os.utime(hook, ns=(odb_mtime, odb_mtime + 1_000_000_000))
            (work/'route.log').write_text('global route completed; detailed route timed out')
            save(work/'route-execution.json', {'returncode': 124, 'failure_diagnosis': {'substage': '5_2_route'}})
            paths = (Path('route.log'), Path('route-execution.json'),
                     base/'5_1_grt.odb', base/'5_1_grt.sdc', base/'route.guide')
            stage = work/'stages/05-routing'
            files = {
                'outputs/'+rel.name: {'source': rel.as_posix(), 'bytes': (work/rel).stat().st_size,
                                       'sha256': sha(work/rel)} for rel in paths}
            files['scripts/'+hook.name] = {'source': hook_rel.as_posix(), 'bytes': hook.stat().st_size,
                                           'sha256': sha(hook)}
            save(stage/'manifest.json', {'schema': 2, 'stage': 'route', 'image': IMAGE, 'files': files})
            save(stage/'execution.json', {'stage': 'route', 'status': 'failed', 'toolchain': {'image': IMAGE},
                                          'tool_commands': [{'stage': '5_1_grt', 'seconds': 10}, {'stage': '5_2_route'}]})
            selection = {'baseline_attempt': 1, 'checkpoint_stage': 'global_route'}
            guide = output/'route.guide'
            guide.write_text('tampered guide')
            with self.assertRaisesRegex(ValueError, 'Published global route evidence changed'):
                restore(source, target, selection, source.config, source_job=source.job)
            self.assertFalse(record.exists())
            guide.write_text('global guides')
            save(target/'input-lock.json', read(work/'input-lock.json'))
            result = restore(source, target, selection, source.config, source_job=source.job)
            self.assertEqual(result['completed'], 3)
            self.assertEqual(result['manifest_sha256'], sha(record))
            self.assertEqual((target/base/'route.guide').read_text(), 'global guides')
            self.assertFalse((target/base/'5_route.odb').exists())
            restored_hook = target/hook_rel
            freeze_script(restored_hook, [script])
            self.assertEqual(sha(restored_hook), sha(hook))
            self.assertLessEqual(restored_hook.stat().st_mtime_ns, (target/base/'5_1_grt.odb').stat().st_mtime_ns)

    def test_reuses_sealed_placement_across_runs_of_the_same_session(self):
        with tempfile.TemporaryDirectory() as root:
            source,_=self.fixture(Path(root)/'dsh-source')
            target_job=Path(root)/'dsh-continuation'
            target=target_job/'attempt-01'
            save(target/'input/config.json',source.config)
            (target/'input/top.v').write_text('module top; endmodule')
            save(target/'input-lock.json',{p.name:sha(p) for p in (target/'input').iterdir()})
            save(source.job/'status.json',{'attempt':1})
            for job in (source.job,target_job):
                save(job/'desktop-task.json',{'sessionId':'same'})
            record=source.work/'checkpoints/placement.json'
            manifest=read(record)
            manifest['controller']['checkpoints.py']='previous-format-reader'
            save(record,manifest)
            chosen={'baseline_attempt':1,'checkpoint_stage':'placement'}
            receipt=restore(SimpleNamespace(job=target_job,attempt=0),target,chosen,source.config,
                            source_job=source.job)
            self.assertEqual(receipt['source_run'],'dsh-source')
            self.assertEqual(receipt['completed'],3)
            self.assertEqual(available(SimpleNamespace(job=target_job),{})['recommended']['stage'],'placement')
            verify_reuse(target)
            save(target_job/'desktop-task.json',{'sessionId':'different'})
            with self.assertRaisesRegex(ValueError,'different session'):
                verify_reuse(target)

    def test_backend_config_hash_does_not_invalidate_cts_but_oracle_still_does(self):
        with tempfile.TemporaryDirectory() as root:
            source, target = self.fixture(Path(root)/'source')
            save(source.job/'status.json', {'attempt': 1})
            config = dict(source.config, PRE_GLOBAL_ROUTE_TCL='dir::fix.tcl', GRT_CAP_MARGIN_PCT=25)
            save(target/'input/config.json', config)
            (target/'input/fix.tcl').write_text('puts ready')
            def lock(folder, digest, oracle='frozen'):
                save(folder/'input/benchmark-spec.json', dict(config_hash=digest, oracle_hash=oracle))
                save(folder/'input-lock.json', {p.name:sha(p) for p in (folder/'input').iterdir() if p.is_file()})
            lock(source.work, 'a'*64)
            record = source.work/'checkpoints/cts.json'
            save(record, dict(read(record), inputs=read(source.work/'input-lock.json')))
            selection = dict(baseline_attempt=1, checkpoint_stage='cts')
            for invalid, oracle in [('b'*64,'changed'), ('bad','frozen')]:
                lock(target, invalid, oracle)
                with self.assertRaisesRegex(ValueError, 'benchmark-spec'):
                    restore(source, target, selection, config, source_job=source.job)
            lock(target, 'b'*64)
            result = restore(source, target, selection, config, source_job=source.job)
            self.assertEqual(result['resume_step'], 'global_route')
            self.assertEqual(result['first_use'], {'GRT_CAP_MARGIN_PCT':'global_route','PRE_GLOBAL_ROUTE_TCL':'global_route'})

    def test_repeated_readmissions_keep_effective_knobs_and_obey_project_edits(self):
        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary)
            source = root/'project'
            config = dict(DESIGN_NAME='top', PLACE_DENSITY=.51, CAP_MARGIN=10, PRE_GLOBAL_ROUTE_TCL='dir::fix.tcl')
            save(source/'config.json', config)
            save(source/'task-requirements.json', dict(id='task', version=1))
            hook = source/'fix.tcl'
            hook.write_text('puts original')
            with (patch('orfs_adapter.OrfsAdapter.preflight', return_value={}),
                  patch('orfs_flow.config_text'), patch('engine.physical_only', return_value=True)):
                def admit(name, previous=None):
                    return Engine(root/name, 'fixture', 'eda-harness', input_dir=source,
                                  recovery_job=previous.job if previous else None)
                old = admit('baseline')
                old.new_attempt(dict(PLACE_DENSITY=.60, CAP_MARGIN=20, GRT_CAP_MARGIN_PCT=25))
                hook.write_text('puts revised')
                revised = admit('revised', old)
                self.assertEqual(revised.config, old.config)
                save(source/'config.json', dict(config, CAP_MARGIN=15))
                updated = admit('updated', revised)
                self.assertEqual(updated.config, dict(old.config, CAP_MARGIN=15))
                self.assertEqual(read(source/'config.json'), dict(config, CAP_MARGIN=15))
                save(source/'task-requirements.json', dict(id='task', version=2))
                self.assertEqual(admit('new-version', updated).config, dict(config, CAP_MARGIN=15))

    def test_rejected_tcl_probe_never_publishes_an_attempt(self):
        from orfs_adapter import OrfsAdapter
        with tempfile.TemporaryDirectory() as root:
            source, _ = self.fixture(root)
            engine = Engine.__new__(Engine)
            engine.__dict__.update(vars(source), max_attempts=3, input_dir=source.work/'input',
                                   adapter=None, timeout=90, flow_schema=2, flow_profile={})
            with (patch.object(Engine, 'release_worker'), patch.object(OrfsAdapter, 'validate_attempt'),
                  patch('checkpoints.restore', return_value={'stage':'cts','files':{}}),
                  patch('orfs_preflight.probe_global_route', side_effect=ValueError('TCL_PREFLIGHT: no driver'))):
                with self.assertRaisesRegex(ValueError, 'no driver'):
                    engine.new_attempt({'PRE_GLOBAL_ROUTE_TCL':'dir::check.tcl'},
                                       controlled_checkpoint=dict(baseline_attempt=1, checkpoint_stage='cts'))
            self.assertEqual(engine.attempt, 1)
            self.assertFalse((engine.job/'attempt-02').exists())
            self.assertFalse(list(engine.job.glob('.attempt-*')))
            self.assertTrue((engine.work/'checkpoints/cts.json').exists())

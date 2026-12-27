import copy
import os
import subprocess
import shutil
import sys
import tempfile
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch

from common import command, read, save, sha
from script_adapter import ScriptFlow


class ScriptAdapterTests(unittest.TestCase):
    def setUp(self):
        temporary = tempfile.TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        job = Path(temporary.name).resolve()
        work = job / 'attempt-01'
        save(work / 'input/task-requirements.json', {'requirements': {'definition': {}}})
        save(work / 'input/config.json', dict(DESIGN_NAME='test', CLOCK_PORT='clk', CLOCK_PERIOD=20))
        save(work / 'input-lock.json', {p.name: sha(p) for p in (work / 'input').iterdir()})
        self.engine = SimpleNamespace(work=work, job=job, attempt=1, timeout=5, physical_stage_index=0, failed=False)
        examples = Path(__file__).resolve().parents[3] / 'desktop' / 'examples/flow'
        registry = read(examples / 'registry.json')
        self.profile = dict(
            registry['profiles']['script-demo'],
            id='test',
            digest='fixture',
            runtime='native',
            technology=registry['technologies']['demo'],
            adapters=registry['adapters'],
        )
        for spec in self.profile['adapters'].values():
            spec['scriptContent'] = (examples / 'adapter.py').read_text()
        self.flow = ScriptFlow(self.profile)
        self.identity = {'files': {}, 'versions': {}}
        save(job / 'manifest.json', {'tool_identity': self.identity, 'flowProfile': self.profile})

    def test_registered_worker_preflight_needs_no_builtin_pdk_or_image_lock(self):
        from ssh_flow import FILES
        from tool_runtime import HERE
        helpers = self.engine.job / 'standalone'
        helpers.mkdir()
        for name in FILES:
            self.assertNotIn(name, ('orfs-lock.json', 'common.py'))
            self.assertEqual(Path(name).name, name)
            shutil.copyfile(HERE / name, helpers / name)
        profile = helpers / 'profile.json'
        save(profile, self.profile)
        env = {**os.environ, 'CHIPGO_ORFS_PROFILE': 'unavailable',
               'CHIPGO_PROBE_CACHE': str(helpers / 'probe'), 'PYTHONPATH': ''}
        subprocess.run([sys.executable, '-B', 'script_flow.py', '--preflight', str(profile)],
                       cwd=helpers, env=env, timeout=25, check=True)
        identity = read(helpers / 'identity.json')
        self.assertEqual(set(identity['versions']), set(self.profile['adapters']))

    def test_controller_execution_and_idle_resume_without_builtin_assets(self):
        from tool_runtime import HERE
        target = self.engine.job / 'standalone'
        target.mkdir()
        for name in read(HERE / 'flow-providers.json')['registeredSources']:
            self.assertNotIn(name, ('common.py', 'orfs-lock.json', 'implementation-parameters.json'))
            self.assertFalse(name.startswith(('orfs', 'platforms/')))
            (target/name).parent.mkdir(parents=True, exist_ok=True)
            shutil.copyfile(HERE/name, target/name)
        save(target/'execution-root.json', {'workspace': str(target)})
        save(target/'profile.json', {**self.profile, 'schema':2})
        save(target/'inputs/config.json', read(self.engine.work/'input/config.json'))
        save(target/'inputs/task-requirements.json', dict(verificationPolicy='physical-signoff',
             requirements={'sdc':{}, 'definition':{}}))
        env = {**os.environ, 'CHIPGO_ORFS_PROFILE':'unavailable',
               'CHIPGO_PROBE_CACHE':str(target/'cache'), 'PYTHONPATH':''}
        result = subprocess.run([sys.executable, '-B', '-c', """
import sys
from pathlib import Path
from harness_bridge import Bridge
from tool_runtime import read
from flow_contract import STAGES

profile = read(Path('profile.json'))
bridge = Bridge()
begin = dict(tag='fixture',sessionId='owner',scenario='clean',attempts=2,timeout=30,
             benchmark='fixture',flowProfile=profile,flowSchema=2,provider={},harness={},
             input_dir=str(Path('inputs').resolve()),projectArtifacts={'root':'unused'})
state = bridge.execute('begin',begin)['state']
assert not state['requires_power']
for stage in STAGES:
    result = bridge.execute('stage',dict(single=True,name=stage))
    assert result['passed'], result
    if stage == 'placement':
        parked = bridge.execute('park',{})
        bridge = Bridge()
        state = bridge.execute('restore',dict(tag='fixture',sessionId='owner',resumeSha256=parked['sha256']))['state']
        assert state['physical_stage_index']==3
    if stage in ('route','signoff'):
        reviewed = bridge.execute('review',dict(automatic=True,phase=stage))
        assert not reviewed.get('blocked'), reviewed
assert bridge.execute('next',{})['next']['action']=='verify'
assert bridge.execute('repair_options',{})['signoffRepair'] is None
bridge.execute('verify',{})
assert bridge.verdict['result_status']=='TEST_ONLY', bridge.verdict
bridge.close()
# Run a synthetic independent checker contract in this isolated test engine.
# The registered fixture above remains test-only, even if a user requests a fork.
from tool_runtime import sha, save
from copy import deepcopy
def experiment(source, tag, changes, checkpoint=None):
    cp = dict(baseline_attempt=1, checkpoint_stage=checkpoint) if checkpoint else None
    request = dict(request_id=tag, reason='measure route effort', baseline_attempt=1,
                   changes=changes, checkpoint_sha256=sha(source.work/'checkpoints'/(checkpoint+'.json')) if cp else None)
    runner = Bridge()
    runner.execute('begin',dict(begin,tag=tag,flowProfile=source.flow_profile,handoff_source=source.job.name,
                                recovery_checkpoint=cp,optimization_experiment=request))
    return runner

def finish(runner):
    for phase in STAGES[runner.engine.physical_stage_index:]:
        result=runner.execute('stage',dict(single=True,name=phase))
        assert result['passed'], result
        if phase in ('route','signoff'): runner.execute('review',dict(automatic=True,phase=phase))
    runner.execute('verify',{})
    assert runner.verdict['passed'],runner.verdict
    runner.close()

def rejected(source, tag, changes, checkpoint, error):
    try:
        experiment(source, tag, changes, checkpoint)
    except ValueError as exc:
        assert error in str(exc), str(exc)
    else:
        raise AssertionError('accepted '+tag)

custom=deepcopy(profile)
custom.update(id='optimization-fixture',testOnly=False)
custom['adapters']['route']['repairParameters']={'EFFORT':dict(type='integer',min=1,max=3)}
custom['adapters']['synthesis']['repairParameters']={'LEVEL':dict(type='number',min=0,max=1)}
custom['adapters']['route']['scriptContent'] += '''
(root/'effective-parameters.json').write_text(json.dumps(request['parameters']))
'''
checker=custom['adapters'][custom['verifier']]
checker['scriptContent']=checker['scriptContent'].replace("'typical': 1.0", "'typical': 1.0 + config.get('adapterParameters',{}).get('route',{}).get('EFFORT',0) / 10")
baseline=Bridge()
baseline.execute('begin',dict(begin,tag='dsh-10-abc',flowProfile=custom))
finish(baseline)
source=baseline.engine
rejected(source,'dsh-11-aba',{'EFFORT':2},'route','downstream')
rejected(source,'dsh-12-aba',{'EFFORT':4},None,'Unsupported')
rejected(source,'dsh-13-aba',{'PLACE_DENSITY':0.5},None,'Unsupported')
candidate=experiment(source,'dsh-14-aba',{'EFFORT':2},'cts')
assert candidate.engine.physical_stage_index==4
finish(candidate)
work=candidate.engine.work
assert read(source.work/'verdict.json')['checks']['setup']['slackNs']=={'typical':1.0}
assert read(work/'verdict.json')['checks']['setup']['slackNs']=={'typical':1.2}
assert read(work/'attempt-change.json')['diff']=={'EFFORT':2}
assert read(work/'checkpoint-reuse.json')['stage']=='cts'
assert read(next((work/'steps/route').glob('*/effective-parameters.json')))=={'EFFORT':2}
assert 'adapterParameters' not in read(source.work/'input/config.json')
rejected(candidate.engine,'dsh-15-aba',{'EFFORT':2},None,'Unchanged')
full=experiment(candidate.engine,'dsh-16-aba',{'LEVEL':0.5})
assert full.engine.physical_stage_index==0 and not (full.engine.work/'checkpoint-reuse.json').exists()
assert full.engine.config['adapterParameters']=={'route':{'EFFORT':2},'synthesis':{'LEVEL':0.5}}
finish(full)
(source.work/read(source.work/'verdict.json')['verification_receipt']).write_text('{}')
rejected(source,'dsh-17-aba',{'EFFORT':1},None,'independent verification')

# A fresh supervised run must use the registered repair rules and roll back
# only as far as the stage whose tool consumes the changed parameter.
from controller_runtime import ACTION_PROVENANCE
from tool_runtime import save
route = profile['adapters']['route']
route['repairParameters'] = {'EFFORT':dict(type='integer',min=1,max=3)}
route['scriptContent'] = route['scriptContent'].replace("artifacts = {}",
    "if request['parameters'].get('EFFORT') != 2: sys.exit(7)\\nartifacts = {}")
bridge = Bridge()
bridge.execute('begin',dict(begin,tag='repair',model_supervised=True))
def authorize(phase, name, action='stage'):
    ref='input-lock.json' if phase=='input' else ('route' if phase=='failure' else phase)+'-execution.json'
    ACTION_PROVENANCE.set(dict(source='external-api',request_id='read-'+name))
    result=bridge.execute('review',dict(phase=phase,findings='read sealed evidence',
        evidence_refs=['attempt-01/'+ref],decision=dict(action=action,stage=name,reason='test tool parameter')))
    assert not result.get('blocked'),result
    ACTION_PROVENANCE.set(dict(source='external-api',request_id='execute-'+name))

previous='input'
for stage in STAGES:
    authorize(previous,stage)
    result=bridge.execute('stage',{'name':stage})
    if stage=='route':
        assert result['returncode']==7,result
        break
    assert result['passed'],result
    previous=stage
state=bridge.state()
assert state['automatic_repair'] is None and set(state['repair_parameters'])=={'EFFORT'}
assert state['repair_observation']['stage']=='route'
authorize('failure','retry','restart')
blocked=bridge.execute('restart',dict(changes={'PLACE_DENSITY':0.4}))
assert blocked['failure_category']=='invalid_repair_parameters',blocked
result=bridge.execute('restart',dict(changes={'EFFORT':2},reason='increase effort'))
assert result['repair']['checkpoint']==dict(baseline_attempt=1,checkpoint_stage='cts'),result
assert bridge.engine.attempt==2
assert bridge.engine.config['adapterParameters']=={'route':{'EFFORT':2}}
assert not (bridge.engine.work/'verdict.json').exists()
bridge.close()
assert not set(sys.modules).intersection({'common','orfs_flow','orfs_adapter','orfs_control','orfs_review','checkpoints'})
"""], cwd=target, env=env, timeout=60, capture_output=True, text=True)
        self.assertEqual(result.returncode, 0, result.stderr[-1800:])

    @unittest.skipUnless(shutil.which('tclsh'), 'requires tclsh')
    def test_native_tcl_reports_layout_and_frozen_handoffs(self):
        import gzip
        import json

        work = self.engine.work
        config = read(work / 'input/config.json')
        payload = '中文 $var { [error injected] ; " \\ name\nline2'
        config['adapterParameters'] = {'synthesis': {'label': payload}}
        save(work / 'input/config.json', config)
        save(work / 'input-lock.json', {p.name: sha(p) for p in (work / 'input').iterdir()})
        spec = self.profile['adapters']['synthesis']
        spec.update(script='build.tcl', command=['tclsh', '{script}'],
                    preflight=['{python}', '-c', 'print("fixture-1")'],
                    scriptContent=r'''
if {$argc != 0 || ![file isfile $::chipgo::requestFile]} {error "incorrect protocol"}
set file [open [dict get $::chipgo::request outputFiles netlist] w]
fconfigure $file -encoding utf-8 -translation lf
puts -nonewline $file [dict get $::chipgo::request parameters label]
close $file
set file [open [lindex [dict get $::chipgo::request reportFiles] 0] w]
puts $file {WNS (ps) : -123.0}
close $file
set file [open [lindex [dict get $::chipgo::request reportFiles] 1] w]
puts $file {{"summary":{"power":2.3}}}
close $file
''')
        spec['binding'] = dict(
            driver='tcl', artifacts={'netlist':'label.out', 'constraints':'timing.rpt'},
            reports=[
                dict(file='timing.rpt',format='text',metrics=[
                    dict(key='setup_ns',unit='ns',corner='typical',field='WNS (ps)',scale=0.001)]),
                dict(file='stats.json',format='json',metrics=[
                    dict(key='power_w',unit='W',field=['summary','power'],scale=0.001)]),
            ],
            postprocess=dict(command=['{python}','{script}'],script='translate.py',scriptContent="""
from pathlib import Path
import json, sys
req = json.loads(Path(sys.argv[1]).read_text(encoding='utf8'))
path = Path(req['outputDir'])
(path/req['layoutFile']).write_text(json.dumps(dict(version=1,units=1000,die=[0,0,1000,1000],
    layers=['M1'],nets=[['signal',[[0,[1,2,3,4,5,6,7,8]]]]],instances=[['cell',1,2,3,4]])))
"""),
            layout={'file':'view.json','format':'chipgo-v1'},
        )
        from contextlib import nullcontext
        from physical_flow import execute_stage
        self.engine.stage_commands = lambda _: nullcontext()
        self.engine.flow_profile = self.profile
        self.engine.event = lambda stage, result: result
        result = execute_stage(self.engine, 'synthesis', self.flow)
        self.assertTrue(result['passed'],result)
        step = result['steps'][0]
        self.assertEqual((work / step['artifacts']['netlist']['path']).read_text(encoding='utf-8'), payload)
        self.assertEqual(step['postprocess']['returncode'],0)
        self.assertAlmostEqual(step['metrics'][0]['value'],-0.123)
        self.assertAlmostEqual(step['metrics'][1]['value'],0.0023)
        for metric in step['metrics']:
            self.assertEqual(metric['sha256'],sha(work/metric['report']))
        view = step['layoutView']
        self.assertEqual(sha(work/view['path']),view['sha256'])
        self.assertEqual(json.loads(gzip.decompress((work/view['path']).read_bytes()))['nets'][0][0],'signal')
        self.assertNotIn('layoutView',result['artifacts'])
        self.assertIn(view['path'], read(work/'checkpoints/synthesis.json')['files'])
        timing = self.flow.timing_results(self.engine)
        self.assertEqual(timing['corners'], {'typical': {'setup_ns': -0.123}})
        self.assertEqual(timing['source'], 'attempt-01/synthesis-execution.json')
        self.assertEqual(timing['violations'][0]['check'], 'setup_ns')
        from physical_flow import select_metrics
        self.engine.adapter = self.flow
        self.assertEqual(self.flow.metrics(self.engine)['setup_ns'], -0.123)
        self.assertAlmostEqual(self.flow.power_results(self.engine)['total_w'], 0.0023)
        selected = select_metrics(self.engine, 'synthesis', None)
        self.assertEqual({row['key'] for row in selected}, {'setup_ns', 'power_w'})
        self.flow.review_metrics(self.engine, 'synthesis', {'setup_ns':-0.123,'timing_corner':'typical'})
        with self.assertRaisesRegex(ValueError, 'METRIC_VALUE_MISMATCH'):
            self.flow.review_metrics(self.engine, 'synthesis', {'setup_ns':0.123})
        with self.assertRaisesRegex(ValueError, 'current run'):
            select_metrics(self.engine, 'synthesis', ['other:1:synthesis:setup_ns'])
        report = work / step['metrics'][0]['report']
        original = report.read_bytes()
        report.write_text('modified')
        with self.assertRaisesRegex(ValueError, 'Unverified stage measurements'):
            select_metrics(self.engine, 'synthesis', None)
        report.write_bytes(original)
        save(work/'synthesis-execution.json', {'metrics':[{**step['metrics'][0], 'value': 100}]})
        self.assertIsNone(self.flow.timing_results(self.engine)['source'])

    def test_postprocessor_cannot_hide_failed_tool_or_manufacture_success(self):
        spec=self.profile['adapters']['synthesis']
        spec['binding']={'postprocess':dict(script='convert.py',command=['{python}','{script}'],
            scriptContent='raise SystemExit(13)')}
        spec['command']=['{python}','-c','pass']
        result=self.flow.run_stage(self.engine,'synthesis')
        self.assertFalse(result['passed'])
        self.assertEqual(result['steps'][0]['postprocess']['returncode'],13)
        self.assertEqual(result['steps'][0]['wrapperExitCode'],0)
        spec=self.profile['adapters']['floorplan']
        spec.update(inputs={},command=['{python}','-c','raise SystemExit(17)'],
                    binding=self.profile['adapters']['synthesis']['binding'])
        result=self.flow.run_stage(self.engine,'floorplan')
        self.assertEqual(result['returncode'],17)
        self.assertNotIn('postprocess',result['steps'][0])

    def test_mapped_reports_reject_missing_ambiguous_nonfinite_and_external_data(self):
        from adapter_tool import stage_report
        from script_adapter import artifact

        folder=self.engine.work
        binding={'artifacts':{},'reports':[dict(file='timing.rpt',format='text',metrics=[
            dict(key='setup_ns',field='WNS',unit='ns',corner='typical')])]}
        for body in ['hold WNS: 1', 'WNS: 1\nWNS: -1', 'WNS: NaN', 'WNS: 1e999', 'WNS: 9 ns']:
            (folder/'timing.rpt').write_text(body)
            with self.assertRaises(ValueError):
                stage_report(binding,folder,artifact)
        binding['reports'][0]['file']='../manifest.json'
        with self.assertRaisesRegex(ValueError,'artifact path'):
            stage_report(binding,folder,artifact)

    def test_bad_view_is_not_signoff_and_does_not_break_stage(self):
        spec=self.profile['adapters']['synthesis']
        spec['binding']={'layout':{'file':'broken.json','format':'chipgo-v1'}}
        result=self.flow.run_stage(self.engine,'synthesis')
        self.assertTrue(result['passed'],result)
        self.assertIn('layoutWarning',result['steps'][0])
        self.assertNotIn('layoutView',result['steps'][0])
        self.assertFalse((self.engine.work/'verdict.json').exists())

    def test_restore_copies_only_sealed_stage_files_and_receipts(self):
        engine = self.engine
        stage = engine.work / 'steps/synthesis'
        report = stage / 'nested/result.json'
        save(report, {'ok': True})
        (stage / 'empty.log').touch()
        save(engine.work / 'synthesis-execution.json', {'passed': True})
        engine.physical_stage_index = 1
        handoff = {'report': {'path': report.relative_to(engine.work).as_posix(), 'sha256': sha(report)}}
        self.flow.publish(engine, 'synthesis', 'succeeded', {'artifacts': handoff})
        (stage / 'later-note.txt').write_text('added after sealing')
        selection = {'baseline_attempt': 1, 'checkpoint_stage': 'synthesis'}
        target = engine.job / 'attempt-02'
        save(target / 'input-lock.json', read(engine.work / 'input-lock.json'))
        with patch('script_adapter.time.time_ns', return_value=1796629627123456789):
            receipt = self.flow.restore(engine, target, selection, engine.job)
        self.assertEqual(read(target / 'checkpoint-reuse.json')['reused_at_ms'], 1796629627123)
        self.assertEqual(receipt['completed'], 1)
        restored = target / 'steps/synthesis'
        self.assertEqual(sha(restored / 'nested/result.json'), sha(report))
        self.assertEqual((restored / 'empty.log').read_bytes(), b'')
        self.assertFalse((restored / 'later-note.txt').exists())
        self.assertEqual(read(target / 'synthesis-execution.json'), {'passed': True})
        self.assertEqual(read(target / 'handoffs.json'), handoff)

        (stage / 'empty.log').write_text('changed')
        retry = engine.job / 'attempt-03'
        save(retry / 'input-lock.json', read(target / 'input-lock.json'))
        with self.assertRaisesRegex(ValueError, 'evidence changed'):
            self.flow.restore(engine, retry, selection, engine.job)
        self.assertFalse((retry / 'checkpoint-reuse.json').exists())

    def test_repair_only_reuses_upstream_stages_and_bounds_values(self):
        adapter = self.profile['adapters']['route']
        adapter['repairParameters'] = {'FILLERS': {'type': 'integer', 'min': 0, 'max': 1}}
        self.engine.config = {}
        values, prefix = self.flow.plan_repair(self.engine, {'FILLERS': 1})
        self.assertEqual(values, {'route': {'FILLERS': 1}})
        self.assertEqual(prefix[-1], 'cts')
        for changes in ({'FILLERS': 2}, {'FILLERS': 0.5}, {'CLOCK_PERIOD': 40}):
            with self.assertRaises(ValueError):
                self.flow.plan_repair(self.engine, changes)

    def test_registered_probe_emits_measurements_without_publishing_handoffs(self):
        import time

        spec = self.profile['adapters']['route']
        spec['inputs'] = {}
        spec['probeCommand'] = [
            sys.executable,
            '-c',
            "import json,pathlib,sys;r=json.load(open(sys.argv[1]));p=pathlib.Path(r['outputDir']);"
            "(p/'probe.rpt').write_text('2');(p/'result.json').write_text(json.dumps({'metrics':["
            "{'key':'overflow','value':r['parameters']['level'],'unit':'tracks','report':'probe.rpt'}]}))",
        ]
        receipt, _ = self.flow.invoke(
            self.engine, 'route_probe', 'route', 'fixture', {}, time.monotonic() + 10, {'level': 2}
        )
        self.assertEqual(self.flow.route_probe_adapter(), 'route')
        self.assertEqual(receipt['metrics'][0]['value'], 2)
        self.assertEqual(receipt['artifacts'], {})
        self.assertFalse((self.engine.work / 'handoffs.json').exists())

    def test_license_preflight_and_version_changes(self):
        adapter = self.profile['adapters']['synthesis']
        for argv in (
            [sys.executable, '-c', 'raise SystemExit(3)'],
            [sys.executable, '-V'],
            ['missing-chipgo-fixture-executable'],
        ):
            with self.subTest(argv=argv):
                adapter['preflight'] = argv
                with self.assertRaisesRegex(ValueError, 'synthesis: preflight'):
                    self.flow.probe('synthesis', self.engine.job, 2)
                self.assertTrue((self.engine.job / 'synthesis-preflight.json').is_file())

    def test_budget_timeout_and_cancellation_have_distinct_receipts(self):
        log = self.engine.work / 'process.log'
        argv = [sys.executable, '-c', 'import time; time.sleep(10)']
        self.assertEqual(command(argv, log, 0.1, cores=1)['failure_category'], 'timeout')
        flag = self.engine.job / 'cancelled'
        flag.touch()
        with patch.dict('os.environ', EDA_CANCEL_FILE=str(flag)):
            self.assertEqual(command(argv, log, 3, cores=1)['failure_category'], 'cancelled')

    def test_rom_digest_is_checked_before_tool_execution(self):
        image = self.engine.work / 'input/weight.hex'
        image.write_text('aa')
        spec = self.profile['adapters']['synthesis']
        spec['memoryImages'] = {'weight.hex': 'compiled_weights'}
        library = self.engine.job / 'compiled.hex'
        library.write_text('bb')
        self.profile['technology']['files'] = {'compiled_weights': str(library)}
        save(
            self.engine.job / 'manifest.json',
            {'tool_identity': {'files': {'compiled_weights': sha(library)}}},
        )
        result = self.flow.run_stage(self.engine, 'synthesis')
        self.assertIn('ROM input differs from synthesis snapshot', result['error'])
        self.assertFalse((self.engine.work / 'steps/synthesis/0-synthesis/tool.log').exists())

    def test_zero_exit_with_missing_report_fails_stage(self):
        self.profile['adapters']['synthesis']['command'] = [sys.executable, '-c', 'pass']
        receipt = self.flow.run_stage(self.engine, 'synthesis')
        self.assertFalse(receipt['passed'])
        self.assertEqual(receipt['steps'][0]['adapter'], 'synthesis')
        self.assertIn('result.json', receipt['error'])
        execution = read(self.engine.work / 'steps/synthesis/0-synthesis/execution.json')
        self.assertEqual(execution['returncode'], 0)

    def test_changed_downstream_adapter_only_invalidates_its_prefix(self):
        previous = read(self.engine.job / 'manifest.json')
        current = copy.deepcopy(previous)
        self.profile['adapters']['placement']['version'] = 'fixture-2'
        self.assertTrue(self.flow.compatible(previous, current, 'floorplan'))
        self.assertFalse(self.flow.compatible(previous, current, 'placement'))
        current['task'] = {'requirements': {'definition': {'physical': {'die_area_um': [0, 0, 20, 20]}}}}
        self.assertFalse(self.flow.compatible(previous, current, 'synthesis'))
        del current['task']
        current['tool_identity']['files'] = {'liberty': 'changed'}
        self.assertFalse(self.flow.compatible(previous, current, 'synthesis'))

    def test_independent_checks_bind_all_corners_hashes_and_contract(self):
        artifact_file = self.engine.work / 'delivery'
        artifact_file.write_text('checked artifact')
        handoffs = {
            role: dict(path=artifact_file.name, sha256=sha(artifact_file))
            for role in ('layout', 'netlist', 'parasitics', 'constraints')
        }
        save(self.engine.work / 'handoffs.json', handoffs)
        save(self.engine.work / 'signoff-execution.json', dict(passed=True, handoffs=handoffs))
        folder = self.engine.work / 'verify-test'
        folder.mkdir()
        source = folder / 'checker.rpt'
        source.write_text('checked')
        report = dict(
            artifactHashes={role: row['sha256'] for role, row in handoffs.items()},
            checks={
                key: dict(
                    report=source.name, sha256=sha(source), passed=True, slackNs={'typical': 1}, violations=0
                )
                for key in ('setup', 'hold', 'electrical', 'antenna', 'drc', 'lvs')
            },
        )
        report.update(
            verifiedDesign=dict(top='test', clock='clk', periodNs=20, sdc=None),
            inputManifestSha256=sha(self.engine.work / 'input-lock.json'),
        )
        with patch.object(
            self.flow, 'invoke', return_value=({'returncode': 0, 'report': 'verify-test/result.json'}, report)
        ):
            self.assertEqual(self.flow.verify(self.engine)['result_status'], 'TEST_ONLY')
            for key, value in [
                ('drc', {'violations': 3}),
                ('hold', {'slackNs': {}}),
                ('antenna', {'sha256': 'changed'}),
            ]:
                with self.subTest(check=key), patch.dict(report['checks'][key], value):
                    verdict = self.flow.verify(self.engine)
                    self.assertEqual(verdict['result_status'], 'FAIL')
                    self.assertTrue(any(key in item for item in verdict['failures']))
            with patch.dict(report['verifiedDesign'], periodNs=100):
                self.assertEqual(self.flow.verify(self.engine)['result_status'], 'FAIL')
            with patch.dict(report['checks']['hold'], slackNs={}):
                unknown = self.flow.verify(self.engine)
                self.assertIsNone(unknown['checks']['hold']['accepted'])
                self.assertTrue(unknown['checks']['setup']['accepted'])
            report['artifactHashes'] = {'layout': 'different'}
            self.assertFalse(self.flow.verify(self.engine)['passed'])

from pathlib import Path
import sys
import tempfile
import unittest
from unittest.mock import patch

sys.path.insert(0,str(Path(__file__).resolve().parents[1]))
from common import read, save, sha
from stage_artifacts import initialize, index_stage, snapshot_tools
from project_stage_records import ProjectStages


class StageArtifactsTests(unittest.TestCase):
    def test_snapshot_reads_environment_from_linux_image_on_every_host(self):
        with tempfile.TemporaryDirectory() as directory, \
             patch('stage_artifacts.ENVIRONMENT', '/tools/orfs/env.sh'), \
             patch('stage_artifacts.subprocess.run', side_effect=FileNotFoundError) as run:
            with self.assertRaises(FileNotFoundError):
                snapshot_tools(Path(directory))
            self.assertEqual(run.call_args.args[0][-3:], ['-C', '/tools/orfs', 'env.sh'])

    def test_project_keeps_failed_attempt_and_references_checkpoints(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            project = root/'source'
            project.mkdir()
            job = root/'dsh-example'
            first, second = job/'attempt-01', job/'attempt-02'
            publisher = ProjectStages(dict(root=project,engineRun=r'D:\runs\dsh-example',
                                           runId='run-example'),job)
            for work in (first,second):
                initialize(work)
            for stage in ('cts', 'route'):
                index_stage(first,{'DESIGN_NAME':'top'},stage,project=publisher,status='not_run')
            results = first/'implementation/results/nangate45/top/base'
            results.mkdir(parents=True)
            checkpoint = results/'4_cts.odb'
            checkpoint.write_bytes(b'checkpoint')
            raw = first/'implementation/logs/nangate45/top/base/4_1_cts.json'
            save(raw, {'cts__timing__hold__ws': 0.0})
            (first/'route-commands.jsonl').write_text('{"argv":["docker","run","test","route"]}\n')
            tools = first/'stage-toolchain'
            (tools/'scripts').mkdir(parents=True)
            (tools/'scripts/cts.tcl').write_text('# CTS')
            with patch('stage_artifacts.snapshot_tools',return_value=tools):
                index_stage(first,{'DESIGN_NAME':'top'},'cts',project=publisher,status='completed')
                index_stage(first,{'DESIGN_NAME':'top'},'route',project=publisher,status='failed',
                            result={'returncode':1,'failure_category':'test_fault'})
            index_stage(second,{'DESIGN_NAME':'top'},'route',project=publisher,status='running')
            public = project/'.chipgo/runs/run-example'
            cts = public/'attempt-01/04-clock-tree'
            route = public/'attempt-01/05-routing'
            ref = read(route/'inputs/4_cts.odb.ref.json')
            self.assertEqual(ref['sha256'],sha(checkpoint))
            self.assertFalse((route/'inputs/4_cts.odb').exists())
            self.assertFalse((first/'stages/04-clock-tree/outputs/results/4_cts.odb').exists())
            self.assertEqual(ref['from_stage'],'cts')
            self.assertEqual(read(cts/'execution.json')['commands'][0]['argv'][-1],'route')
            metrics = {row['key']:row for row in read(cts/'metrics.json')['metrics']}
            self.assertEqual(metrics['hold_wns']['value'],0)
            self.assertEqual(metrics['setup_wns']['status'],'not_measured')
            self.assertEqual(read(route/'execution.json')['failure_category'],'test_fault')
            self.assertEqual(len(read(public/'run.json')['attempts']),2)
            rerun = root/'dsh-rerun'/'attempt-01'
            initialize(rerun)
            other = ProjectStages(dict(root=project,engineRun=str(rerun.parent),
                                       runId='run-rerun'),rerun.parent)
            index_stage(rerun,{'DESIGN_NAME':'top'},'route',project=other,status='not_run')
            self.assertEqual(read(route/'metrics.json')['status'],'failed')
            self.assertTrue((project/'.chipgo/runs/run-rerun/attempt-01/05-routing/metrics.json').is_file())

    def test_handoff_and_fresh_verdict_are_independent_files(self):
        with tempfile.TemporaryDirectory() as directory:
            work=Path(directory)
            initialize(work)
            root=work/'stages'
            self.assertEqual(len([p for p in root.iterdir() if p.is_dir()]),7)
            results=work/'implementation/results/nangate45/top/base'
            results.mkdir(parents=True)
            clock=results/'4_cts.odb'
            clock.write_bytes(b'clock tree')
            (results/'5_route.odb').write_bytes(b'routed')
            tools=work/'stage-toolchain'
            (tools/'scripts').mkdir(parents=True)
            (tools/'scripts/cts.tcl').write_text('clock_tree_synthesis')
            with patch('stage_artifacts.snapshot_tools',return_value=tools):
                for name in ('cts','route'):
                    index_stage(work,{'DESIGN_NAME':'top'},name)
                cts=root/'04-clock-tree'
                route=root/'05-routing'
                self.assertEqual(read(cts/'manifest.json')['files']['outputs/results/4_cts.odb']['sha256'],sha(clock))
                self.assertTrue((cts/'scripts/cts.tcl').is_file())
                self.assertFalse((cts/'outputs/results/5_route.odb').exists())
                copy=route/'inputs/4_cts.odb'
                self.assertEqual(copy.read_bytes(),clock.read_bytes())
                copy.write_bytes(b'edited')
                self.assertEqual(clock.read_bytes(),b'clock tree')
                for passed in (False,True):
                    save(work/'verdict.json',{'passed':passed})
                    index_stage(work,{'DESIGN_NAME':'top'},'signoff')
                    self.assertEqual(read(root/'07-delivery-acceptance/outputs/verdict.json')['passed'],passed)

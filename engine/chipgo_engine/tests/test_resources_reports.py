import sys
from pathlib import Path
import unittest
from unittest.mock import patch
import tempfile
import subprocess
import uuid
sys.path.insert(0,str(Path(__file__).resolve().parents[1]))
from resources import resource_policy, docker_resources
from report_summary import summarize
from common import command, IMAGE, LOCAL_IMAGE, PINS, prepare_docker_command
from container_watch import MARKER, wrap_docker, merge_resource_records
from environment_support import docker_unavailable_reason

class EvidenceTests(unittest.TestCase):
    def test_cgroup_marker_follows_unterminated_tool_output_on_its_own_line(self):
        import json
        watcher = Path(__file__).resolve().parents[1] / 'container_watch.py'
        tool = [sys.executable, '-c', 'print("tool tail", end=""); raise SystemExit(7)']
        result = subprocess.run([sys.executable, watcher, json.dumps(tool)], capture_output=True, text=True, timeout=15)
        self.assertEqual(result.returncode, 7, result.stderr)
        lines = result.stdout.splitlines()
        self.assertEqual(len(lines), 2, result.stdout)
        tail, evidence = lines
        self.assertEqual(tail, 'tool tail')
        self.assertTrue(evidence.startswith(MARKER))
        self.assertEqual(json.loads(evidence[len(MARKER):])['childReturncode'], 7)

    def test_classic_store_uses_local_ids_but_keeps_the_lock_for_evidence(self):
        import json
        import common
        from orfs_flow import check_image
        from doctor import probe_simulators
        aliases = common.read(common.HERE/'docker-identities.json')
        physical = PINS['image_id']
        ids = {physical: aliases[physical]['config']}
        with tempfile.TemporaryDirectory() as tmp:
            deployment = Path(tmp)/'ids.json'
            deployment.write_text(json.dumps(ids))
            self.assertEqual(common.local_image_id(physical, deployment), ids[physical])
            with patch('doctor.LOCAL_IMAGE', ids[physical]), patch('doctor.subprocess.run', side_effect=RuntimeError('probe')) as probe:
                with self.assertRaisesRegex(RuntimeError, 'probe'):
                    probe_simulators()
                self.assertIn(ids[physical], probe.call_args.args[0])
            with patch('orfs_flow.LOCAL_IMAGE', ids[physical]), patch('orfs_flow.subprocess.run') as inspect:
                inspect.return_value.returncode = 0
                inspect.return_value.stdout = ids[physical]+' linux/arm64'
                with self.assertRaises(RuntimeError):
                    check_image()
                self.assertIn(ids[physical], inspect.call_args.args[0])
            self.assertEqual(PINS['image_id'], physical)
            deployment.write_text(json.dumps({physical:'sha256:'+'f'*64}))
            with self.assertRaises(ValueError):
                common.local_image_id(physical, deployment)

    def test_managed_simulators_require_timing_and_matching_icarus_runtime(self):
        from doctor import probe_simulators
        for verilator, compiler, runtime in [('4.038','13.0','13.0'), ('5.040','10.3','10.3'),
                                             ('5.040','13.0','11.0'), ('5.040','13.0','13.0')]:
            output = (f'Verilator {verilator} rev test\nIcarus Verilog version {compiler} (stable)\n'
                      f'Icarus Verilog runtime version {runtime} (stable)\n')
            result = subprocess.CompletedProcess([], 0, output, '')
            with self.subTest(versions=output), patch('doctor.subprocess.run', return_value=result) as run:
                if (verilator, compiler, runtime) == ('5.040','13.0','13.0'):
                    self.assertEqual(probe_simulators(),
                                     dict(verilator=verilator, iverilog=compiler, vvp=runtime))
                else:
                    with self.assertRaises(RuntimeError):
                        probe_simulators()
                self.assertIn('--timing', run.call_args.args[0][-1])

    def test_verilator_cache_is_bound_to_the_locked_runtime_image(self):
        from build_cache import identity
        with tempfile.TemporaryDirectory() as td:
            args = (Path(td), {'DESIGN_NAME':'top'}, [], {'cpp_sources':[]})
            key, record = identity(*args)
            self.assertEqual(record['image'], PINS['image_id'])
            with patch.dict(PINS, image_id='sha256:'+'f'*64):
                self.assertNotEqual(identity(*args)[0], key)

    def test_final_statistics_accept_both_yosys_column_orders(self):
        for row in ('228 DFF_X1',
                    'DFF_X1 228'):
            text='=== intermediate ===\n30938 $mux\nChip area for module intermediate: 12.5\n'
            text+='=== msh_chip_top ===\n  '+row+'\n  BUF_X2 1001\n'
            result=summarize(text)
            self.assertEqual(result['finalCellCounts'],{
                'DFF_X1':228,'BUF_X2':1001})
            self.assertIsNone(result['mappedArea'])
            self.assertNotIn('$mux',result['finalCellCounts'])

    def test_macro_area_missing_is_not_reported_as_complete_chip_area(self):
        partial="=== top ===\nArea for cell type \\sram is unknown!\nChip area for module top: 12.5\n"
        result=summarize(partial)
        self.assertIsNone(result['mappedArea'])
        self.assertEqual(result['partialMappedArea'],12.5)
        self.assertEqual(result['unknownAreaCellTypes'],['sram'])
        complete=summarize(partial+'=== final_top ===\nChip area for module final_top: 30.0\n')
        self.assertEqual(complete['mappedArea'],30)
        self.assertEqual(complete['unknownAreaCellTypes'],[])
    def test_watch_preserves_arguments_and_unknown_oom(self):
        import json
        original=['docker','run','--name','example','--entrypoint','sh',IMAGE,'-c','printf "%s" "a b 中文"']
        wrapped=wrap_docker(original,IMAGE)
        self.assertEqual(json.loads(wrapped[-1]),['sh',*original[-2:]])
        self.assertEqual(original[original.index('--entrypoint')+1],'sh')
        self.assertIsNone(merge_resource_records({'OOMKilled':False},None)['OOMObserved'])
        self.assertFalse(merge_resource_records({'OOMKilled':False},{'after':{'oom_kill':0},'oomKillDelta':0})['OOMObserved'])
        self.assertTrue(merge_resource_records({'OOMKilled':False},{'after':{'oom_kill':1},'oomKillDelta':1})['OOMObserved'])
    @patch.dict('os.environ', CHIPGO_DOCKER_USER='1001:1002')
    def test_offline_orfs_preserves_docker_identity_and_pin(self):
        original=['docker','run','--entrypoint','sh',IMAGE,'-c','true']
        argv=prepare_docker_command(original)
        self.assertEqual(argv[:8],['docker','run','--user','1001:1002','-e','HOME=/tmp',
                                    '--pull=never','--platform='+PINS['architecture']])
        self.assertIn(LOCAL_IMAGE,argv)
        self.assertNotIn(IMAGE,argv)
        explicit=prepare_docker_command([*original[:2],'--user','2001:2002',*original[2:]])
        self.assertEqual(explicit.count('--user'),1)
        self.assertEqual(explicit[explicit.index('--user')+1],'2001:2002')
        self.assertIn('--pull=never',explicit)

    @patch.dict('os.environ', CHIPGO_DOCKER_USER='')
    def test_offline_orfs_runs_by_pinned_image_id_without_a_pull(self):
        import json
        original=['docker','run','--entrypoint','sh',IMAGE,'-c','echo '+IMAGE]
        argv=prepare_docker_command(original)
        self.assertEqual(argv[:3],['docker','run','--pull=never'])
        self.assertIn('--platform='+PINS['architecture'],argv)
        self.assertNotIn(IMAGE,argv)
        self.assertIn(LOCAL_IMAGE,argv)
        self.assertEqual(json.loads(argv[-1]),['sh','-c','echo '+IMAGE])
        existing=prepare_docker_command([*original[:2],'--platform',PINS['architecture'],*original[2:]])
        self.assertIn('--platform',existing)
        self.assertNotIn('--platform='+PINS['architecture'],existing)
        for ref in (PINS['image'], PINS['image_id']):
            simulator=prepare_docker_command([*original[:4],ref,'-c','true'])
            self.assertIn('--platform='+PINS['architecture'],simulator)
            self.assertIn('--pull=never',simulator)
            self.assertIn(LOCAL_IMAGE,simulator)
            self.assertNotIn(PINS['image'],simulator)
        custom=['docker','run','--entrypoint','sh','another/image','-c','echo '+IMAGE]
        self.assertEqual(prepare_docker_command(custom),custom)
    @patch.dict('os.environ', {}, clear=True)
    def test_memory_reserve_and_cpu_bound(self):
        gib=1024**3
        p=resource_policy({'MemTotal':16*gib,'MemAvailable':14*gib},4)
        self.assertGreater(p['memoryMiB'],4096)
        self.assertLess(p['memoryMiB'],14*1024)
        self.assertEqual(p['cpus'],4)
        self.assertEqual(p['swapMiB'],0)
        with_swap=resource_policy({'MemTotal':16*gib,'MemAvailable':14*gib,'SwapFree':8*gib},4)
        self.assertEqual(with_swap['swapMiB'],4096)
        flags=docker_resources(with_swap)
        self.assertEqual(flags[flags.index('--memory-swap')+1],str(with_swap['memoryMiB']+4096)+'m')
        with self.assertRaises(RuntimeError):resource_policy({'MemTotal':16*gib,'MemAvailable':512*1024**2},4)

    def test_dedicated_host_can_use_all_cpus_and_keep_a_fixed_memory_reserve(self):
        gib = 1024**3
        memory = {'MemTotal': 123*gib, 'MemAvailable': 120*gib}
        with patch.dict('os.environ', {}, clear=True):
            self.assertEqual(resource_policy(memory, 16)['cpus'], 8)
        with patch.dict('os.environ', {'EDA_BUILD_JOBS': '16', 'CHIPGO_EDA_RESERVE_MIB': '4096'}):
            policy = resource_policy(memory, 16)
            self.assertEqual(policy['cpus'], 16)
            self.assertEqual(policy['memoryMiB'], 116*1024)
            self.assertEqual(resource_policy(memory, 12)['cpus'], 12)
            flags = docker_resources(policy)
            self.assertIn('EDA_BUILD_JOBS=16', flags)
            self.assertIn('OMP_NUM_THREADS=16', flags)
    def test_intermediate_rom_flops_are_not_reported_as_retained(self):
        r=summarize('created 8194 $dff\n=== rom ===\n 30938 $mux\n rc=124\n')
        self.assertEqual(r['finalCellCounts'],{'$mux':30938})
        self.assertIsNone(r['mappedArea'])
        self.assertEqual(r['errors'],[' rc=124'])
        self.assertEqual(len(summarize('Synthesis: Interrupted (SIGKILL)\nsubtool rc=1 ERROR: unsupported syntax')['errors']),2)

    @unittest.skipIf(docker_unavailable_reason(), docker_unavailable_reason())
    def test_named_container_exit_evidence_and_timeout_cleanup(self):
        with tempfile.TemporaryDirectory() as td:
            for code,timeout,script in [(7,30,'raise SystemExit(7)'),(124,1,'import time;time.sleep(30)')]:
                name='eda-resource-test-'+uuid.uuid4().hex
                result=command(['docker','run','--name',name,'--network','none','--entrypoint','python3',IMAGE,'-c',script],Path(td)/(name+'.log'),timeout)
                self.assertEqual(result['returncode'],code)
                self.assertFalse(result['container_state'].get('OOMKilled'))
                self.assertNotEqual(subprocess.run(['docker','inspect',name],capture_output=True).returncode,0)

    @unittest.skipIf(docker_unavailable_reason(), docker_unavailable_reason())
    def test_child_oom_is_retained_even_when_parent_returns_one(self):
        with tempfile.TemporaryDirectory() as td:
            name='eda-resource-test-'+uuid.uuid4().hex
            script='import subprocess,sys; r=subprocess.call([sys.executable,"-c","x=bytearray(256*1024**2)"]); raise SystemExit(1 if r else 0)'
            result=command(['docker','run','--name',name,'--network','none','--memory','96m','--memory-swap','96m','--entrypoint','python3',IMAGE,'-c',script],Path(td)/'oom.log',30)
            self.assertEqual(result['returncode'],1)
            self.assertTrue(result['container_state']['OOMObserved'])
            self.assertGreater(result['container_state']['CgroupMemoryEvents']['oomKillDelta'],0)

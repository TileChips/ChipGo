import os
import sys
from pathlib import Path
import unittest
import tempfile
import hashlib
import json
from unittest.mock import patch
sys.path.insert(0,str(Path(__file__).resolve().parents[1]))
from resources import cloud_limits, configure_swap, drc_policy, resource_policy
from parallel_drc import configure, file_hash, group_plan, grouped_run, merge_reports
from orfs_ssh_worker import environment
from common import IMAGE, prepare_docker_command

class BuildJobsTests(unittest.TestCase):
    def test_group_queue_respects_both_budgets(self):
        gds = 327923470
        self.assertEqual(group_plan(False,16,114000,gds),(1,1))
        self.assertEqual(group_plan(True,16,114000,gds),(17,8))
        self.assertEqual(group_plan(True,16,42*1024,gds),(17,3))
        self.assertEqual(group_plan(True,4,114000,gds),(17,2))
        self.assertEqual(group_plan(True,16,8000,gds),(1,1))
        self.assertEqual(group_plan(True,16,114000,2*1024**2),(2,2))

    def test_failed_group_prevents_publication_and_stops_siblings(self):
        from unittest.mock import Mock
        with tempfile.TemporaryDirectory() as tmp:
            folder = Path(tmp)
            gds = folder/'test.gds'
            gds.write_bytes(b'frozen')
            failed = Mock()
            failed.poll.return_value = 1
            sibling = Mock()
            sibling.poll.return_value = None
            target = folder/'drc.lyrdb'
            jobs = {name:('threads(4)',{name}) for name in ('metal1','contact3','vias')}
            with patch.dict(os.environ,{'CHIPGO_DRC_GDS_SHA256':file_hash(gds)}), \
                 patch('parallel_drc.make_jobs',return_value=jobs), \
                 patch('parallel_drc.subprocess.Popen',side_effect=[failed,sibling]) as launch:
                with self.assertRaisesRegex(RuntimeError,'metal1 failed'):
                    grouped_run(folder,b'',4,['in_gds='+str(gds),'report_file='+str(target)],3,2)
            self.assertEqual(launch.call_count,2)
            sibling.kill.assert_called_once()
            self.assertFalse(target.exists())
            self.assertFalse((folder/'drc-groups.json').exists())

    def test_direct_cloud_openroad_uses_reserved_threads(self):
        base=['docker','run','--cpus','12','--entrypoint','/tools/bin/openroad',IMAGE]
        with patch.dict(os.environ,{'CHIPGO_SSH_PARALLEL':'1'}):
            for args in (['-exit','power.tcl'],['-threads','1','-exit','sta.tcl']):
                actual=json.loads(prepare_docker_command(base+args)[-1])
                self.assertEqual(actual.count('-threads'),1)
                self.assertEqual(actual[actual.index('-threads')+1],'12')
            preview=['-threads','1','-python','/layout-export.py']
            self.assertEqual(json.loads(prepare_docker_command(base+preview)[-1])[1:],preview)
    def test_small_drc_does_not_starve_large_arrays_or_override_site_limit(self):
        self.assertEqual(drc_policy({'cpus':16},True,358000,[0,0,50,50])['cpus'],4)
        self.assertEqual(drc_policy({'cpus':2},True,358000,[0,0,50,50])['cpus'],2)
        self.assertEqual(drc_policy({'cpus':16},True,358000,[0,0,900,900])['cpus'],16)
        self.assertEqual(drc_policy({'cpus':16},True,900000,[0,0,50,50])['cpus'],16)

    def test_ssh_auto_budget_and_site_cap(self):
        mem = {'MemTotal':128*1024**3,'MemAvailable':120*1024**3}
        with tempfile.TemporaryDirectory() as tmp, patch.dict(os.environ,{},clear=True):
            root = Path(tmp)
            with patch.dict(os.environ,environment(root,'orfs')):
                self.assertEqual(resource_policy(mem,32)['cpus'],32)
            (root/'resource-policy.json').write_text('{"maxCpus":5}')
            with patch.dict(os.environ,environment(root,'orfs')):
                self.assertEqual(resource_policy(mem,32)['cpus'],5)

    def test_cloud_budget_observes_parent_and_child_limits(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            leaf = root/'job'
            leaf.mkdir()
            (root/'cpu.max').write_text('600000 100000')
            (leaf/'cpu.max').write_text('max 100000')
            (leaf/'memory.max').write_text(str(8192*1024**2))
            (leaf/'memory.current').write_text(str(2048*1024**2))
            self.assertEqual(cloud_limits(16,65536,50000,leaf,root),(6,8192,6144))

    def test_thread_override_requires_pinned_deck_and_only_replaces_worker_count(self):
        deck = b'deep\nthreads(4)\nmetal.width(1).output("width")\n'
        digest = hashlib.sha256(deck).hexdigest()
        self.assertEqual(configure(deck,digest,'16'),deck.replace(b'threads(4)',b'threads(16)'))
        with self.assertRaisesRegex(ValueError,'SHA-256'):
            configure(deck+b'\n',digest,'16')

    def test_incomplete_or_duplicate_rule_groups_cannot_publish_a_merged_report(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            a,b = root/'a.lyrdb',root/'b.lyrdb'
            fragment = ('<report-database><description>FreePDK45</description><top-cell>top</top-cell>'
                        '<tags/><categories><category><name>{}</name></category></categories>'
                        '<cells/><items/></report-database>')
            a.write_text(fragment.format('A'))
            for name,error in [('A','both groups'),('B','Incomplete')]:
                b.write_text(fragment.format(name))
                with self.assertRaisesRegex(ValueError,error):
                    merge_reports([a,b],root/'merged.lyrdb')
                self.assertFalse((root/'merged.lyrdb').exists())

    def test_admitted_swap_cap_reserves_half_of_available_swap(self):
        mem={'MemTotal':16*1024**3,'MemAvailable':14*1024**3,'SwapFree':40*1024**3}
        with patch.dict(os.environ,{},clear=True):
            self.assertEqual(resource_policy(mem,4)['swapMiB'],5530)
            configure_swap({'harness':{'resource_admission':{'swap_limit_mib':24000}}})
            self.assertEqual(resource_policy(mem,4)['swapMiB'],20480)

    def test_cap_preserves_memory_admission(self):
        mem={'MemTotal':16*1024**3,'MemAvailable':14*1024**3}
        with patch.dict(os.environ,{'EDA_BUILD_JOBS':'2'}):
            result=resource_policy(mem,32)
            self.assertEqual(result['cpus'],2)
            self.assertEqual(result['memoryMiB'],14*1024-(16*1024//5))
        with patch.dict(os.environ,{'EDA_BUILD_JOBS':'16'}):
            self.assertEqual(resource_policy(mem,32)['cpus'],7)
            remote_mem={'MemTotal':64*1024**3,'MemAvailable':60*1024**3}
            self.assertEqual(resource_policy(remote_mem,32)['cpus'],16)
        for value in ('0','-1','2.0',''):
            with patch.dict(os.environ,{'EDA_BUILD_JOBS':value}):
                with self.assertRaisesRegex(RuntimeError,'EDA_BUILD_JOBS'):resource_policy(mem,32)

if __name__=='__main__':unittest.main()

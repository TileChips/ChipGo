"""Toolchain switching must preserve native evidence and isolate execution identities."""
import base64
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import patch

from common import HERE, read, save
import orfs_flow
from toolchain import LOCK, apply_assets, checkpoint_names, check_versions, expose_checkpoints


class ToolchainProfiles(unittest.TestCase):
    def test_selected_image_paths_and_version_guards_in_fresh_engine(self):
        lock = dict(LOCK, root='/new/flow', tools={'openroad':'/opt/bin/road'},
                    image_id='sha256:'+'1'*64, simulation_image_id='sha256:'+'2'*64,
                    targets={'route':'routing'})
        env = dict(os.environ, CHIPGO_TOOLCHAIN_B64=base64.b64encode(json.dumps(lock).encode()).decode())
        probe = """
from common import IMAGE, PINS, prepare_docker_command
from physical_flow import registered_adapter
from orfs_flow import STAGE_TARGETS
from toolchain import LOCK, OPENROAD, YOSYS
assert OPENROAD=='/opt/bin/road' and YOSYS.startswith('/new/flow/')
assert STAGE_TARGETS['route']=='routing'
for ref,key in [(IMAGE,'image_id'),(PINS['simulation_image'],'simulation_image_id')]:
    cmd=prepare_docker_command(['docker','run','--entrypoint','bash',ref,'-c','true'])
    assert PINS[key] in cmd and '--pull=never' in cmd
flow=dict(id='orfs',version=PINS['image_id'],toolchain=dict(id='lab',lock=LOCK))
assert registered_adapter(flow,2) is None
flow['toolchain']['lock']=dict(LOCK,root='/other')
try: registered_adapter(flow,2)
except ValueError: pass
else: raise AssertionError('accepted another toolchain with the same image')
"""
        env['CHIPGO_ORFS_PROFILE']='orfs'
        subprocess.run([sys.executable,'-c',probe],env=env,cwd=HERE,check=True,timeout=30)

    def test_asset_and_version_mismatches_fail_closed(self):
        with patch.dict(LOCK, requires={'openroad':'2.3'},platformHashes={'test':{'lib':'a'*64}}):
            check_versions({'openroad':'OpenROAD 2.3'})
            with self.assertRaises(ValueError):
                check_versions({'openroad':'OpenROAD 2.30'})
            with self.assertRaises(ValueError):
                apply_assets('test',{'assetHashes':{'lib':'old','rules':'retained'}})

    def test_renamed_timing_and_drc_remain_bound_to_native_files(self):
        with tempfile.TemporaryDirectory() as tmp, patch.dict(LOCK,metricKeys={
                'finish__timing__setup__ws':'new_slack','detailedroute__route__drc_errors':'errors'}), \
                patch.object(orfs_flow,'FINISH_REPORT','sta.json'),patch.object(orfs_flow,'ROUTE_REPORT','r.json'):
            work=Path(tmp)
            config=dict(DESIGN_NAME='top',CLOCK_PERIOD=10)
            logs=orfs_flow.output_path(work,config,'logs')
            save(logs/'sta.json',dict(new_slack=-1.25,finish__timing__setup__ws=3))
            save(logs/'r.json',dict(errors=7))
            values,source=orfs_flow.read_flow_metrics(work,config,final=True)
            self.assertEqual(values['timing__setup__ws'],-1.25)
            self.assertEqual(values['route__drc_errors'],7)
            self.assertEqual(read(source)['new_slack'],-1.25)

    def test_checkpoint_rename_rejects_conflicts(self):
        with tempfile.TemporaryDirectory() as tmp,patch.dict(LOCK,checkpoints={'route.odb':'chip.odb'}):
            root=Path(tmp)
            names=checkpoint_names({'route':{'files':['route.odb']}})
            (root/'chip.odb').write_bytes(b'frozen')
            expose_checkpoints(root,names)
            self.assertEqual((root/'route.odb').read_bytes(),b'frozen')
            (root/'chip.odb').unlink()
            (root/'chip.odb').write_bytes(b'changed')
            with self.assertRaises(ValueError):
                expose_checkpoints(root,names)
            with self.assertRaises(ValueError):
                checkpoint_names({'route':{'files':['other.odb']}})

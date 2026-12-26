from pathlib import Path
import tempfile
from types import SimpleNamespace
import unittest
from unittest.mock import Mock, patch

from common import IMAGE, PINS, save, sha
from idle_resume import park, restore
from runtime import DesktopEngine


class IdleResumeTests(unittest.TestCase):
    def test_restores_existing_attempt_and_refuses_modified_evidence(self):
        with tempfile.TemporaryDirectory() as tmp:
            job=Path(tmp).resolve()
            work=job/'attempt-02'
            config={'DESIGN_NAME':'example'}
            save(work/'input/config.json',config)
            save(job/'admitted-input/config.json',config)
            save(work/'input-lock.json',{'config.json':sha(work/'input/config.json')})
            save(job/'desktop-task.json',{'sessionId':'fixture'})
            save(job/'manifest.json',dict(image=IMAGE,pins=PINS,controller={},benchmark='example',mode='fixture',
                timeout_per_stage=200,max_attempts=4,inputs={'config.json':sha(job/'admitted-input/config.json')},
                tool_identity={'platform':PINS['platform'],'image_id':'pinned'}))
            save(work/'verdict.json',{'passed':False,'result_status':'FAIL'})
            (job/'events.jsonl').write_text('{"index":1}\n',encoding='utf-8')
            engine=DesktopEngine.__new__(DesktopEngine)
            engine.job=job
            engine.config=config
            engine.work=work
            engine.attempt=2
            engine.stage_index=3
            engine.physical_stage_index=6
            engine.phase='independent_verify'
            engine.failed=True
            engine.latest_checkpoint=None
            engine.started=10
            engine.recovery_job=None
            bridge=SimpleNamespace(engine=engine,plan=['flow'],reviewed={'failure'},repairs=set(),functional_ok=True,
                functional_deferred=False,frontend_feedback=None,verdict={'passed':False},recovery_run=True,close=Mock())
            receipt=park(bridge)
            reopened=SimpleNamespace(state=lambda: {'attempt':reopened.engine.attempt})
            with patch.object(DesktopEngine,'check_toolchain'),patch.object(DesktopEngine,'start_desktop_worker'):
                recovered=restore(reopened,DesktopEngine.__new__(DesktopEngine),job,receipt['sha256'],'fixture')
                self.assertEqual(recovered['state']['attempt'],2)
                self.assertEqual(reopened.reviewed,{'failure'})
                self.assertFalse(reopened.verdict['passed'])
                self.assertTrue(reopened.recovery_run)
                self.assertEqual(reopened.engine.max_attempts,4)
                self.assertFalse((job/'attempt-03').exists())
                save(work/'input/config.json',{'DESIGN_NAME':'changed'})
                with self.assertRaisesRegex(ValueError,'evidence changed'):
                    restore(reopened,DesktopEngine.__new__(DesktopEngine),job,receipt['sha256'],'fixture')

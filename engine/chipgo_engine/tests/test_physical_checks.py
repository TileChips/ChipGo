import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

from common import read, save
from physical_checks import PhysicalChecks, electrical_checks, repeated_verification, verifier_identity


class PhysicalCheckTests(unittest.TestCase):
    def test_completed_check_reuses_only_identical_inputs_and_unmodified_evidence(self):
        with tempfile.TemporaryDirectory() as tmp:
            work=Path(tmp)/'attempt-01'
            def execute(argv,log,timeout,**kwargs):
                log.write_text('finished')
                (log.parent/'drc.lyrdb').write_text('four markers')
                return dict(returncode=0,seconds=12)
            with patch('physical_checks.command',side_effect=execute) as command:
                for ordinal,digest in ((1,'same'),(2,'same'),(3,'changed')):
                    out=work/f'verification-{ordinal:02d}'
                    out.mkdir(parents=True)
                    checks=PhysicalChecks(work,out,None,{'gds':{'sha256':digest}},0,project_progress=False)
                    result=checks.run('drc',['fixture'],out/'drc.log',(out/'drc.lyrdb',),600)
                    if ordinal==2:
                        self.assertEqual(result['seconds'],0)
                        self.assertEqual(result['saved_seconds'],12)
                        self.assertEqual(command.call_count,1)
                self.assertEqual(command.call_count,2)
    def test_identical_failed_signoff_requires_new_evidence(self):
        with tempfile.TemporaryDirectory() as tmp:
            work=Path(tmp)
            verdict=dict(passed=False,verifier_identity=verifier_identity(),physical_timeout_seconds=3600,
                         physical_checks={'lvs_compare':{'status':'timeout'}})
            save(work/'verdict.json',verdict)
            self.assertTrue(repeated_verification(work,3600))
            self.assertFalse(repeated_verification(work,7200))
            verdict['physical_checks']['lvs_compare']['status']='cancelled'
            save(work/'verdict.json',verdict)
            self.assertFalse(repeated_verification(work,3600))

    def test_deadline_is_shared_and_timeout_keeps_preceding_evidence(self):
        with tempfile.TemporaryDirectory() as tmp:
            work=Path(tmp)/'attempt-01'
            out=work/'verification-01'
            out.mkdir(parents=True)
            drc=out/'drc.lyrdb'
            drc.write_text('test')
            checks=PhysicalChecks(work,out,3600,{'gds':{'sha256':'fixed'}},0)
            with patch('physical_checks.time.monotonic',side_effect=[650,650,650,650,650,700,700,700,700]), patch(
                'physical_checks.command',side_effect=[{'returncode':0,'seconds':10},{'returncode':124,'seconds':2950}]
            ) as command:
                checks.run('drc',['fixture'],out/'drc.log',(drc,),600)
                checks.outcome('drc','violations',count=4)
                with self.assertRaisesRegex(ValueError,'lvs_compare: timeout'):
                    checks.run('lvs_compare',['fixture'],out/'lvs.log',(out/'layout.lvsdb',),600)
                self.assertEqual([c.args[2] for c in command.call_args_list],[2950,2900])
            receipt=read(out/'physical-checks.json')
            self.assertEqual(receipt['checks']['drc']['count'],4)
            self.assertEqual(receipt['checks']['lvs_compare']['status'],'timeout')
            self.assertIn('verification-01/drc.lyrdb',receipt['checks']['drc']['evidence'])

    def test_electrical_metrics_fail_closed(self):
        metrics={'timing__drv__max_cap':1,'timing__drv__max_slew':0}
        self.assertEqual([row['status'] for row in electrical_checks(metrics,{}).values()],
                         ['passed','violations','unverified'])
        limits={'finish__timing__drv__max_fanout_limit':0}
        self.assertEqual(electrical_checks(metrics,limits)['max_fanout']['status'],'unverified')
        metrics['timing__drv__max_slew']=False
        self.assertEqual(electrical_checks(metrics,limits)['max_slew']['status'],'unverified')

    def test_fanout_uses_the_raw_violation_count(self):
        cases = [(0, 0, 'not_applicable', 0), (4, 0, 'violations', 4), (4, None, 'violations', 4),
                 (0, 8, 'passed', 0), (0, None, 'unverified', 0), (0, -1, 'unverified', 0),
                 (4.5, 8, 'unverified', None), (-1, 0, 'unverified', None), (False, 0, 'unverified', None)]
        for count, limit, status, measured in cases:
            with self.subTest(count=count, limit=limit):
                raw = {'finish__timing__drv__max_fanout':count, 'finish__timing__drv__max_fanout_limit':limit}
                result = electrical_checks({},raw)['max_fanout']
                self.assertEqual(result['status'],status)
                self.assertEqual(result['count'],measured)

    def test_report_parsing_consumes_the_shared_budget(self):
        with tempfile.TemporaryDirectory() as tmp:
            out=Path(tmp)
            checks=PhysicalChecks(out,out,30,{},0,project_progress=False)
            checks.record('lvs_report','completed',returncode=0,seconds=2)
            with patch('physical_checks.time.monotonic',side_effect=[29,31]):
                with self.assertRaisesRegex(TimeoutError,'lvs_report'):
                    with checks.parse_report('lvs_report'):
                        pass
            receipt=read(out/'physical-checks.json')['checks']['lvs_report']
            self.assertEqual(receipt['status'],'timeout')
            self.assertEqual(receipt['timeout_stage'],'lvs_report')

    def test_named_container_is_inspected_and_oom_is_recorded(self):
        with tempfile.TemporaryDirectory() as tmp:
            out=Path(tmp)
            checks=PhysicalChecks(out,out,None,{},0,project_progress=False)
            result=dict(returncode=137,seconds=2,container_state={'OOMObserved':True},container_removed=True)
            with patch('physical_checks.command',return_value=result) as command:
                with self.assertRaisesRegex(ValueError,'out_of_memory'):
                    checks.run('lvs_compare',['docker','run','--rm','--name','fixture'],out/'lvs.log',(),600)
            self.assertNotIn('--rm',command.call_args.args[0])
            receipt=read(out/'physical-checks.json')['checks']['lvs_compare']
            self.assertTrue(receipt['container_state']['OOMObserved'])
            self.assertTrue(receipt['container_removed'])

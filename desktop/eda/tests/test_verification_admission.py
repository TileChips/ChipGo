import os
import sys
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from common import ORFS_PLATFORMS, save, sha
from environment_support import docker_unavailable_reason
from verification_admission import eqy, formal_outcome, formal_times, proof_mounts, regression_fits, reuse, seal, valid_seal


class AdmissionTests(unittest.TestCase):
    def test_proof_mounts_follow_the_engine_user_and_clean_up_on_failure(self):
        with (tempfile.TemporaryDirectory() as directory, patch.dict(os.environ, CHIPGO_DOCKER_USER=''),
              patch('sys.platform', 'linux'), patch('os.getuid', return_value=1001, create=True),
              patch('os.getgid', return_value=1002, create=True),
              patch('subprocess.check_output', return_value=b'[]') as info):
            out = Path(directory)
            with self.assertRaises(TimeoutError), proof_mounts(out) as args:
                self.assertEqual(args[:4], ['--user', '1001:1002', '-e', 'HOME=/tmp'])
                self.assertEqual(args[-1], f'{next(out.iterdir())}:/scratch:rw')
                raise TimeoutError
            self.assertEqual(list(out.iterdir()), [])
            info.return_value = b'["name=rootless"]'
            with proof_mounts(out) as args:
                self.assertEqual(args[0], '--mount')
            info.reset_mock()
            os.environ['CHIPGO_DOCKER_USER'] = '1001:1002'
            with proof_mounts(out) as args:
                self.assertEqual(args[0], '-v')
                info.assert_not_called()
            self.assertEqual(list(out.iterdir()), [])

    @unittest.skipIf(docker_unavailable_reason(), docker_unavailable_reason())
    def test_eqy_uses_selected_cell_library_and_rejects_modified_data(self):
        for pdk, cell, clock_pin in (
            ('nangate45', 'DFF_X1', 'CK'),
            ('sky130hd', 'sky130_fd_sc_hd__dfxtp_1', 'CLK'),
            ('gf180', 'gf180mcu_fd_sc_mcu9t5v0__dffq_2', 'CLK'),
        ):
            technology = ORFS_PLATFORMS[pdk]
            with (self.subTest(pdk=pdk), tempfile.TemporaryDirectory() as directory,
                  patch('verification_admission.ORFS_PROFILE', technology['profile'])):
                attempt = Path(directory)/'attempt-01'
                source = attempt/'input'
                save(source/'config.json', dict(PDK=pdk, STD_CELL_LIBRARY=technology['library'],
                                               DESIGN_NAME='dut', CLOCK_PORT='clk', VERILOG_FILES=['dir::dut.v']))
                (source/'dut.v').write_text('module dut(input clk, a, output reg q); '
                                            'always @(posedge clk) q <= a; endmodule\n')
                mapped = attempt/'mapped.v'
                netlist = f'module dut(input clk, a, output q); {cell} ff(.{clock_pin}(clk), .D(a), .Q(q)); endmodule\n'
                mapped.write_text(netlist)
                proved = eqy(attempt, attempt/'formal-good', mapped, None, 60)
                self.assertTrue(proved['passed'], proved.get('error'))
                self.assertEqual(proved['partitions_proved'], 1)
                mapped.write_text(netlist.replace('.D(a)', ".D(1'b0)"))
                failed = eqy(attempt, attempt/'formal-bad', mapped, None, 60)
                self.assertEqual(failed['status'], 'counterexample')
                self.assertGreater(failed['partitions_failed'], 0)

    def test_proof_exit_does_not_conflate_resource_tool_or_assertion_failures(self):
        parts = {'partitions_failed':0,'partitions_errors':0}
        for execution, verdict, partitions, witness, pass_file, expected in (
            ({'returncode':124},{},parts,False,False,'timeout'),
            ({'returncode':137,'container_state':{'OOMKilled':True}},{},parts,False,False,'resource_exhausted'),
            ({'returncode':1},{'passed':False},{**parts,'partitions_errors':1},False,False,'tool_error'),
            ({'returncode':125},{},{**parts,'partitions_failed':1},True,False,'counterexample'),
            ({'returncode':2},{'status':'unsupported'},parts,False,False,'unsupported'),
            ({'returncode':0,'container_removed':False},{'passed':True},parts,False,True,'cleanup_error'),
            ({'returncode':0},{'passed':True},parts,False,True,'proved'),
        ):
            self.assertEqual(formal_outcome(execution, verdict, partitions, witness, pass_file), expected)

    def test_formal_phase_durations_follow_tool_milestones_across_midnight(self):
        with tempfile.TemporaryDirectory() as directory:
            out = Path(directory)
            (out/'execution.log').write_text('EQY 23:59:56 [/tmp/p] partition: starting process\n'
                                            'EQY  0:00:06 [/tmp/p] partition: finished\n')
            (out/'formal-events.jsonl').write_text('{"event":"solve_start","elapsed_seconds":20}\n'
                                                 '{"event":"solve_end","elapsed_seconds":32.7}\n')
            self.assertEqual(formal_times(out, {'cleanup_seconds':0.7}), {'partition':10,'solve':12.7,'cleanup':0.7})

    def test_fallback_requires_recent_increasing_progress_and_room(self):
        samples = [(30, 200, 30, 1000), (43, 400, 60, 1000)]
        self.assertTrue(regression_fits(samples, 0, 45, 150))
        self.assertFalse(regression_fits(samples, 0, 45, 110))
        self.assertFalse(regression_fits(samples, 0, 60, 150))
        self.assertFalse(regression_fits(samples[-1:], 0, 45, 150))
        self.assertFalse(regression_fits([(30, 200, 30, None), samples[-1]], 0, 45, 150))

    def test_reuse_receipt_invalidates_when_original_report_changes(self):
        with tempfile.TemporaryDirectory() as directory:
            job = Path(directory)
            a, b = job/'attempt-01', job/'attempt-02'
            proof = a/'synthesis-functional'/'proof.log'
            proof.parent.mkdir(parents=True)
            proof.write_text('tool output')
            seal(a, proof.parent, 'gate-A', {'passed':True}, [proof])
            self.assertIsNone(reuse(b, b/proof.parent.name, 'gate-B'))
            receipt = reuse(b, b/proof.parent.name, 'gate-A')
            self.assertEqual(receipt['reuse']['seal_sha256'], sha(proof.parent/'seal.json'))
            cached = b/proof.parent.name
            original_digest = sha(cached/'seal.json')
            self.assertEqual(reuse(b, cached, 'gate-A'), receipt)
            self.assertEqual(sha(cached/'seal.json'), original_digest)
            self.assertIsNotNone(valid_seal(job, cached/'seal.json', 'gate-A'))
            self.assertEqual(reuse(a, proof.parent, 'gate-A'), {'passed': True})
            proof.write_text('changed tool output')
            self.assertIsNone(valid_seal(job, b/proof.parent.name/'seal.json', 'gate-A'))


class RenewalTests(unittest.TestCase):
    def test_matching_frames_renew_beyond_legacy_caps_and_duplicates_stall(self):
        from verification_progress import Lease, formal_sample
        with tempfile.TemporaryDirectory() as directory:
            work=Path(directory)/'attempt-01'
            proof=work/'formal/proof/strategies/output'
            proof.mkdir(parents=True)
            seconds=[0]
            lease=Lease(work,work/'formal','formal_equivalence',54000,200,clock=lambda:seconds[0])
            self.assertEqual(lease.window,400)
            log=proof/'active-pdr.log'
            for frame in range(1,14):
                seconds[0]+=100
                log.write_text(f'{frame} : ... 10 11 9.32 sec T/O = 0 PRV = 0\n')
                self.assertIsNone(lease.observe(formal_sample(work/'formal',{})[0]))
            self.assertEqual(len(lease.gaps),12)
            self.assertEqual(lease.last,1300)
            log.write_text('13 : ... 10 11 100.23 sec T/O = 0 PRV = 0\n' * 10)
            seconds[0]+=399
            self.assertIsNone(lease.observe(formal_sample(work/'formal',{})[0]))
            self.assertEqual(lease.last,1300)
            seconds[0]+=1
            self.assertEqual(lease.observe(formal_sample(work/'formal',{})[0])['failure_category'],'verification_stalled')

    def test_recent_progress_changes_p90_and_phase_scope(self):
        from verification_progress import Lease, inherited_deadline
        with tempfile.TemporaryDirectory() as directory:
            work=Path(directory)/'attempt-01'
            work.mkdir()
            seconds=[0]
            with patch.dict('os.environ',{'EDA_BRIDGE_REQUEST_ID':'61'}):
                lease=Lease(work,work/'gate','gate_regression',clock=lambda:seconds[0])
                seconds[0]=75
                lease.observe({'checks':1})
                self.assertEqual(lease.window,300)
                self.assertIsNotNone(inherited_deadline(work,0))
            with patch.dict('os.environ',{'EDA_BRIDGE_REQUEST_ID':'62'}):
                self.assertIsNone(inherited_deadline(work,0))



if __name__ == '__main__':
    unittest.main()

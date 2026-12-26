import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

from accelerator_diagnosis import summarize
from common import read, save
from design_boundary import check_interface, measured_die_area, verified_interface


class DesignBoundary(unittest.TestCase):
    def test_declared_and_observed_boundary_rejects_debug_port_removal(self):
        with tempfile.TemporaryDirectory() as folder:
            root=Path(folder)
            job=root/'job'
            lock=root/'port-interface.json'
            task={'id':'task','version':1,'requirements':{'definition':{
                'physical':{'die_area_um':[0,0,900,900]},
                'benchmark':{'boundary':{'kind':'integration','ports':[
                    {'name':'clk','direction':'input','width':1,'role':'integration'},
                    {'name':'debug','direction':'output','width':1702,'role':'debug'}]}}}}}
            ports={'clk':{'direction':'input','bits':[2]},'debug':{'direction':'output','bits':list(range(3,1705))}}
            def attempt(n, actual):
                work=job/f'attempt-{n:02d}'
                flow=work/'input/runs/flow'
                save(flow/'05-yosys-jsonheader/top.h.json',{'modules':{'top':{'ports':actual}}})
                return work,check_interface(job,work,flow,'top',task,lock=lock)
            work,first=attempt(1,ports)
            save(job/'desktop-task.json',{'interfaceLock':str(lock)})
            self.assertTrue(first['passed'])
            self.assertTrue(verified_interface(work,'top',task))
            self.assertEqual(first['signal_pins'],1703)
            self.assertEqual(first['pins_by_role']['debug'],1702)
            self.assertEqual(first['area']['die_area_um'],[0,0,900,900])
            _,changed=attempt(2,{'clk':ports['clk']})
            self.assertFalse(changed['passed'])
            self.assertEqual(changed['differences']['removed'],['debug'])
            self.assertIn('debug',read(lock)['ports'])
            self.assertFalse(verified_interface(job/'attempt-02','top',task))

    def test_original_header_seeds_existing_task_after_recovery(self):
        with tempfile.TemporaryDirectory() as folder:
            root=Path(folder)
            old=root/'runs/old'
            task={'id':'task','version':1}
            save(old/'manifest.json',{'task':task,'inputs':{'top.v':'original'}})
            ports={'a':{'direction':'input','bits':[2]},'q':{'direction':'output','bits':[3]}}
            save(old/'attempt-01/input/runs/flow/05-yosys-jsonheader/top.h.json',{'modules':{'top':{'ports':ports}}})
            job=root/'runs/replacement'
            work=job/'attempt-01'
            flow=work/'input/runs/flow'
            save(flow/'05-yosys-jsonheader/top.h.json',{'modules':{'top':{'ports':{'a':ports['a']}}}})
            with patch('design_boundary.RUNTIME',root):
                result=check_interface(job,work,flow,'top',task,lock=root/'lock.json',history=['old'],
                                       input_hashes={'top.v':'changed'})
            self.assertFalse(result['passed'])
            self.assertEqual(result['differences']['removed'],['q'])
            self.assertEqual(read(root/'lock.json')['source']['run'],'old')

    def test_cancelled_admission_does_not_hide_a_later_observed_interface(self):
        with tempfile.TemporaryDirectory() as folder:
            root = Path(folder)
            task = {'id': 'task', 'version': 1}
            cancelled = root/'runs/cancelled'
            save(cancelled/'manifest.json', {'task': task, 'inputs': {'top.v': 'original'}})
            save(cancelled/'desktop-status.json', {'state': 'cancelled'})
            save(cancelled/'status.json', {'stage_index': 0, 'failed': False, 'attempt': 1,
                                          'last_event': {'phase': 'input_frozen', 'action': 'review'}})
            original = root/'runs/original'
            inputs = {'top.v': 'original', 'dependency.sv': 'original dependency'}
            save(original/'manifest.json', {'task': task, 'inputs': inputs})
            ports = {'clk': {'direction': 'input', 'bits': [2]}}
            header = '05-yosys-jsonheader/top.h.json'
            save(original/'attempt-01/input/runs/flow'/header, {'modules': {'top': {'ports': ports}}})
            job = root/'runs/replacement'
            work = job/'attempt-01'
            flow = work/'input/runs/flow'
            save(flow/header, {'modules': {'top': {'ports': ports}}})
            with patch('design_boundary.RUNTIME', root):
                result = check_interface(job, work, flow, 'top', task, lock=root/'allowed.json',
                                         history=['cancelled', 'original'], input_hashes=inputs)
                self.assertTrue(result['passed'])
                self.assertEqual(result['baseline']['run'], 'original')
                save(cancelled/'attempt-01/synthesis-execution.json', {'returncode': 1})
                rejected = check_interface(job, work, flow, 'top', task, lock=root/'rejected.json',
                                           history=['cancelled', 'original'], input_hashes=inputs)
                self.assertFalse(rejected['passed'])
                self.assertEqual(rejected['failure_category'], 'interface_evidence_missing')

    def test_repaired_workload_can_establish_first_mapped_interface(self):
        with tempfile.TemporaryDirectory() as folder:
            root = Path(folder)
            old = root/'runs/old'
            task = {'id':'trial','version':1}
            inputs = {'rtl/top.v':'original','tests/power/tb.sv':'broken'}
            save(old/'manifest.json', {'task':task,'inputs':inputs})
            job = root/'runs/replacement'
            work = job/'attempt-01'
            flow = work/'input/runs/flow'
            for attempt in (old/'attempt-01', work):
                save(attempt/'input/config.json',{'VERILOG_FILES':['dir::rtl/top.v']})
                save(attempt/'input/tests/power/workload.json',{'rtl_smoke':True})
            header = flow/'05-yosys-jsonheader/top.h.json'
            save(header, {'modules':{'top':{'ports':{'clk':{'direction':'input','bits':[2]}}}}})
            with patch('design_boundary.RUNTIME',root):
                for rtl, expected in [('different',False),('original',True)]:
                    result = check_interface(job,work,flow,'top',task,lock=root/'ports.json',history=['old'],
                        input_hashes={'rtl/top.v':rtl,'tests/power/tb.sv':'fixed'})
                    self.assertEqual(result['passed'],expected)

    def test_evidence_led_bottleneck(self):
        with tempfile.TemporaryDirectory() as folder:
            work=Path(folder)/'attempt-01'
            flow=work/'input/runs/flow'
            src=flow/'06-yosys-synthesis/top.pre-techmap.il'
            src.parent.mkdir(parents=True)
            final=work/'top.def'
            final.write_text('UNITS DISTANCE MICRONS 2000 ;\nDIEAREA ( 0 0 ) ( 180000 180000 ) ;\n')
            self.assertEqual(measured_die_area(final),([0,0,90,90],0.0005))
            src.write_text('module \\pe\n  cell $mul \\m\n  end\nend\nmodule \\top\n'
                           '  cell \\pe \\pe0\n  end\n  cell \\pe \\pe1\n  end\n  cell $mem_v2 \\scratch\n  end\n'+
                           ''.join(f'  cell $mux \\m{i}\n    connect \\S \\enable\n  end\n' for i in range(32))+'end\n')
            preview=summarize(work,'top')
            self.assertEqual(preview['bottleneck'],'unresolved')
            structure=preview['structure']
            self.assertEqual(structure['repeated_compute_modules'],[{'module':'pe','instances':2}])
            self.assertEqual(structure['memories'],1)
            self.assertEqual(structure['operators']['data_movement'],32)
            self.assertEqual(structure['broadcast_candidates'][0]['signal'],'enable')
            save(flow/'14-chipgo-pincapacity/pin-capacity.json',{'status':'infeasible','required':1703,'available':1600})
            measured=summarize(work,'top')
            self.assertEqual(measured['bottleneck'],'boundary-pins')
            self.assertEqual(measured['finding']['required'],1703)
            save(flow/'14-chipgo-pincapacity/pin-capacity.json',{'status':'feasible','required':1703,'available':2000})
            recovered=summarize(work,'top',verdict={'passed':True})
            self.assertEqual(recovered['bottleneck'],'unresolved')
            self.assertNotIn('finding',recovered)
            self.assertEqual(recovered['evidence'],[])
            self.assertEqual(recovered['structure'],structure)

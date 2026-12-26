"""Custom behavioral tests must actually execute assertions; absent markers fail."""
import json
from pathlib import Path
import shutil
import sys
import tempfile
import unittest
sys.path.insert(0,str(Path(__file__).resolve().parents[1]))
from functional import verify

@unittest.skipUnless(shutil.which('iverilog'),'Icarus required')
class ProjectBehavior(unittest.TestCase):
    def make(self,root,broken=False,marker=True):
        bench=root/'input';bench.mkdir()
        (bench/'custom.sv').write_text("module custom(input clock,rst,output reg [7:0] count);always @(posedge clock) if(rst)count<=0;else count<=count+8'd"+('2' if broken else '1')+";endmodule")
        (bench/'test.sv').write_text('module tb;reg clock=0,rst=1;wire[7:0] count;custom u(clock,rst,count);always #10 clock=~clock;initial begin @(posedge clock);#1;if(count!==0)$fatal;rst=0;@(posedge clock);#1;if(count!==1)$fatal;'+('$display("FUNCTIONAL_PASS");' if marker else '')+'$finish;end endmodule')
        (bench/'config.json').write_text(json.dumps(dict(DESIGN_NAME='custom',CLOCK_PORT='clock',CLOCK_PERIOD=20,VERILOG_FILES=['dir::custom.sv'])))
        (bench/'verification-contract.json').write_text(json.dumps(dict(testbench='test.sv',top='tb',pass_marker='FUNCTIONAL_PASS',scope='reset and increment assertion')))
        return bench
    def test_custom_assertions_pass_and_corrupted_rtl_fails(self):
        for broken in (False,True):
            with tempfile.TemporaryDirectory() as temp:
                root=Path(temp);v=verify(self.make(root,broken),root/'check');self.assertEqual(v['passed'],not broken)
    def test_successful_process_without_required_marker_is_not_a_pass(self):
        with tempfile.TemporaryDirectory() as temp:
            root=Path(temp);v=verify(self.make(root,marker=False),root/'check');self.assertEqual(v['simulation_returncode'],0);self.assertFalse(v['passed'])
    def test_testbench_cannot_escape_input(self):
        with tempfile.TemporaryDirectory() as temp:
            root=Path(temp);bench=self.make(root);contract=json.loads((bench/'verification-contract.json').read_text());contract['testbench']='../outside.sv';(bench/'verification-contract.json').write_text(json.dumps(contract));v=verify(bench,root/'check');self.assertFalse(v['passed']);self.assertIn('escapes input',v['error'])
    def test_memory_data_staged_and_identity_checked_in_each_independent_run(self):
        from common import sha
        with tempfile.TemporaryDirectory() as temp:
            root=Path(temp);bench=self.make(root);(bench/'program.hex').write_text('2a\n')
            (bench/'test.sv').write_text('module tb;reg[7:0] mem[0:0];initial begin $readmemh("rom/program.hex",mem);if(mem[0]!==42)$fatal; $display("FUNCTIONAL_PASS");$finish;end endmodule')
            contract=json.loads((bench/'verification-contract.json').read_text());contract['data_files']=[dict(source='program.hex',target='rom/program.hex',sha256=sha(bench/'program.hex'))]
            (bench/'verification-contract.json').write_text(json.dumps(contract))
            for name in ('first','independent'):
                result=verify(bench,root/name);self.assertTrue(result['passed']);self.assertEqual(result['test_data'][0]['sha256'],contract['data_files'][0]['sha256'])
            (bench/'program.hex').write_text('ff\n');result=verify(bench,root/'tampered');self.assertFalse(result['passed']);self.assertIn('identity mismatch',result['error'])
            contract['data_files'][0]['target']='../escape';(bench/'verification-contract.json').write_text(json.dumps(contract));result=verify(bench,root/'escape');self.assertFalse(result['passed']);self.assertIn('escapes',result['error'])

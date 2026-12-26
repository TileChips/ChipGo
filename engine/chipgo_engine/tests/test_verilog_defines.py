from pathlib import Path
import sys
import tempfile
import unittest
from unittest.mock import patch
sys.path.insert(0,str(Path(__file__).resolve().parents[1]))
from gate_parameters import verilog_defines
from build_cache import identity

class VerilogDefineTests(unittest.TestCase):
    def test_memory_view_define_cannot_reuse_a_different_compiled_dut(self):
        with tempfile.TemporaryDirectory() as td:
            root=Path(td);source=root/'dut.v';source.write_text('module dut;endmodule')
            test=root/'driver.cpp';test.write_text('int main(){}')
            config={'DESIGN_NAME':'dut'};contract={'cpp_sources':['driver.cpp']}
            with patch('build_cache.subprocess.check_output',return_value='sha256:fixed-image'):
                reference,_=identity(root,config,[source],contract)
                mapped,_=identity(root,{**config,'VERILOG_DEFINES':['SIMULATE_BEHAVIORAL_MEMORY']},[source],contract)
            self.assertNotEqual(reference,mapped)

    def test_malformed_defines_are_rejected(self):
        self.assertEqual(verilog_defines({'VERILOG_DEFINES':['SIMULATE_BEHAVIORAL_MEMORY','WIDTH=32']}),['-DSIMULATE_BEHAVIORAL_MEMORY','-DWIDTH=32'])
        with self.assertRaisesRegex(ValueError,'define'):verilog_defines({'VERILOG_DEFINES':['x;touch a']})

if __name__=='__main__':unittest.main()

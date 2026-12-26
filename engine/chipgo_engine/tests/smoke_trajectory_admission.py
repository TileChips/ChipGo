"""Real pinned-container regression. Run explicitly in WSL; never a signoff claim.

Builds disposable tiny designs, preserving all logs under .runtime. Checks that
dynamic OE omissions and frontend behavior changes stop before floorplanning.
"""
import json
from pathlib import Path
import sys
import time

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from engine import Engine
from common import RUNTIME, save


def run():
    root = RUNTIME / ('trajectory-smoke-' + str(time.time_ns()))
    root.mkdir(parents=True)
    outcomes = []
    for name in ('missing-oe', 'missing-signoff-oe', 'good', 'frontend-mismatch'):
        source = root/name
        source.mkdir()
        rtl = '''module top(input clk, input rst_n, input a, output reg y, output oe);
assign oe = a;
always @(posedge clk) if (!rst_n) y <= 0; else y <= a;
endmodule
'''
        if name == 'frontend-mismatch':
            rtl = rtl.replace('else y <= a;', 'else\n`ifdef SYNTHESIS\ny <= ~a;\n`else\ny <= a;\n`endif')
        (source/'top.v').write_text(rtl)
        (source/'tb.v').write_text('''module tb;
reg clk=0,rst_n=0,a=0; wire y,oe; top dut(clk,rst_n,a,y,oe);
always #5 clk=~clk;
initial begin #6; if(y!==0) $fatal(1,"reset");
#4; rst_n=1; a=1; #6; if(y!==1 || oe!==1) $fatal(1,"sample high");
#4; a=0; #6; if(y!==0 || oe!==0) $fatal(1,"sample low");
$display("FUNCTIONAL_PASS"); $finish; end
endmodule
''')
        def sdc(missing):
            outputs = '[get_ports y]' if missing else '[all_outputs]'
            return f'''create_clock -name clk -period 20 [get_ports clk]
set_input_delay -min 1 -clock clk [all_inputs -no_clocks]
set_input_delay -max 3 -clock clk [all_inputs -no_clocks]
set_output_delay -min 0 -clock clk {outputs}
set_output_delay -max 3 -clock clk {outputs}
'''
        (source/'pnr.sdc').write_text(sdc(name == 'missing-oe'))
        (source/'signoff.sdc').write_text(sdc(name in ('missing-oe', 'missing-signoff-oe')))
        save(source/'config.json', dict(DESIGN_NAME='top', VERILOG_FILES=['dir::top.v'], CLOCK_PORT='clk', CLOCK_PERIOD=20,
            PNR_SDC_FILE='dir::pnr.sdc', SIGNOFF_SDC_FILE='dir::signoff.sdc', USE_SYNLIG=False,
            RUN_MCSTA=True, FP_CORE_UTIL=30, PL_TARGET_DENSITY_PCT=40))
        save(source/'verification-contract.json', dict(testbench='tb.v', top='tb', pass_marker='FUNCTIONAL_PASS', simulator='iverilog', scope='3 directed clock samples', data_files=[]))
        save(source/'task-requirements.json', dict(test_fixture=True))
        engine = Engine(root/(name+'-run'), name, 'regression', timeout=180, input_dir=source)
        assert engine.functional()['passed'], name + ': RTL must pass'
        result = engine.stage('synthesis')
        assert result['passed'] == (name == 'good'), (name, result)
        assert not list(engine.flow.glob('*-openroad-floorplan')), name + ': must stop before floorplan'
        if 'missing' in name:
            records = list(engine.flow.rglob('constraint-admission.json'))
            assert any(not json.loads(p.read_text())['passed'] for p in records), name
        if name == 'frontend-mismatch':
            assert result['admission']['passed'] is False
            assert 'sample high' in result['admission']['failure_tail']
        outcomes.append(dict(case=name, expected_rejection=name!='good', passed=True, flow=str(engine.flow)))
    save(root/'results.json', dict(passed=True, cases=outcomes, scope='Pre-PnR admission only'))
    print('TRAJECTORY_SMOKE_PASS ' + str(root/'results.json'))


if __name__ == '__main__':
    run()

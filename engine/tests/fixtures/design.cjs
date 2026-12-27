// Generate minimal inputs only in the test workspace. No design assets ship with the verifier.
const fs = require('node:fs');
const path = require('node:path');

const bench = `module tb;
  reg clk=0, a=1, b=0;
  wire q;
  dut d(clk,a,b,q);
  initial begin
    #1 clk=1; #1;
    if (q !== 0) $fatal(1,"unexpected output");
    $display("FUNCTIONAL_PASS checks=1");
    $finish;
  end
endmodule
`;

function temporaryDirectory() {
  const dir = fs.realpathSync(require('node:os').tmpdir());
  fs.mkdirSync(dir, {recursive:true});
  return fs.mkdtempSync(path.join(dir, 'fixture-'));
}

module.exports = function fixture() {
  const root = temporaryDirectory();
  fs.mkdirSync(path.join(root,'src'));
  fs.mkdirSync(path.join(root,'verification'));
  fs.writeFileSync(path.join(root,'src/dut.v'),
    'module dut(input clk,a,b,output reg q); always @(posedge clk) q <= a & b; endmodule\n');
  fs.writeFileSync(path.join(root,'config.json'), JSON.stringify({
    DESIGN_NAME:'dut', VERILOG_FILES:['dir::src/dut.v'], CLOCK_PORT:'clk', CLOCK_PERIOD:30,
    FP_CORE_UTIL:30, PL_TARGET_DENSITY_PCT:40,
  }));
  fs.writeFileSync(path.join(root,'verification/tb.v'), bench);
  return root;
};

module.exports.reference = function reference() {
  const dir = temporaryDirectory();
  fs.writeFileSync(path.join(dir,'tb.v'), bench);
  fs.writeFileSync(path.join(dir,'acceptance.json'), JSON.stringify({
    design_name:'dut', testbench:'tb.v', top:'tb', pass_marker:'FUNCTIONAL_PASS', scope:'Single assertion',
  }));
  return dir;
};

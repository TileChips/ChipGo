// Discover capabilities in the exact pinned command image, once per turn.
export const probeScript = String.raw`import json, shutil, subprocess, tempfile, pathlib, re, importlib.util
tools={n:shutil.which(n) for n in ['yosys','iverilog','verilator','klayout','openroad','g++','make','sed','awk','grep','find']}
p=subprocess.run(['yosys','-Q','-T','-p','plugin -i synlig-sv; help read_systemverilog'],capture_output=True,text=True,timeout=30) if tools['yosys'] else None
synlig=bool(p and p.returncode==0 and 'read_systemverilog' in p.stdout)
width={'status':'not-tested'}
if synlig and tools['iverilog']:
 try:
  with tempfile.TemporaryDirectory(prefix='eda-width-') as td:
   d=pathlib.Path(td)
   (d/'probe.sv').write_text("""module cast_probe(input logic s,input logic signed [10:0] e,input logic c,output logic [31:0] y,z);
function automatic logic [31:0] f(input logic ss,input logic signed [10:0] ee,input logic cc);
return {ss,8'(ee)+8'(cc),23'd0}; endfunction
logic [7:0] exp8; assign exp8=e[7:0]+{7'd0,c}; assign y=f(s,e,c); assign z={s,exp8,23'd0}; endmodule""")
   (d/'tb.sv').write_text("""module tb;reg s=1,c=0;reg signed[10:0]e=127;wire[31:0]y,z;cast_probe u(s,e,c,y,z);initial begin #1;$display("%08x %08x",y,z);$finish;end endmodule""")
   def run(argv):
    result=subprocess.run(argv,cwd=d,capture_output=True,text=True,timeout=20)
    if result.returncode: raise RuntimeError((result.stderr+result.stdout)[-800:])
    return result.stdout
   def simulate(source):
    run(['iverilog','-g2012','-s','tb','-o','sim','tb.sv',source])
    result=re.search(r'(?m)^([0-9a-f]{8}) ([0-9a-f]{8})$',run(['vvp','sim']))
    if not result: raise RuntimeError('simulation output unavailable')
    return list(result.groups())
   rtl=simulate('probe.sv')
   run(['yosys','-Q','-T','-p','plugin -i synlig-sv; read_systemverilog -sverilog -top cast_probe probe.sv; prep -top cast_probe; write_verilog -noattr net.v'])
   gates=simulate('net.v')
   width={'status':'measured','rtl':rtl,'synthesized':gates,'inlineCastMatches':rtl[0]==gates[0],'explicitWidthMatches':rtl[1]==gates[1]}
 except Exception as e: width={'status':'unavailable','error':str(e)[-800:]}
print('EDA_ENVIRONMENT_JSON='+json.dumps({'tools':tools,'synlig':synlig,'expressionWidthProbe':width,'cocotb':importlib.util.find_spec('cocotb') is not None,'numpy':importlib.util.find_spec('numpy') is not None,'synlig_probe':(p.stdout+p.stderr)[-2000:] if p else 'yosys missing'}))`;
export async function environment(project){
  if(project.environmentResult)return {...project.environmentResult,cached:true};
  const r=await project.run({program:'python3',args:['-c',probeScript],timeout:150,costPhase:'preparation'});
  if(r.returncode!==0)throw Error('Environment probe failed: '+r.tail);
  const lines=String(r.tail || '').split(/\r?\n/).filter(line=>line.startsWith('EDA_ENVIRONMENT_JSON='));
  if(lines.length!==1) throw Error('Expected one structured probe result. Inspect command logs.');
  const data=JSON.parse(lines[0].slice('EDA_ENVIRONMENT_JSON='.length));
  if(!data || typeof data.tools!=='object' || data.tools===null) throw Error('Invalid environment probe result');
  return project.environmentResult={...data,commandId:r.id,log:r.log,
    textUtilities:{available:['python3',...['sed','awk','grep','find'].filter(k=>data.tools[k])],note:'Use only detected tools; if awk/make are absent use Python for text inspection and eda_functional(design) for simulation'},
    workspacePolicy:{persistent:'/project',temporary:'/tmp (lost after each project_run)',sourceWrites:'Use project_write/project_edit/project_run only'},
    testAdaptation:{cocotbAvailable:data.cocotb===true, supportedContracts:['HDL testbench (.v/.sv)','cpp-python pin-level bridge'],
      checklist:['Keep original reference model, vectors and assertions; record skipped cases with reasons.', 'Check signed widths and expected-value ranges before RTL changes.', 'Read reset polarity/value, sampling edge, done latency and ena gating from RTL before task_propose.', 'Compile and execute in one call or write binaries to /project, never reuse /tmp across calls.', 'Use the SAME frozen oracle on RTL and synthesized netlist; investigate frontend elaboration if only netlist fails.'],
      missingCocotb:data.cocotb===true?null:'Pinned image has no cocotb. Select an explicit adapter before building tests; do not repeatedly attempt network installation or weaken assertions.'},
    frontendCaution:data.expressionWidthProbe?.inlineCastMatches===false?'Measured RTL/gate mismatch in inline sized-cast arithmetic inside a concatenation. Use explicitly sized intermediate signals, preserve semantics, and rerun the SAME frozen oracle on RTL and synthesized gates before expensive physical implementation. Availability of Synlig does not imply semantic correctness; do not weaken acceptance.':null,
    synthesis:{frontend:'yosys read_verilog -sv',synthesisConfig:{USE_SYNLIG:false},optionalSynlig:null},
    configurationGuide:{inspect:'eda_config_check(config)',constraints:'eda_sdc_prepare(constraints)',note:'Use the pinned schema and portable SDC tools instead of guessing ORFS internals or constructing placeholder Liberty files'},
    verification:{default:'iverilog',optional:data.tools.verilator?'verilator':null,selection:'Set design.simulator="verilator" for packages/packed structs unsupported by Icarus. The formal verifier uses the image GCC directly; use eda_functional({design}) before physical admission, or eda_functional() for an active run, rather than verilator --binary. RTL uses Verilator (two-state, no X/Z coverage claim). Final mapped netlist uses Icarus with zero-delay cell models generated from the selected platform’s Liberty; keep the shared testbench Icarus-compatible and independent of DUT packages.'},
    scope:'Project commands have no PDK mount. The EDA tools mount process data. Probes cannot establish synthesizability or acceptance.'};
}

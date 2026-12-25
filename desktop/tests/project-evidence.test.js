const {test}=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const os=require('node:os');
const path=require('node:path');
const {autoExternalRow}=require('../dsh-shell/project-evidence.cjs');

test('completed external BENCHMARK_RESULT is projected for the selected project',()=>{
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'eda-evidence-'));
  try {
    const cwd=path.join(root,'rtl','tinyODIN');
    const exp=path.join(root,'experiments','rtl2gds-tinyODIN-20261031');
    fs.mkdirSync(cwd,{recursive:true});
    fs.mkdirSync(path.join(exp,'reports'),{recursive:true});
    fs.mkdirSync(path.join(exp,'work','runs'),{recursive:true});
    fs.writeFileSync(path.join(exp,'work','runs','final.gds'),'gds');
    fs.writeFileSync(path.join(exp,'reports','BENCHMARK_RESULT.json'),JSON.stringify({status:'passed',hard_gates:{G0_input_integrity:true,G6_provenance:true},ppa:{area_um2:3020.4,worst_setup_slack_ns:2.8,worst_hold_slack_ns:0.2,power_w:0.00016},physical:{routeDrcErrors:0,magicDrcErrors:0,klayoutDrcErrors:0,lvsErrorCount:0,antennaViolatingNets:0,xorDifference:0},artifacts:{gds:{path:'work/runs/final.gds'}}}));
    const sessionId = 'abc12345-6789-4abc-8def-0123456789ab';
    assert.equal(autoExternalRow({sessionId,cwd}), null, 'an unrelated passing experiment must not be linked by proximity');
    fs.writeFileSync(path.join(exp, 'current.json'), JSON.stringify({sessionId, cwd}));
    const row=autoExternalRow({sessionId,cwd});
    assert.equal(row.source,'external-project');
    assert.equal(row.state,'external-reported-pass');
    assert.equal(row.metrics.area,3020.4);
    assert.equal(row.metrics.violations,0);
    assert.equal(row.artifacts.gds.path,'work/runs/final.gds');
  } finally { fs.rmSync(root,{recursive:true,force:true}); }
});

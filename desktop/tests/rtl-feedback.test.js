const {test}=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs'),os=require('node:os'),path=require('node:path');

test('RTL handoff rejects unchanged or renamed RTL, preserves contract, and records a new candidate',async t=>{
  const {admitRtlRevision,rtlHashes}=await import('../../engine/runner/rtl-feedback.mjs');
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'rtl-feedback-'));
  t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
  fs.mkdirSync(path.join(dir,'src'));fs.writeFileSync(path.join(dir,'src/top.v'),'module top; endmodule');
  const admitted={dir,config:{VERILOG_FILES:['dir::src/*.v']},source_hashes:{'src/top.v':'unused'}};
  const identity={requirementHash:'fixed'};
  const feedback={status:'rtl_revision_required',requirement_hash:'fixed',run:'parent',attempt:2,
    rtl_hashes:rtlHashes(admitted),reason:'persistent_high_fanout_source',evidence:[]};
  assert.throws(()=>admitRtlRevision(feedback,admitted,identity),/RTL_REVISION_REQUIRED/);
  admitted.config.FP_CORE_UTIL=20;
  assert.throws(()=>admitRtlRevision(feedback,admitted,identity),/RTL_REVISION_REQUIRED/);
  fs.renameSync(path.join(dir,'src/top.v'),path.join(dir,'src/renamed.v'));
  admitted.source_hashes={'src/renamed.v':'unused'};
  assert.throws(()=>admitRtlRevision(feedback,admitted,identity),/RTL_REVISION_REQUIRED/);
  fs.writeFileSync(path.join(dir,'src/renamed.v'),'module top; wire reset_valid; endmodule');
  assert.throws(()=>admitRtlRevision(feedback,admitted,{requirementHash:'changed'}),/CONTRACT_CHANGED/);
  const record=admitRtlRevision(feedback,admitted,identity);
  assert.equal(record.parent_run,'parent');assert.equal(record.requirement_hash,'fixed');
  assert.ok(fs.existsSync(path.join(dir,'rtl-revision.json')));
  assert.equal(admitRtlRevision(null,admitted,identity),null);
});

test('frontend feedback survives compact tool output and recovery directs RTL edits',async()=>{
  const {compactAdvanceResult}=await import('../../plugins/dsh/agent/src/advance-result.mjs');
  const {continuation}=await import('../../engine/runner/recovery.mjs');
  const frontend_feedback={status:'rtl_revision_required',reason:'persistent_high_fanout_source'};
  const state={failed:true,frontend_feedback};
  assert.deepEqual(compactAdvanceResult({state},'run','tag').state.frontend_feedback,frontend_feedback);
  assert.match(continuation(state).text,/frontend_feedback/);
});

const {test} = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
test('constraint provenance uses snapshot hashes, not file names or frozen labels', async () => {
  const {constraintProvenance} = await import('../../core/src/policy/constraint-provenance.mjs');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'chipgo-sdc-'));
  try {
    const text = '# Frozen upstream constraint\ncreate_clock -period 20 [get_ports clk]\n';
    fs.writeFileSync(path.join(dir, 'copy.sdc'), text);
    const config = {PNR_SDC_FILE:'dir::copy.sdc',SIGNOFF_SDC_FILE:'dir::copy.sdc'};
    const digest = crypto.createHash('sha256').update(text).digest('hex');
    const original = constraintProvenance({sourceHashes:{'upstream.sdc':digest}}, config, dir);
    assert.equal(original.files.PNR_SDC_FILE.origin,'original-task-snapshot');
    assert.deepEqual(original.files.PNR_SDC_FILE.originalPaths,['upstream.sdc']);
    assert.equal(constraintProvenance({sourceHashes:{}},config,dir).files.PNR_SDC_FILE.origin,'added-or-modified-during-task');
    assert.equal(constraintProvenance({},config,dir).files.PNR_SDC_FILE.origin,'unknown');
    fs.appendFileSync(path.join(dir,'copy.sdc'),'set_input_delay -min 2 -clock clk [all_inputs -no_clocks]\n');
    assert.equal(constraintProvenance({sourceHashes:{'copy.sdc':digest}},config,dir).files.PNR_SDC_FILE.origin,'added-or-modified-during-task');
    assert.throws(()=>constraintProvenance({}, {PNR_SDC_FILE:'dir::../escape.sdc'}, dir), /outside/);
  } finally { fs.rmSync(dir,{recursive:true,force:true}); }
});

'use strict';

// A flow determines where work runs. A local tool image is never inherited
// by an SSH worker or a native adapter. Existing snapshots keep their pins.
function backendFor(flow, env = process.env) {
  if (flow?.runtime === 'ssh') return 'ssh';
  if (flow?.runtime === 'native') return 'native';
  return env.CHIPGO_EDA_IMAGE ? 'docker' : 'native';
}

function unifiedLock(base, env = process.env) {
  const id = env.CHIPGO_EDA_IMAGE;
  if (!id) return base;
  const architecture = env.CHIPGO_EDA_PLATFORM;
  if (!/^sha256:[a-f0-9]{64}$/.test(id) || !/^linux\/(arm64|amd64)$/.test(architecture))
    throw Error('Invalid local EDA runtime identity');
  const {build, ...tools} = base;
  return {...tools, architecture, image:'chipgo/eda-runtime@'+id, image_id:id};
}

// Keep the control process on the host. Only trusted, installed engine entry
// points are eligible. Project commands and registered Linux scripts stay in
// a restricted container. Never use a system shell to interpret env prefixes.
const path = require('node:path');
const fs = require('node:fs');
const {engineDirectory} = require('./engine-directory.cjs');
const launch = `
import json,os,runpy,sys
os.environ.update(json.loads(sys.argv[1]))
sys.argv=sys.argv[2:]
sys.path.insert(0,os.path.dirname(sys.argv[0]))
runpy.run_path(sys.argv[0],run_name='__main__')`;

function hostEngine(argv, env, {snapshot, isolated, registered, verificationRoot} = {}) {
  if (isolated || registered || !env.CHIPGO_EDA_IMAGE) return null;
  const args = [...argv];
  const variables = {};
  while (args[0] === 'env') {
    args.shift();
    while (/^(CHIPGO_(?:TOOLCHAIN_B64|ORFS_PROFILE|TASK_COST|COST_PHASE|COMMAND_TIMEOUT))=/.test(args[0])) {
      const item = args.shift();
      const i = item.indexOf('=');
      variables[item.slice(0,i)] = item.slice(i+1);
    }
  }
  if (args.shift() !== 'python3') return null;
  if (args[0] === '-X' && args[1] === 'utf8') args.splice(0,2);
  if (args[0] === '-u') args.shift();
  const script = args[0];
  if (!script || !path.isAbsolute(script)) return null;
  const root = snapshot || engineDirectory(env.EDA_WORKSPACE);
  const name = path.relative(root,script);
  if (name === 'script_flow.py') return null;
  if (!['doctor.py','run.py','runtime_probe.py','resource_runner.py','harness_bridge.py','orfs_flow.py',
        'cooperative_runner.py','layout_view.py','render_preview_one.py','library_bindings.py',
        'config_probe.py','workload_power.py'].includes(name) ||
      fs.realpathSync(script) !== path.join(fs.realpathSync(root), name)) throw Error('Invalid engine entry');
  if (name === 'cooperative_runner.py') {
    const child = path.basename(args[3] || '');
    const childRoot = child === 'verify.py' && verificationRoot ? verificationRoot : root;
    if (args[2] !== 'python3' || !['verify.py','functional_preview.py','acceptance_preflight.py'].includes(child) ||
        fs.realpathSync(args[3]) !== path.join(fs.realpathSync(childRoot),child))
      throw Error('Invalid cooperative engine command');
  }
  if (!variables.CHIPGO_TOOLCHAIN_B64)
    variables.CHIPGO_TOOLCHAIN_B64 = Buffer.from(JSON.stringify(unifiedLock(require('../chipgo_engine/orfs-lock.json'),env))).toString('base64');
  return {executable:env.CHIPGO_ENGINE_PYTHON,args:['-I','-B','-X','utf8','-u','-c',launch,JSON.stringify(variables),...args]};
}
module.exports = {backendFor, unifiedLock, hostEngine};

'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {spawnSync} = require('node:child_process');
const {setupDocker} = require('../src/setup/docker-runtime.cjs');
const {dockerCommand,containerPath} = require('../../engine/runner/docker-command.cjs');
const {toolEnvironment} = require('../../engine/runner/environment-command.cjs');
const {sourceDataRoot} = require('../src/data-dir.cjs');

async function sourceDocker() {
  const home=os.homedir();
  const base=process.platform==='darwin' ? path.join(home,'Library','Application Support') :
    process.platform==='win32' ? process.env.APPDATA : process.env.XDG_CONFIG_HOME || path.join(home,'.config');
  return setupDocker({sourceWorkspace:path.resolve(__dirname,'../..'),userData:sourceDataRoot(base),
    version:require('../package.json').version,onStage:stage=>console.error('ChipGO · '+stage)});
}

async function main(args) {
  const {env}=await sourceDocker();
  let project;
  const mapped=args.map((arg,index)=>{
    const inline=arg.startsWith('--input-dir=');
    if (!inline && args[index-1]!=='--input-dir') return arg;
    if (project) throw Error('Specify only one input directory');
    project=fs.realpathSync(inline ? arg.slice('--input-dir='.length) : arg);
    if (!fs.statSync(project).isDirectory()) throw Error('Expected a project directory');
    return (inline?'--input-dir=':'')+containerPath(project);
  });
  const script=containerPath(path.resolve(__dirname,'../../engine/chipgo_engine/run.py'));
  const processEnv=toolEnvironment({...process.env,...env});
  const cmd=dockerCommand(['python3',script,...mapped],process.platform,processEnv,{project});
  const result=spawnSync(cmd.executable,cmd.args,{stdio:'inherit',env:processEnv});
  if (result.error) throw result.error;
  process.exitCode=result.status ?? 1;
}
if (require.main===module) main(process.argv.slice(2)).catch(error=>{
  console.error(error.message);
  process.exitCode=1;
});
module.exports={sourceDocker};

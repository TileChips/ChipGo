// Resolve through the same registry as project confirmation. No installation or tag changes.
import {parseArgs} from 'node:util';
import {fileURLToPath} from 'node:url';
import path from 'node:path';
import {resolveFlow} from '../harness/flow-profiles.mjs';
import {executionTarget} from '../harness/execution-target.mjs';
import {collectPreflight} from '../dsh-shell/eda/preflight.mjs';

const {values}=parseArgs({options:Object.fromEntries(
  ['registry','profile','flow','host','root','distro'].map(name=>[name,{type:'string'}]))});
if(values.registry)process.env.CHIPGO_TOOLCHAIN_REGISTRY=path.resolve(values.registry);
const target=values.host||values.root ? executionTarget({mode:'ssh',host:values.host,root:values.root}) : {mode:'local'};
const flow=resolveFlow(values.flow,null,target,values.profile);
if(flow.adapters)throw Error('Use an ORFS flow for this check');
const report=await collectPreflight({workspace:fileURLToPath(new URL('../../',import.meta.url)),
  flow,distro:values.distro,deep:true,inspectRuntime:true});
console.log(JSON.stringify({toolchain:flow.toolchain?.id??'bundled',image:flow.version,...report},null,2));
if(!report.passed)process.exitCode=1;

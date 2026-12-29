import {EDA_RUNTIME_RELATIVE} from '../../../../engine/runner/runtime-paths.cjs';
import fs from 'node:fs';
import path from 'node:path';
import {atomicJsonWrite, readJson, sessionKey} from './state.mjs';
import {collectPreflight, writePreflight, runtimeFlow, runtimeFailure} from './preflight.mjs';
import {confirmedFlow,resolveFlow} from '../../../../engine/runner/api/execution.mjs';

const statuses=new Set(['pass','fail','warn','skip']);
const filename='environment-check.json';
const maxBytes=256*1024;

function diagnosticText(value,limit=2000) {
  return String(value ?? '')
    .replace(/\b([a-z][a-z0-9+.-]*:\/\/)[^\s/@]+@/gi,'$1[redacted]@')
    .replace(/\bBearer\s+[\w.+/=-]+/gi,'Bearer [redacted]')
    .replace(/\b([\w-]*(?:api[_-]?key|token|password|secret)[\w-]*)["']?\s*[:=]\s*(?:"[^"\r\n]*"|'[^'\r\n]*'|[^\s,;]+)/gi,'$1=[redacted]')
    .replace(/\b(?:sk-|ghp_|github_pat_)[\w-]{8,}/g,'[redacted]')
    .replace(/[\u0000-\u0008\u000b-\u001f\u007f]/g,' ')
    .slice(0,limit);
}

export function environmentReport(record,{platform=process.platform,flow}={}) {
  const checks=(record.checks || []).filter(check=>statuses.has(check.status)).slice(0,24).map(check=>({
    id:diagnosticText(check.id,80), label:diagnosticText(check.label,100), status:check.status,
    detail:diagnosticText(check.detail,1600), ...(check.remediation?{remediation:diagnosticText(check.remediation,800)}:{}),
  }));
  const counts=Object.fromEntries([...statuses].map(status=>[status,checks.filter(check=>check.status===status).length]));
  const status=counts.fail?'blocked':counts.warn||!counts.pass?'attention':'ready';
  return {schema:1,kind:'chipgo-environment-check',checkedAt:record.at,
    runtime:{platform,...(flow?.runtime==='ssh'?{sshHost:diagnosticText(flow.sshTarget.host,128)}:
      {engine:'docker'}),flowProfile:diagnosticText(flow?.id || record.flowProfile,100) || null},
    status,counts,checks};
}

export function createEnvironmentChecks({workspace,distro,log,collect=collectPreflight,write=writePreflight}) {
  const pending=new Map();
  const directory=id=>id ? path.join(workspace,`${EDA_RUNTIME_RELATIVE}/dsh`,sessionKey(id))
    : path.join(workspace,`${EDA_RUNTIME_RELATIVE}/environment`);
  function read(id) {
    const file=path.join(directory(id),filename);
    const stat=fs.lstatSync(file,{throwIfNoEntry:false});
    if(!stat)return null;
    if(!stat.isFile() || stat.size>maxBytes)throw Error('Invalid environment check report');
    const report=JSON.parse(fs.readFileSync(file,'utf8'));
    if(report?.schema!==1 || report.kind!=='chipgo-environment-check' || !Array.isArray(report.checks))throw Error('Invalid environment check report');
    return report;
  }
  return {read,async run(id,task){
    const dir=directory(id);
    const previous=pending.get(dir);
    if(previous)return previous;
    const operation=(async()=>{
      let flow, record;
      try {
        flow=await runtimeFlow(() => task?.definition?.flowProfile
          ? confirmedFlow(path.join(dir,'task'), task)
          : resolveFlow(undefined,null,id ? readJson(path.join(dir,'requested-execution-target.json'))?.target : undefined));
      } catch(error) {
        record=error.code==='RUNTIME_UNAVAILABLE' ? runtimeFailure(error,{workspace,distro}) :
          {at:new Date().toISOString(),checks:[{id:'flow-profile',label:'Flow profile',status:'fail',
            detail:error.message,remediation:'Review the frozen flow profile and restore its recorded configuration.'}]};
      }
      if(!record)record=flow?.adapters
        ? (await write({workspace,sessionDir:path.join(dir,'environment-check'),distro,flow})).record
        : await collect({workspace,distro,flow,deep:true,inspectRuntime:true});
      const report=environmentReport(record,{flow});
      atomicJsonWrite(path.join(dir,filename),report);
      log?.(`[environment-check] ${report.status} checks=${report.checks.length}`);
      return report;
    })();
    pending.set(dir,operation);
    try {return await operation;}
    finally {pending.delete(dir);}
  }};
}

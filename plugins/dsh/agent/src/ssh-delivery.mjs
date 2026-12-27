import {engineDirectory} from '../../../../engine/runner/engine-directory.cjs';
import fs from 'node:fs';
import path from 'node:path';
import {confined, digest} from '../../../../engine/runner/api/projects.mjs';
import {engineRunDir} from './runs.mjs';
import {readJson} from './state.mjs';
import {runOrfsSshDiagnostic} from './preflight.mjs';
import desktopContract from '../../shared/desktop-contract.cjs';

export function isSshOrfsRun(run) {
  const flow = run?.begin?.flowProfile;
  return flow?.runtime === 'ssh' && !flow.adapters;
}

export async function sshDelivery(workspace, run, request, execute = runOrfsSshDiagnostic) {
  if (!isSshOrfsRun(run) || !/^[\w-]{1,60}$/.test(run.tag)) {
    throw Error('This run has no built-in ORFS SSH evidence');
  }
  const root = engineRunDir(workspace,run.tag);
  const index = path.join(root,'ssh-artifacts.json');
  const flow = run.begin.flowProfile;
  async function remote(action,args) {
    const result = await execute({workspace,flow,action,args:[run.tag,...args],
      timeoutMs:action==='artifact'?desktopContract.sshEvidenceTimeoutMs:
        action==='checkpoint-view'?desktopContract.sshLayoutTimeoutMs:140000});
    if (result.code !== 0) {
      throw Error(result.stderr?.trim().split(/\r?\n/).at(-1) || result.error ||
        'Unable to reach the remote run directory');
    }
    return JSON.parse(result.stdout);
  }
  if (request.action === 'checkpoint-view') {
    const {attempt,stage}=request;
    if (typeof attempt!=='string' || !/^attempt-(?:0[1-9]|[1-9][0-9]*)$/.test(attempt) ||
        !['floorplan','placement','cts','route'].includes(stage)) throw Error('Invalid layout checkpoint');
    const checkpointName={floorplan:'2_floorplan',placement:'3_place',cts:'4_cts',route:'5_route'}[stage]+'.odb';
    const receipt=readJson(confined(root,`${attempt}/ssh-layout-${stage}-source.json`,true),{});
    const summaryExists=record=>typeof record?.geometry==='string' &&
      path.posix.basename(record.geometry)===checkpointName && /^layout-data-[a-f0-9]{24}$/.test(record.directory) &&
      fs.existsSync(confined(root,`${attempt}/${record.directory}/summary.json${record.format==='json'?'':'.gz'}`,true));
    if (summaryExists(receipt) && receipt.exporter===digest(path.join(engineDirectory(workspace), 'export_layout_view.py'))) {
      const checkpoint=readJson(index,{})?.files?.find(item=>item.path===`${attempt}/${receipt.geometry}`);
      const live=readJson(confined(root,`${attempt}/ssh-stage-outputs.json`,true),{})?.[checkpointName];
      const cachedMs=Math.floor(Number(receipt.checkpointStamp?.split(':')[0])/1e6);
      if ((!checkpoint || checkpoint.stamp===receipt.checkpointStamp) && (!live || live<=cachedMs))
        return {...receipt,transferredBytes:0};
    }
    const result=await remote('checkpoint-view',[attempt,stage]);
    if (!summaryExists(result)) throw Error('SSH layout receipt is missing its geometry summary');
    return result;
  }
  if (request.action === 'list') {
    if (request.refresh === true) await remote('catalog',[]);
    const query = String(request.query ?? '').toLowerCase().trim();
    const catalog = readJson(index,{}) ?? {};
    const entries = new Map([...(catalog.deferredFinal ?? []), ...(catalog.files ?? [])].map(item=>[item.path,item]));
    const files = [...entries.values()].filter(item => !query || item.path.toLowerCase().includes(query));
    const offset = Number.isSafeInteger(request.offset) ? Math.max(0,request.offset) : 0;
    return {indexed:fs.existsSync(index),total:files.length,offset,
      files:files.slice(offset,offset+40).map(({path,kind,bytes})=>({path,kind,bytes}))};
  }
  const relative = request.path;
  if (request.action !== 'download' || typeof relative !== 'string' || relative.length > 2048 ||
      !/^attempt-\d+\//.test(relative) || /[\\:\x00-\x1f]/.test(relative) ||
      relative.split('/').some(part=>!part || part.startsWith('.'))) {
    throw Error('Select a remote evidence file');
  }
  const file = confined(root,relative,true);
  if (fs.existsSync(file) && fs.statSync(file).isFile()) {
    return {path:relative,absolutePath:file,bytes:fs.statSync(file).size,sha256:digest(file),alreadyLocal:true};
  }
  const result = await remote('artifact',[relative]);
  if (result.path !== relative || !fs.existsSync(file) || !fs.statSync(file).isFile()) {
    throw Error('SSH evidence transfer receipt is missing its local file');
  }
  return {...result,absolutePath:file,alreadyLocal:false};
}

import {orfsReports} from './orfs-reports.mjs';
import {recordedOrfsPdk} from '../../../../engine/runner/platforms.mjs';
import fs from 'node:fs';
import {createHash} from 'node:crypto';
import {confined} from '../../../../engine/runner/api/projects.mjs';
import {artifactReference} from './session-artifacts.mjs';
import {readJson} from './state.mjs';

const parsed = new Map();
const checks = ['max_cap','max_slew','max_fanout','setup','hold'];
const units = {max_cap:'fF',max_slew:'ns',max_fanout:'loads',setup:'ns',hold:'ns'};

function artifact(root, relative) {
  try {
    const bytes = fs.readFileSync(confined(root,relative));
    return {bytes,sha256:createHash('sha256').update(bytes).digest('hex')};
  } catch { return null; }
}

function timingReport(text) {
  const rows = [], counts = {};
  let section, startpoint, endpoint, type;
  for (const [i,raw] of text.split(/\r?\n/).entries()) {
    const line=raw.trim();
    if (/^(?:=+|finish |globalroute |global_route )/.test(line)) section=null;
    if (line==='max capacitance') section='max_cap';
    if (line==='max slew') section='max_slew';
    if (line==='max fanout') section='max_fanout';
    const count=/^(max cap|max slew|max fanout|hold|setup) violation count (\d+)$/.exec(line);
    if (count) counts[count[1].replace(' ','_')]=Number(count[2]);
    if (line.startsWith('Startpoint:')) {
      startpoint=line.slice(11).trim(); endpoint=null; type=null;
    }
    if (line.startsWith('Endpoint:')) endpoint=line.slice(9).trim();
    if (line.startsWith('Path Type:')) type=line.slice(10).trim();
    const timing=/^([-+\d.eE]+)\s+slack\s+\(VIOLATED\)/.exec(line);
    if (timing && startpoint && endpoint && ['min','max'].includes(type)) {
      rows.push({check:type==='min'?'hold':'setup',startpoint,endpoint,object:endpoint,slack:Number(timing[1]),line:i+1});
    }
    if (!section) continue;
    const match=/^(\S+)\s+([-+\d.eE]+)\s+([-+\d.eE]+)\s+([-+\d.eE]+)\s+\(VIOLATED\)$/.exec(line);
    if (match && match.slice(2).every(x=>Number.isFinite(Number(x)))) {
      rows.push({check:section,object:match[1],limit:Number(match[2]),actual:Number(match[3]),slack:Number(match[4]),line:i+1});
    }
  }
  return {rows,counts};
}

function attachDrivers(rows,netlist) {
  const byInstance=new Map();
  for (const row of rows.filter(r=>r.check.startsWith('max_'))) {
    const at=row.object.lastIndexOf('/');
    if(at<0)continue;
    const instance=row.object.slice(0,at);
    if(!byInstance.has(instance))byInstance.set(instance,[]);
    byInstance.get(instance).push(row);
  }
  if(!byInstance.size)return;
  const byNet=new Map();
  const cells=/^\s*([\w$]+)\s+(\\?[^\s(]+)\s*\(([^;]+)\);/gm;
  const pins=/\.(\w+)\s*\(\s*(\\?[^\s)]+)\s*\)/g;
  for(const cell of netlist.matchAll(cells)){
    const instance=cell[2].replace(/^\\/,'');
    const matches=byInstance.get(instance);
    if(!matches)continue;
    const connections=Array.from(cell[3].matchAll(pins),pin=>({pin:pin[1],net:pin[2].replace(/^\\/,'')}));
    for(const row of matches){
      const pin=connections.find(p=>row.object===instance+'/'+p.pin);
      if(!pin)continue;
      Object.assign(row,{instance,driver:cell[1],net:pin.net,driverPins:connections.slice(0,16),connectedPins:[],connectedPinCount:0});
      if(!byNet.has(pin.net))byNet.set(pin.net,[]);
      byNet.get(pin.net).push(row);
    }
  }
  if(!byNet.size)return;
  for(const cell of netlist.matchAll(cells)){
    for(const pin of cell[3].matchAll(pins)){
      const matches=byNet.get(pin[2].replace(/^\\/,''));
      if(!matches)continue;
      const terminal=cell[2].replace(/^\\/,'')+'/'+pin[1];
      for(const row of matches){
        if(terminal===row.object)continue;
        row.connectedPinCount++;
        if(row.connectedPins.length<8)row.connectedPins.push({pin:terminal,cell:cell[1]});
      }
    }
  }
}

function coverage(expected,located,available) {
  if(!available)return 'missing';
  if(!Number.isInteger(expected))return 'unverified';
  return expected===located?'complete':'partial';
}

// Paths are resolved under the owned engine run, including for historical attempts.
function appendSignoffViolations({verdict, folder, root, source, summary, rows}) {
  const layout=verdict?.layout_verification;
  const rel=layout?.report && folder+'/'+layout.report;
  const xml=rel?artifact(root,rel):null;
  const verified=xml && (!layout.report_sha256 || xml.sha256===layout.report_sha256) && xml.bytes.toString('utf8',Math.max(0,xml.bytes.length-128)).includes('</report-database>');
  const markers=[];
  if(verified){
    for(const [i,item] of Array.from(xml.bytes.toString('utf8').matchAll(/<item>([\s\S]*?)<\/item>/g)).entries()){
      const field=key=>new RegExp('<'+key+'>([^<]*)</'+key+'>').exec(item[1])?.[1];
      const rule=field('category')?.replace(/^'|'$/g,'');
      if(rule)markers.push({check:'drc',stage:'verify',rule,object:field('cell')??rule,geometry:field('value')??null,
        ordinal:i+1,source:source(rel,xml.sha256)});
    }
  }
  summary.drc={expected:layout?.violations??null,located:markers.length,status:xml&&!verified?'hash_mismatch':coverage(layout?.violations,markers.length,verified)};
  rows.push(...markers);
  const diagnosis=verdict?.lvs_diagnosis, verdictFile=diagnosis?artifact(root,folder+'/verdict.json'):null;
  const objects=[...(diagnosis?.failed_circuits??[]),...(diagnosis?.extraction_issues??[])];
  if(verdictFile)for(const [i,item] of objects.entries())rows.push({check:'lvs',stage:'verify',ordinal:i+1,
    object:typeof item==='string'?item:JSON.stringify(item),source:source(folder+'/verdict.json',verdictFile.sha256)});
  summary.lvs={status:diagnosis?.status??'missing',located:objects.length};
}

export function violationIndex(root,tag,attempt,{stage,check,object,offset=0,limit=16}={}) {
  const folder='attempt-'+String(attempt).padStart(2,'0');
  const read=relative=>{try{return readJson(confined(root,folder+'/'+relative));}catch{return null;}};
  const config=read('input/config.json');
  const top=config?.DESIGN_NAME;
  const platform=recordedOrfsPdk(config?.PDK);
  if(!top || !/^[\w$.-]+$/.test(top) || !platform)return null;
  const binding=orfsReports(readJson(confined(root,'manifest.json',true),{})?.flowProfile);
  const route=stage==='route', prefix=route?'globalroute':'finish';
  const scope=stage??'extracted_sta';
  const sta=['extracted_sta','signoff','verify','route'].includes(scope);
  const base=folder+'/implementation/', suffix='/'+platform+'/'+top+'/base/';
  const path=base+'reports'+suffix+(route?'5_global_route.rpt':'6_finish.rpt');
  const report=sta?artifact(root,path):null;
  const verdict=read('verdict.json');
  const expectedHash=verdict?.physical_checks?.electrical?.evidence?.[path.slice(folder.length+1)];
  const valid=report && (!expectedHash || report.sha256===expectedHash);
  const source=(rel,sha256)=>({...artifactReference(rel,tag),sha256});
  let rows=[], summary={};
  if(sta){
    const netPath=base+'results'+suffix+'6_final.v';
    const candidateNet=valid&&!route?artifact(root,netPath):null;
    const net=verdict?.artifacts?.nl?.sha256 && verdict.artifacts.nl.sha256!==candidateNet?.sha256?null:candidateNet;
    const key=valid?report.sha256+':'+(net?.sha256??''):'';
    let index=parsed.get(key);
    if(valid&&!index){
      index=timingReport(report.bytes.toString('utf8'));
      if(net)attachDrivers(index.rows,net.bytes.toString('utf8'));
      if(parsed.size>=32)parsed.delete(parsed.keys().next().value);
      parsed.set(key,index);
    }
    const metrics=binding.decode(read('implementation/logs'+suffix+binding.file(route?'5_1_grt.json':'6_report.json')));
    for(const kind of checks){
      const matches=(index?.rows??[]).filter(r=>r.check===kind);
      const located=new Set(matches.map(r=>r.object)).size;
      const expected=metrics?.[prefix+'__timing__drv__'+kind]??index?.counts[kind]??null;
      const declared=!route?verdict?.electrical_checks?.[kind]:null;
      let status=coverage(expected,located,valid);
      if(valid && expected===0 && index.counts[kind]===undefined && !matches.length)status='unverified';
      if(valid && Number.isInteger(index.counts[kind]) && index.counts[kind]!==expected)status='partial';
      if(declared?.status==='not_applicable'||declared?.status==='unverified')status=declared.status;
      if(report&&!valid)status='hash_mismatch';
      summary[kind]={expected:status==='not_applicable'?null:expected,located,status};
      rows.push(...matches.map(r=>({...r,stage:route?'route':'extracted_sta',corner:'typical',unit:units[kind],
        source:source(path,report.sha256),...(r.driver?{netlist:source(netPath,net.sha256)}:{})})));
    }
  }
  if(route){
    const rel=base+'reports'+suffix+'5_route_drc.rpt';
    const drc=artifact(root,rel);
    const count=binding.decode(read('implementation/logs'+suffix+binding.file('5_2_route.json')))?.detailedroute__route__drc_errors;
    const markers=[];
    let marker;
    for(const [i,line] of (drc?.bytes.toString('utf8')??'').split(/\r?\n/).entries()){
      if(line.startsWith('violation type:')){
        marker={check:'drc',stage:'route',rule:line.slice(15).trim(),line:i+1,source:source(rel,drc.sha256)};
      }else if(marker && line.trim().startsWith('srcs:')){
        marker.objects=line.trim().slice(5).trim().split(/\s+/).filter(Boolean);
        marker.object=marker.objects[0]??marker.rule;
      }else if(marker && line.trim().startsWith('bbox =')){
        markers.push({...marker,geometry:line.trim().slice(6).trim()});
        marker=null;
      }
    }
    rows.push(...markers);
    summary.drc={expected:count??null,located:markers.length,status:coverage(count,markers.length,Boolean(drc))};
  }
  if(!stage||stage==='verify'||stage==='signoff'){
    appendSignoffViolations({verdict, folder, root, source, summary, rows});
  }
  const matches=rows.filter(row=>(!check||check===row.check)&&(!object||[row.object,row.net,row.driver,row.instance,row.rule,...(row.objects??[])].includes(object)))
    .sort((a,b)=>(a.slack??0)-(b.slack??0));
  const worst=Object.fromEntries(Object.keys(summary).map(kind=>[kind,matches.find(row=>row.check===kind)]).filter(([,v])=>v));
  return {run:tag,attempt,summary,worst,total:matches.length,rows:matches.slice(offset,offset+limit),
    nextOffset:offset+limit<matches.length?offset+limit:null};
}

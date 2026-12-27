import {orfsReports} from './orfs-reports.mjs';
// Bounded, read-only engineering facts. No inferred completion or signoff.
import {adapterProjection} from './adapter-projection.mjs';
import {recordedOrfsPdk} from '../../../../engine/runner/platforms.mjs';
import fs from 'node:fs';
import path from 'node:path';
import {readMetricsJson} from './state.mjs';
import {endpointSlacks, timingTrace, unconstrainedEndpoints} from './timing-report.mjs';

function text(root, relative, max = 256 * 1024) {
  try {
    const base = fs.realpathSync(root), file = fs.realpathSync(path.resolve(root, relative));
    const rel = path.relative(base, file);
    if (!rel || rel === '..' || rel.startsWith('..' + path.sep) || path.isAbsolute(rel)) return null;
    const stat = fs.statSync(file); if (!stat.isFile() || stat.size > max) return null;
    return fs.readFileSync(file, 'utf8');
  } catch { return null; }
}
function json(root, relative, max) { try { return JSON.parse(text(root, relative, max) || 'null'); } catch { return null; } }
function directory(root,relative) {
  const base=fs.realpathSync(root), target=fs.realpathSync(path.resolve(root,relative)), rel=path.relative(base,target);
  if (!rel || rel==='..' || rel.startsWith('..'+path.sep) || path.isAbsolute(rel)) throw Error('Outside evidence directory');
  return target;
}

export function parseTimingPaths(source, reportPath, singleCorner = null) {
  return String(source || '').split(/(?=Startpoint:)/).filter(block => /^Startpoint:/.test(block)).slice(0, 20).map(block => {
    const startpoint = /Startpoint:\s*([^\r\n]+)/.exec(block)?.[1] || null;
    const launch = startpoint?.split(/\s+\(/,1)[0].trim();
    const arrival = block.split('data arrival time',1)[0].split(/\r?\n/);
    // Begin at the launch element so a shared clock tree doesn't dominate
    // the highlight for a local data path.
    const start = launch ? arrival.findIndex(line=>{
      const pin = /(?:^|\s)[\^v]\s+(\S+)\s+\(/.exec(line)?.[1];
      return pin === launch || pin?.startsWith(launch+'/');
    }) : -1;
    const route = arrival.slice(Math.max(0,start)).join('\n');
    const slack = Number(/([-+\d.eE]+)\s+slack\s*\(/.exec(block)?.[1] ?? /slack\s*\([^)]*\)\s*([-+\d.eE]+)/.exec(block)?.[1] ?? NaN);
    const pathTime = pattern => {
      const match = pattern.exec(block);
      return match && Number.isFinite(Number(match[1])) ? Number(match[1]) : null;
    };
    return {
      startpoint,
      endpoint: /Endpoint:\s*([^\r\n]+)/.exec(block)?.[1] || null,
      group: /Path Group:\s*([^\r\n]+)/.exec(block)?.[1] || null,
      type: /Path Type:\s*([^\r\n]+)/.exec(block)?.[1] || null,
      corner: /^Corner:\s*(\S+)/m.exec(block)?.[1] ?? singleCorner,
      slack: Number.isFinite(slack) ? slack : null,
      arrival: pathTime(/([-+\d.eE]+)\s+data arrival time/),
      required: pathTime(/([-+\d.eE]+)\s+data required time/),
      nets: [...new Set(Array.from(route.matchAll(/^\s*(\S+)\s+\(net\)\s*$/gm), match => match[1]))],
      instances: [...new Set(Array.from(route.matchAll(/[\^v]\s+(\S+)\/[^/\s]+\s+\([^)\r\n]+\)/g), match => match[1]))],
      trace: timingTrace(block,launch,/Endpoint:\s*(\S+)/.exec(block)?.[1]),
      reportPath,
    };
  });
}

function markerBounds(points) {
  if (!points.length) return {};
  const bounds = [Infinity,Infinity,-Infinity,-Infinity];
  for (const [x,y] of points) {
    bounds[0]=Math.min(bounds[0],x); bounds[1]=Math.min(bounds[1],y);
    bounds[2]=Math.max(bounds[2],x); bounds[3]=Math.max(bounds[3],y);
  }
  return {bounds, x:(bounds[0]+bounds[2])/2, y:(bounds[1]+bounds[3])/2};
}

const coordinate = /([-+\d.eE]+)\s*,\s*([-+\d.eE]+)/g;
const pointsIn = value => Array.from(value.matchAll(coordinate), match => match.slice(1).map(Number))
  .filter(point => point.every(Number.isFinite));

function routeMarkers(source, reportPath) {
  const rows = [];
  for (const entry of (source || '').split(/^violation type:\s*/m).slice(1, 41)) {
    const box = /^\s*bbox\s*=\s*(.*?)(?:\s+on Layer\s+(.+))?\s*$/m.exec(entry);
    if (!box) continue;
    const objects = /^\s*srcs:\s*(.*)$/m.exec(entry)?.[1] || '';
    rows.push({rule:entry.split(/\r?\n/,1)[0].trim(), layer:box[2]?.trim() || null,
      ...markerBounds(pointsIn(box[1])), net:/\bnet:(\S+)/.exec(objects)?.[1] || null,
      instance:/\b(?:inst|instance):(\S+)/.exec(objects)?.[1] || null, reportPath});
  }
  return rows;
}

function streamMarkers(source, reportPath) {
  const top = /<top-cell>([^<]+)<\/top-cell>/.exec(source || '')?.[1];
  if (!top) return [];
  const rows = [];
  for (const item of source.matchAll(/<item>([\s\S]*?)<\/item>/g)) {
    const rule = /<category>([^<]+)<\/category>/.exec(item[1])?.[1]?.replace(/^'|'$/g,'');
    if (!rule || /<cell>([^<]+)<\/cell>/.exec(item[1])?.[1] !== top) continue;
    const geometry = Array.from(item[1].matchAll(/<value>((?:polygon|box|edge|edge-pair|path):[^<]+)<\/value>/g),
      match => pointsIn(match[1])).flat();
    if (!geometry.length) continue;
    rows.push({rule, layer:/^(metal\d+|via\d+|poly)(?:[_.]|$)/i.exec(rule)?.[1]?.toLowerCase() || null,
      ...markerBounds(geometry), reportPath});
    if (rows.length >= 40) break;
  }
  return rows;
}

function timingMetrics(root, {impl, base, binding, flow, attempt}) {
  const nativeTiming = impl && `${impl}/logs/${base}/${binding.file('6_report.json')}`;
  const names = {timing__setup__ws:'setup',timing__hold__ws:'hold',timing__setup__tns:'setupTns',timing__hold__tns:'holdTns',timing__setup__violating__endpoints:'setupEndpoints',timing__hold__violating__endpoints:'holdEndpoints',timing__unconstrained:'unconstrained'};
  const timing = [];
  for (const reportPath of [`${flow}/final/metrics.json`,nativeTiming,`${attempt}/metrics.json`].filter(Boolean)) {
    if (!text(root,reportPath)) continue;
    const raw = readMetricsJson(path.join(root,reportPath),null) || {};
    const metrics = reportPath===nativeTiming ? binding.decode(raw) : raw;
    const corners = new Map();
    for (const [key,value] of Object.entries(metrics)) {
      if (!Number.isFinite(value)) continue;
      const [field,corner='aggregate'] = key.split('__corner:');
      const name = field.replace(/^finish__/,'').replace(/timing__drv__(setup|hold)_violation_count/,'timing__$1__violating__endpoints');
      if (!names[name]) continue;
      const row = corners.get(corner) || {corner,reportPath};
      row[names[name]] = value;
      corners.set(corner,row);
    }
    for (const row of corners.values()) {
      const previous = timing.find(item=>item.corner===row.corner);
      if (!previous) timing.push(row);
      else for (const kind of ['setup','hold']) {
        if (!Number.isFinite(previous[kind]) || previous[kind]!==row[kind]) continue;
        previous[`${kind}Tns`] ??= row[`${kind}Tns`];
        previous[`${kind}Endpoints`] ??= row[`${kind}Endpoints`];
      }
    }
  }
  return timing;
}

function layoutViews(root, {attempt, artifactFile, impl, base}) {
  const checkpoints={floorplan:'2_floorplan',placement:'3_place',cts:'4_cts',route:'5_route'};
  const remoteCheckpoints=new Map((json(root,'ssh-artifacts.json',16*1024*1024)?.files || [])
    .filter(item=>item.kind==='stage' && item.path?.startsWith(attempt+'/')).map(item=>[item.path,item.stamp]));
  const liveOutputs=json(root,`${attempt}/ssh-stage-outputs.json`);
  const stageViews = Object.entries(checkpoints).flatMap(([stage,name])=>{
    const file=artifactFile(`${attempt}/ssh-layout-${stage}.json.gz`);
    const odbPath=impl && `${impl}/results/${base}/${name}.odb`;
    const odb=odbPath && artifactFile(odbPath);
    const catalogStamp=remoteCheckpoints.get(odbPath);
    const remoteStamp=odbPath && (liveOutputs?.[name+'.odb'] || catalogStamp);
    const receipt=json(root,`${attempt}/ssh-layout-${stage}-source.json`);
    const cached=/^layout-data-[a-f0-9]{24}$/.test(receipt?.directory) &&
      (!catalogStamp || receipt.checkpointStamp===catalogStamp) && !!artifactFile(`${attempt}/${receipt.directory}/summary.json${receipt.format==='json'?'':'.gz'}`);
    if (!file && !odb && !remoteStamp && !cached) return [];
    return [{stage,path:file?.path,stamp:file?.stamp,odb,odbPath,remoteStamp,cached,
      congestionStamp:stage==='route' && cached ? receipt.congestionSha256 || receipt.overflowSha256 || null : null}];
  });
  const layoutCheckpoint = impl && ['5_route','5_1_grt','4_cts','3_place']
    .map(name=>artifactFile(`${impl}/results/${base}/${name}.odb`)).find(Boolean) || null;
  const layoutStream = impl && artifactFile(`${impl}/results/${base}/6_final.gds`) || null;
  return {stageViews, layoutCheckpoint, layoutStream};
}

function appendViolationMarkers(markers, root, report) {
  const data=json(root,report.relPath), items=Array.isArray(data) ? data : data?.violations || data?.items || [];
  if (!Array.isArray(items)) return;
  for (const item of items.slice(0,40-markers.length)) if (item && typeof item === 'object') {
    const scale = /^(?:dbu|database.units)$/i.test(item.unit || '') ? Number(item.dbuPerMicron ?? data.dbuPerMicron) : 1;
    markers.push({rule:String(item.rule || item.category || item.type || 'unknown').slice(0,160),
      layer:typeof item.layer==='string' ? item.layer : null,
      x:Number.isFinite(item.x) && scale > 0 ? item.x / scale : null,
      y:Number.isFinite(item.y) && scale > 0 ? item.y / scale : null,
      net:typeof item.net==='string' ? item.net : null,instance:typeof item.instance==='string' ? item.instance : null,reportPath:report.relPath});
  }
}

export function engineeringReports(root, attempt, reports = []) {
  if (!/^attempt-\d+$/.test(attempt || '')) return {steps:[], timing:[], paths:[], markers:[], provenance:null};
  const profile=json(root,'manifest.json')?.flowProfile;
  const artifactFile = relative => {
    try {
      const stat=fs.statSync(directory(root,relative));
      return stat.isFile() && stat.size>0 ? {path:relative, stamp:`${relative}:${stat.mtimeMs}:${stat.size}`} : null;
    } catch { return null; }
  };
  if(profile?.adapters)
    return adapterProjection(profile,attempt,file=>json(root,file,4*1024*1024),artifactFile,file=>text(root,file,1024*1024));
  const flow = `${attempt}/input/runs/flow`;
  const config = json(root, `${attempt}/input/config.json`);
  const top = config?.DESIGN_NAME;
  const platform = recordedOrfsPdk(config?.PDK);
  const impl = platform && typeof top === 'string' && /^[\w$.-]+$/.test(top) ? `${attempt}/implementation` : null;
  const base = `${platform}/${top}/base`;
  const binding = orfsReports(profile);
  const timing = timingMetrics(root, {impl, base, binding, flow, attempt});
  const steps=[];
  try {
    for (const entry of fs.readdirSync(directory(root,flow),{withFileTypes:true}).filter(row=>row.isDirectory() && !row.isSymbolicLink() && /^\d+-/.test(row.name)).sort((a,b)=>a.name.localeCompare(b.name,undefined,{numeric:true})).slice(0,80)) {
      const relative=`${flow}/${entry.name}`;
      const output=json(root,`${relative}/state_out.json`);
      const stats=json(root,`${relative}/runtime.json`);
      steps.push({name:entry.name, status:output ? 'output-recorded' : 'evidence-only', seconds:Number.isFinite(stats?.seconds) ? stats.seconds : null, reportPath:output ? `${relative}/state_out.json` : null});
    }
  } catch {}
  const paths=[],markers=[],constraintChecks=[];
  const excerptFile = `${attempt}/workbench-evidence.json`;
  let excerpts;
  try { excerpts = JSON.parse(text(root,excerptFile,1024*1024) || '{}'); } catch { excerpts = {}; }
  let slackSamples=[];
  if (impl) {
    const finish = `${impl}/reports/${base}/6_finish.rpt`;
    const corners = timing.filter(row=>row.corner!=='aggregate').map(row=>row.corner);
    const singleCorner = corners.length===1 ? corners[0] : null;
    paths.push(...parseTimingPaths(text(root,finish,1024*1024), finish,singleCorner));
    if (!paths.length && excerpts.timingPaths) paths.push(...parseTimingPaths(excerpts.timingPaths,excerptFile,singleCorner));
  }
  const streamReport = json(root,`${attempt}/verdict.json`)?.layout_verification?.report;
  for (const report of reports.slice(0,48)) {
    if (!report.relPath?.startsWith(attempt + '/')) continue;
    if (paths.length < 20 && /timing|sta|checks/i.test(report.relPath)) paths.push(...parseTimingPaths(text(root,report.relPath), report.relPath).slice(0,20-paths.length));
    if (/checks|timing|sta|constraint-coverage/i.test(report.relPath) && report.relPath.endsWith('.rpt')) {
      const source=text(root,report.relPath,1024*1024);
      const check=unconstrainedEndpoints(source,report.relPath);
      if(check)constraintChecks.push(check);
      if (/\/constraint-coverage\.rpt$/.test(report.relPath)) slackSamples=endpointSlacks(source);
    }
    if (/drc|antenna|lvs/i.test(report.relPath) && report.relPath.endsWith('.json')) {
      appendViolationMarkers(markers, root, report);
    }
  }
  if (markers.length < 40 && /^verification-\d+\/drc(?:-reviewed)?\.lyrdb$/.test(streamReport || '')) {
    const file = `${attempt}/${streamReport}`;
    const database = text(root,file,2*1024*1024);
    const projected = !database && excerpts.sources?.markers?.path === streamReport && excerpts.markerItems;
    const extracted = streamMarkers(database || (projected && `<top-cell>${top}</top-cell>${projected}`),
      database ? file : excerptFile).slice(0,40-markers.length);
    markers.push(...extracted.map(marker=>({...marker,sourceReportPath:file})));
  }
  if (impl && markers.length < 40) {
    const drc = `${impl}/reports/${base}/5_route_drc.rpt`;
    markers.push(...routeMarkers(text(root,drc,2*1024*1024),drc).slice(0,40-markers.length));
  }
  const power=json(root,`${attempt}/power-estimate.json`);
  const manifest=json(root,'manifest.json');
  const identity=json(root,`${attempt}/input/task-requirements.json`);
  const {stageViews, layoutCheckpoint, layoutStream} = layoutViews(root, {attempt, artifactFile, impl, base});
  return {steps,timing:timing.slice(0,32),paths:paths.slice(0,20),markers,stageViews,layoutAvailable:!!layoutCheckpoint || stageViews.length>0,layoutCheckpoint,layoutStream,constraintChecks,slackSamples, provenance: config ? {pdk:config.PDK || null, library:config.STD_CELL_LIBRARY || null, clock:config.CLOCK_PORT || null, period:config.CLOCK_PERIOD || null, corners:config.STA_CORNERS || [], image:manifest?.image || null,toolVersions:manifest?.tool_identity || null,acceptanceScope:identity?.acceptanceScope || null,requirementHash:identity?.requirementHash || null,inputLockPath:`${attempt}/input-lock.json`, configPath:`${attempt}/input/config.json`} : null,
    power:power ? {totalW:Number.isFinite(power.total_w)?power.total_w:null,corner:power.corner || null,measurementType:power.measurement_type || null,method:power.method || null,activityAssumption:power.activity_assumption || null,coverageScope:power.coverage_scope || null,configSha256:power.config_sha256 || null,corners:(Array.isArray(power.corners)?power.corners:[]).slice(0,32).map(row=>({corner:row.corner,totalW:row.total_w,internalW:row.internal_w,switchingW:row.switching_w,leakageW:row.leakage_w}))} : null};
}

// Filesystem policy and read-only projection of real run evidence.
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const TAG = /^[A-Za-z0-9_-]{1,60}$/;
const recentReads=new Map();
const authoritativePassed=(verdict,fallback=null)=>['PASS','PASS_WITH_LIMITATIONS'].includes(verdict?.result_status)?true:['FAIL','INCOMPLETE','INVALID_BENCHMARK'].includes(verdict?.result_status)?false:typeof verdict?.passed==='boolean'?verdict.passed:fallback;
const json = (p, fallback = null) => {
  try {
    // ORFS writes Python-style Infinity in some intermediate/final reports.
    // Keep it explicitly nonnumeric, never coerce missing slack to zero.
    const source=fs.readFileSync(p,'utf8').replace(/"(?:\\.|[^"\\])*"|-?\bInfinity\b|\bNaN\b/g,m=>m.startsWith('"')?m:JSON.stringify(m));
    const result=JSON.parse(source);
    recentReads.set(p,{result,at:Date.now()});
    if(recentReads.size>512)recentReads.delete(recentReads.keys().next().value);
    return result;
  } catch {
    // A WSL atomic rename can briefly contend with Windows reads. Retain only
    // a very recent successful snapshot instead of flashing a false failure.
    const last=recentReads.get(p);
    return last&&Date.now()-last.at<2000?last.result:fallback;
  }
};
function atomic(p, data) {
  fs.mkdirSync(path.dirname(p), { recursive: true });
  const tmp = p + '.' + process.pid + '.' + crypto.randomUUID() + '.tmp';
  try {
    fs.writeFileSync(tmp, JSON.stringify(data, null, 2), {flag:'wx'});
    for(let attempt=0;;attempt++) {
      try {fs.renameSync(tmp,p);break;}
      catch(e) {
        // Windows readers and antivirus can briefly deny replacement. Never
        // delete the destination: preserve its previous valid snapshot.
        if(!['EPERM','EACCES','EBUSY'].includes(e.code)||attempt>=9)throw e;
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0,Math.min(25*(attempt+1),100));
      }
    }
  } finally {try{fs.unlinkSync(tmp);}catch(e){if(e.code!=='ENOENT')throw e;}}
}
function within(root, rel, mustExist = true) {
  if (typeof rel !== 'string' || path.isAbsolute(rel) || rel.includes('\0')) throw Error('Select a path inside the run');
  const resolvedRoot = fs.realpathSync(root), target = path.resolve(resolvedRoot, rel);
  const inside = p => p === resolvedRoot || p.startsWith(resolvedRoot + path.sep);
  if (!inside(target)) throw Error('Path outside run directory');
  let existing = target;
  if (!mustExist) {
    // New output files must also stay confined through their existing parents.
    // lstat deliberately keeps dangling links visible so realpath rejects them.
    while (existing !== resolvedRoot) {
      try { fs.lstatSync(existing); break; }
      catch (error) { if (error.code !== 'ENOENT') throw error; existing = path.dirname(existing); }
    }
  }
  if (!inside(fs.realpathSync(existing))) throw Error('Symlink points outside the run');
  return target;
}
function validateProvider(s) {
  const endpoint = String(s.endpoint || '').trim(), model = String(s.model || '').trim();
  let u;try{u=new URL(endpoint);}catch{throw Error('Enter a complete HTTPS API URL');}
  if (u.protocol !== 'https:' || u.username || u.password || u.search || u.hash || !u.pathname.endsWith('/chat/completions')) throw Error('Use an HTTPS /chat/completions URL without credentials or query parameters');
  if (!/^[a-zA-Z0-9._:/-]{1,120}$/.test(model)) throw Error('Invalid model name');
  if (!/^[a-zA-Z0-9_.-]{1,50}$/.test(s.distro || 'Ubuntu')) throw Error('Invalid WSL distribution name');
  const contextWindow=Number(s.contextWindow??128000);if(!Number.isInteger(contextWindow)||contextWindow<4096||contextWindow>2000000)throw Error('Context window must be 4096–2000000 tokens');
  return { endpoint, model, contextWindow, thinking: s.thinking !== false, distro: s.distro || 'Ubuntu', useProjectKey: !!s.useProjectKey };
}
function validateBudget(s){
  for(const [key,lo,hi]of [['attempts',1,3],['timeout',30,7200]])if(!Number.isInteger(s[key])||s[key]<lo||s[key]>hi)throw Error(`${key} must be an integer from ${lo} to ${hi}`);
  return {attempts:s.attempts,timeout:s.timeout};
}
function eventsAt(dir, filename='events.jsonl') {
  try { return fs.readFileSync(path.join(dir, filename), 'utf8').split('\n').filter(Boolean).flatMap(line => { try { return [JSON.parse(line)]; } catch { return []; } }); } catch { return []; }
}
function brief(dir, meta = {}) {
  const manifest = json(path.join(dir,'manifest.json'), {}), summary = json(path.join(dir,'summary.json'));
  const status = json(path.join(dir,'desktop-status.json'), {}), legacy = json(path.join(dir,'status.json'), {});
  const attempts = fs.existsSync(dir) ? fs.readdirSync(dir).filter(name => /^attempt-\d+$/.test(name)).sort((a,b)=>Number(a.slice(8))-Number(b.slice(8))) : [];
  const verdict = attempts.length ? json(path.join(dir, attempts.at(-1), 'verdict.json'), null) : null;
  const passed = authoritativePassed(verdict, summary?.passed);
  const resultStatus = typeof verdict?.result_status === 'string' ? verdict.result_status : summary?.result_status || null;
  const hasVerdict = typeof verdict?.passed === 'boolean' || typeof verdict?.result_status === 'string';
  const recordedState = status.state || (summary ? (summary.passed ? 'passed':'failed') : 'historical-incomplete');
  const state = hasVerdict && !['running','paused','pausing','cancelling','starting'].includes(recordedState)
    ? (passed === true ? 'passed' : 'failed') : recordedState;
  const effectiveSummary = summary ? {...summary,
    ...(passed !== null ? {passed} : {}),
    ...(resultStatus ? {result_status: resultStatus} : {}),
    ...(typeof verdict?.invalid_benchmark === 'boolean' ? {invalid_benchmark: verdict.invalid_benchmark} : {}),
  } : summary;
  return { id:path.basename(dir), title:meta.title || path.basename(dir), benchmark:manifest.benchmark || status.benchmark || 'unknown', mode:manifest.mode || status.mode || 'eda',
    state, summary: effectiveSummary, verdict, resultStatus,
    imported:!!meta.imported, archived:!!meta.archived, created:meta.created || fs.statSync(dir).birthtime.toISOString(), attempt:legacy.attempt || summary?.attempts || 0,
    activity:status.activity || legacy.last_event?.action || '', error:status.error || summary?.error || null };
}
const detailCache=new Map();
function detail(dir,meta={},options={}){
  const stamp=p=>{try{const s=fs.statSync(p);return s.mtimeMs+':'+s.size;}catch{return '';}};
  const attempts=fs.readdirSync(dir).filter(n=>/^attempt-\d+$/.test(n)).sort((a,b)=>Number(a.slice(8))-Number(b.slice(8))),last=attempts.at(-1)||'';
  const key=[dir,options.includeFiles!==false,stamp(path.join(dir,'events.jsonl')),stamp(path.join(dir,'summary.json')),stamp(path.join(dir,last,'verdict.json')),stamp(path.join(dir,last,'power-estimate.json')),stamp(path.join(dir,'llm')),options.includeFiles!==false?Math.floor(Date.now()/5000):0].join('|');
  if(detailCache.has(key)){const d=detailCache.get(key);return {...d,...brief(dir,meta),status:json(path.join(dir,'desktop-status.json'),{})};}
  const d=detailUncached(dir,meta,options);detailCache.set(key,d);if(detailCache.size>20)detailCache.delete(detailCache.keys().next().value);return d;
}
function detailUncached(dir, meta = {}, options = {}) {
  const info = brief(dir, meta), events = eventsAt(dir), turns = [];
  const llm = path.join(dir,'llm');
  if (fs.existsSync(llm)) for (const name of fs.readdirSync(llm).filter(n => /response\.json$/.test(n)).sort()) {
    const r = json(path.join(llm,name)); if (!r) continue;
    const m = r.choices?.[0]?.message || {};
    turns.push({id:name.replace('-response.json',''), model:r.model, usage:r.usage, content:m.content || '', reasoning:m.reasoning_content || '', toolCalls:m.tool_calls||[], finish:r.choices?.[0]?.finish_reason});
  }
  const attempts = fs.readdirSync(dir,{withFileTypes:true}).filter(e=>e.isDirectory()&&!e.isSymbolicLink()&&/^attempt-\d+$/.test(e.name)).map(e=>e.name).sort((a,b)=>Number(a.slice(8))-Number(b.slice(8)));
  const last = attempts.at(-1), work = last && path.join(dir,last);
  const verdict = work ? json(path.join(work,'verdict.json')) : null;
  const metrics = work ? json(path.join(work,'input/runs/flow/final/metrics.json'), {}) : {};
  const artifacts = Object.entries(verdict?.artifacts || {}).map(([kind,a]) => ({...a, kind, path:last + '/' + a.path}));
  const files = [];
  function walk(folder, depth = 0) {
    if (depth > 9 || files.length >= 2400) return;
    for (const entry of fs.readdirSync(folder,{withFileTypes:true})) {
      if (files.length >= 2400 || entry.isSymbolicLink()) continue;
      const p = path.join(folder,entry.name), rel = path.relative(dir,p).replaceAll('\\','/');
      if (entry.isDirectory()) { if (!['src','llm','_tmp','tmp'].includes(entry.name)) walk(p,depth+1); }
      else if (/\.(json|jsonl|log|rpt|sdc|txt|gds|def|lef|v|odb|png|md)$/.test(entry.name)) files.push({path:rel,bytes:fs.statSync(p).size});
    }
  }
  if(options.includeFiles!==false)walk(dir);
  return {...info, manifest:json(path.join(dir,'manifest.json'),{}), events, controls:eventsAt(dir,'desktop-actions.jsonl'), turns, attempts, verdict, metrics, power:work?json(path.join(work,'power-estimate.json'))||require('./power').existingPower(work):null, artifacts, files,
    stream:json(path.join(dir,'model-stream.json')), plan:json(path.join(dir,'agent-memory.json'))||json(path.join(dir,'harness-plan.json')),
    chat:json(path.join(dir,'desktop-chat.json'),[]), status:json(path.join(dir,'desktop-status.json'),{})};
}
function readFile(dir, rel) {
  const p = within(dir,rel);
  if (!fs.statSync(p).isFile()) throw Error('Select a file');
  if (!/\.(json|jsonl|log|rpt|sdc|txt|md|v|lef|def)$/.test(p)) throw Error('Open the folder or export this binary artifact');
  const max = 240000, size = fs.statSync(p).size, fd = fs.openSync(p,'r');
  try { const b = Buffer.alloc(Math.min(size,max)); fs.readSync(fd,b,0,b.length,Math.max(0,size-max)); return {text:b.toString('utf8'),truncated:size>max,bytes:size,path:rel}; } finally { fs.closeSync(fd); }
}
const sha = p => crypto.createHash('sha256').update(fs.readFileSync(p)).digest('hex');
function resultDelta(current,previous){
 const hash=current?.manifest?.task?.requirementHash;
 if(!hash||hash!==previous?.manifest?.task?.requirementHash)return {comparable:false,reason:'No previous run with the same requirements'};
 const keys={area:'design__instance__area',setup:'timing__setup__ws',hold:'timing__hold__ws'},delta={};for(const [k,key]of Object.entries(keys)){const a=current.metrics[key],b=previous.metrics[key];delta[k]=Number.isFinite(a)&&Number.isFinite(b)?a-b:null;}
 const violations=m=>{const a=['route__drc_errors','magic__drc_error__count','klayout__drc_error__count','design__lvs_error__count','route__antenna_violation__count','design__xor_difference__count'].map(k=>m[k]);return a.every(Number.isFinite)?a.reduce((n,v)=>n+v,0):null;};const a=violations(current.metrics),b=violations(previous.metrics);delta.violations=a!==null&&b!==null?a-b:null;return {comparable:true,previous:previous.id,delta};
}
module.exports = {resultDelta,TAG,json,atomic,within,validateProvider,validateBudget,eventsAt,brief,detail,readFile,sha};

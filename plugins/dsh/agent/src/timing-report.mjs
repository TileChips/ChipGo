const number = /[-+]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][-+]?\d+)?/g;
const pin = description => /^[v^]\s+(\S+)\s+\(([^)]+)\)/.exec(description);

/** OpenSTA aligns populated values to the right of each named column. */
export function timingTrace(block, launch, endpoint) {
  const lines = block.split(/\r?\n/);
  const header = lines.find(line=>/\bDelay\s+Time\s+Description\s*$/.test(line));
  if (!header) return null;
  const columns = [...header.matchAll(/Fanout|Cap|Slew|Delay|Time/g)]
    .map(match=>({key:match[0].toLowerCase(), edge:match.index+match[0].length}));
  const width = columns.at(-1).edge;
  const arrivalEnd = lines.findIndex(line=>/\bdata arrival time\s*$/.test(line));
  if (arrivalEnd < 0) return null;
  const parse = line => {
    const description = line.slice(width).trim();
    if (!description || !/^[\s\d.+Ee-]*$/.test(line.slice(0,width))) return null;
    const values = {};
    for (const token of line.slice(0,width).matchAll(number)) {
      const edge=token.index+token[0].length;
      const column=columns.reduce((best,item)=>Math.abs(item.edge-edge)<Math.abs(best.edge-edge)?item:best);
      values[column.key]=Number(token[0]);
    }
    const point=pin(description);
    const net=/^(\S+)\s+\(net\)$/.exec(description)?.[1];
    const instance=point?.[1].includes('/') ? point[1].slice(0,point[1].lastIndexOf('/')) : null;
    return {description, ...values, point:point?.[1]??null, instance, cell:instance?point[2]:null, net:net??null};
  };
  const launchRows=lines.slice(lines.indexOf(header)+1,arrivalEnd).map(parse).filter(Boolean);
  const capture=lines.slice(arrivalEnd+1).map(parse).filter(Boolean);
  const isElement=(row,name)=>name && (row.point===name || row.point?.startsWith(name+'/'));
  const start=launchRows.findIndex(row=>isElement(row,launch));
  const clock = (rows, boundary) => {
    const edge=rows.find(row=>/^clock .+ \((?:rise|fall) edge\)$/.test(row.description));
    const explicit=rows.find(row=>/^clock network delay\b/.test(row.description));
    const last=boundary?.time ?? explicit?.time;
    return {name:edge?.description.match(/^clock (.+) \((?:rise|fall) edge\)$/)?.[1]??null,
      edge:edge?.time??null, arrival:last??null,
      latency:Number.isFinite(last)&&Number.isFinite(edge?.time)?last-edge.time:null};
  };
  const launchClock=clock(launchRows,start>=0 && launchRows[start+1]?.instance===launchRows[start]?.instance && launchRows[start]?.instance
    ? launchRows[start] : null);
  const captureEnd=capture.findIndex(row=>/^(?:clock reconvergence|clock uncertainty|library |data required)/.test(row.description));
  const clockRows=captureEnd===-1?capture:capture.slice(0,captureEnd);
  const captureClock=clock(clockRows,clockRows.find(row=>isElement(row,endpoint)));
  const stages=[];
  let prior=null, pending=null;
  for(const row of launchRows.slice(Math.max(0,start))){
    if(row.net){pending=row.net;continue;}
    if(!row.point) continue;
    const cellArc=row.instance && prior?.instance===row.instance && !pending;
    stages.push({...row,net:pending,kind:pending?'net':cellArc?'cell':'point'});
    prior=row;pending=null;
  }
  const depth=new Set(stages.filter(row=>row.kind==='cell' && row.instance!==launch && row.instance!==endpoint).map(row=>row.instance)).size;
  const skew=Number.isFinite(launchClock.latency)&&Number.isFinite(captureClock.latency)?captureClock.latency-launchClock.latency:null;
  return {stages:stages.slice(0,240),stageCount:stages.length,depth:start>=0?depth:null,launchClock,captureClock,skew};
}

export function unconstrainedEndpoints(source, reportPath) {
  const section=String(source??'').split(/^\s*check_setup -verbose -unconstrained_endpoints\s*$/m)[1];
  if (!section) return null;
  const heading=/^\s*Warning: There (?:is|are) (\d+) unconstrained endpoints?\./m.exec(section);
  if (!heading) return {reportPath,expected:section.includes('ChipGO endpoint coverage completed')?0:null,endpoints:[]};
  const endpoints=[];
  for(const line of section.slice(heading.index+heading[0].length).split(/\r?\n/)){
    if(!line.trim())continue;
    if(!/^\s+\S+\s*$/.test(line)) break;
    endpoints.push(line.trim());
    if(endpoints.length>=240)break;
  }
  return {reportPath,expected:Number(heading[1]),endpoints};
}

export function endpointSlacks(source) {
  const block=/^ChipGO endpoint slack samples\r?\n([\s\S]*?)^ChipGO endpoint slack samples completed\s*$/m.exec(source || '')?.[1];
  if (!block) return [];
  const values=[];
  for(const line of block.split(/\r?\n/)){
    const match=/\s([-+\d.eE]+)\s+\((?:MET|VIOLATED)\)\s*$/.exec(line);
    if (match && Number.isFinite(Number(match[1]))) values.push(Number(match[1]));
    if(values.length>=4000)break;
  }
  return values;
}

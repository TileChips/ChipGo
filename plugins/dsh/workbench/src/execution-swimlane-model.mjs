import {flowStages} from './flow-stages.mjs';

const elapsedEnd = (event, sampledAt) => Math.max(event.startedAt,
  event.endedAt ?? (event.status === 'running' ? sampledAt : event.startedAt));

// Each column runs on its own elapsed-time axis. A gap means the available
// evidence has no operation interval at that instant.
export function organizeExecution(events, stages, sampledAt) {
  const attemptsByNumber = new Map();
  const visibleStages = new Set(stages);
  for (const event of events) {
    const attempt = event.attempt ?? null;
    const stage = event.stage ?? null;
    visibleStages.add(stage);
    let column = attemptsByNumber.get(attempt);
    if (!column) {
      column = {attempt, start:event.startedAt, end:event.startedAt, lanes:new Map(), entries:[]};
      attemptsByNumber.set(attempt, column);
    }
    const end = elapsedEnd(event, sampledAt);
    const entry = {event, start:event.startedAt, end};
    column.entries.push(entry);
    column.start = Math.min(column.start, entry.start);
    column.end = Math.max(column.end, end);
    if (!column.lanes.has(stage)) column.lanes.set(stage, []);
    const tracks = column.lanes.get(stage);
    let track = tracks.find(item => item.until < entry.start);
    if (!track) { track = {until:0, entries:[]}; tracks.push(track); }
    track.until = end;
    track.entries.push(entry);
  }
  const attempts = [...attemptsByNumber.values()].sort((a,b) => (a.attempt ?? 0) - (b.attempt ?? 0));
  for (const column of attempts) {
    column.duration = column.end - column.start;
    column.coverage = coverage(column.entries);
  }
  const rows = [...new Set([null, 'input', 'functional', ...flowStages.map(stage=>stage.key),
    'verify', ...stages, ...visibleStages])].filter(stage => visibleStages.has(stage));
  return {attempts, rows};
}

export function executionWidths(durations,available,zoom=1) {
  const minimum=138, inset=32;
  const longest=Math.max(1,...durations);
  const room=Math.max(available,durations.length*minimum,250);
  const minimumScale=105/longest;
  let lower=minimumScale, upper=Math.max(room/longest,lower);
  for(let i=0;i<28;i++){
    const scale=(lower+upper)/2;
    const required=durations.reduce((sum,duration)=>sum+Math.max(minimum,duration*scale+inset),0);
    if(required<=room)lower=scale;
    else upper=scale;
  }
  return durations.map(duration=>{
    const track=Math.max(1,duration*lower*zoom);
    return {track,column:Math.max(minimum,track+inset)};
  });
}

function coverage(entries) {
  const boundaries = [...new Set(entries.flatMap(entry => [entry.start, entry.end]))].sort((a,b) => a-b);
  const segments = [];
  for (let i = 1; i < boundaries.length; i++) {
    const start = boundaries[i-1], end = boundaries[i];
    const active = entries.filter(entry => entry.start <= start && entry.end >= end);
    const entry = active.findLast(item => item.event.stage != null) ?? active.at(-1);
    const previous = segments.at(-1);
    if (previous && previous.entry === entry && (entry || !entries.some(item => item.start === start))) {
      previous.end = end;
    } else {
      segments.push({start, end, entry});
    }
  }
  return segments;
}

export function inspectExecution(column, time, stage) {
  const matches = ({start,end}) => start <= time && (time < end || time === end && time === column.end);
  if (stage !== undefined) {
    const observation = column.lanes.get(stage)?.flatMap(track => track.entries).findLast(matches);
    if (observation) return {entry:observation};
  }
  const segment = column.coverage.find(matches);
  if (segment?.entry) return {entry:segment.entry};
  if (!segment) return {entry:column.entries.findLast(matches)};
  const before = column.entries.filter(entry => entry.end <= segment.start)
    .reduce((latest, entry) => !latest || entry.end >= latest.end ? entry : latest, null);
  const after = column.entries.find(entry => entry.start >= segment.end);
  return {gap:segment, before:before?.event, after:after?.event};
}
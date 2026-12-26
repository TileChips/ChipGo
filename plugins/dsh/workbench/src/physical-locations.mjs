import {lz} from './i18n.js';

export const endpointLabel = point => point?.split(/\s+\(/,1)[0] || '—';

// The flow and power analysis may copy the same STA path report. Merge exact
// path facts within the same named corner, retaining every report reference.
export function uniqueTimingPaths(rows = []) {
  const records = new Map();
  for (const row of Array.isArray(rows) ? rows : []) {
    if (!row || typeof row !== 'object') continue;
    const corner = row.corner || /(?:^|\/)((?:max|min|nom)_(?:ff|ss|tt)_[^/]+)\//.exec(row.reportPath || '')?.[1] || null;
    const key = JSON.stringify([row.startpoint,row.endpoint,row.group,row.type,row.slack,row.arrival,row.required,corner || row.reportPath]);
    const record = records.get(key) || {...row,corner,reportPaths:[]};
    if (row.reportPath && !record.reportPaths.includes(row.reportPath)) record.reportPaths.push(row.reportPath);
    records.set(key,record);
  }
  return [...records.values()];
}

export const timingPathKind = row => ({min:'hold',max:'setup'})[row.type?.trim().toLowerCase()] ?? 'other';
export function prioritizedTimingPaths(rows = []) {
  const rank = {setup:0,hold:1,other:2};
  const slack = row => typeof row.slack==='number' && Number.isFinite(row.slack) ? row.slack : Infinity;
  return uniqueTimingPaths(rows).sort((a,b)=>rank[timingPathKind(a)]-rank[timingPathKind(b)] || slack(a)-slack(b) || String(a.corner||'').localeCompare(String(b.corner||'')));
}

export const issueCategories = () => ({timing:lz('时序','Timing'),physical:lz('物理','Physical'),flow:lz('流程','Flow'),
  external:lz('外部验收','External acceptance'),functional:lz('功能','Functional'),power:lz('功耗','Power'),acceptance:lz('验收','Acceptance')});

export function timingIssueEvidence(run, kind, wns, paths = prioritizedTimingPaths(run?.engineering?.paths)) {
  const index = paths.findIndex(row=>timingPathKind(row)===kind && Number.isFinite(row.slack) && row.slack < 0);
  const path = paths[index];
  const timing = run?.engineering?.timing ?? [];
  const sameSlack = row => Number.isFinite(row[kind]) && Math.abs(row[kind]-wns) < 1e-6;
  const totals = timing.find(row=>sameSlack(row) && row.corner===path?.corner)
    ?? timing.find(row=>sameSlack(row) && row.corner==='aggregate')
    ?? (timing.filter(sameSlack).length===1 ? timing.find(sameSlack) : null);
  const locate = path?.nets?.length || path?.instances?.length ? {kind:'path',value:index} : null;
  return {path,index,locate,tns:totals?.[`${kind}Tns`],endpoints:totals?.[`${kind}Endpoints`],
    reportPath:path?.reportPath ?? totals?.reportPath};
}

export function markerIssueLocation(markers = [], issue) {
  const pattern = {routeDrc:/(?:route[_-]?drc|detailed.?route)/i,klayoutDrc:/(?:\.lyrdb$|klayout.*drc)/i,
    magicDrc:/magic.*drc/i,antenna:/antenna/i,lvs:/lvs/i,xor:/xor/i}[issue.id];
  const available = row => (Number.isFinite(row.x) && Number.isFinite(row.y)) || row.net || row.instance;
  const index = markers.findIndex(row=>issue.reportPath &&
    (row.reportPath===issue.reportPath || row.sourceReportPath===issue.reportPath) && available(row));
  const match = index >= 0 ? index : markers.findIndex(row=>available(row) &&
    (['physical','physical-check'].includes(issue.id) || pattern?.test(row.sourceReportPath || row.reportPath || '')));
  if (match < 0) return null;
  const row = markers[match];
  if (Number.isFinite(row.x) && Number.isFinite(row.y)) return {kind:'marker',value:match};
  return row.net ? {kind:'net',value:row.net} : {kind:'instance',value:row.instance};
}

export function timingReportLabel(file) {
  const parts=String(file).split(/[\\/]/);
  return [parts.find(part=>/^\d+-/.test(part)) || 'STA',parts.at(-1)].join(' / ');
}

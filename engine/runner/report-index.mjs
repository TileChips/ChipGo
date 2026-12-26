import fs from 'node:fs';
import path from 'node:path';

export function evidenceReference(relative,tag=null) {
  return {evidenceId:'ev1-'+Buffer.from(JSON.stringify([tag,relative])).toString('base64url'),
    path:relative,...(tag?{tag}:{})};
}

export function evidenceStage(relative) {
  const name=relative.toLowerCase();
  if (/\/rtl-functional\/|\/synthesis-functional\//.test(name)) return 'functional';
  if (/metrics-route-|routing-progress|(?:global|detailed)routing|stamidpnr|\/route(?:[-./]|$)|\/congestion[^/]*\.rpt$/.test(name)) return 'route';
  if (/\/verdict\.json$|verification-progress|(?:^|\/)verification-[^/]+\/|verifier\.log/.test(name)) return 'verify';
  if (/metrics-signoff-|\/final\/|signoff|stapostpnr|extracted_sta|power-estimate|\/power\//.test(name)) return 'signoff';
  if (/synthesis|yosys|constraint-admission/.test(name)) return 'synthesis';
  if (/floorplan|placement|place(?:ment)?-/.test(name)) return 'placement';
  if (/functional|oracle/.test(name)) return 'functional';
  return 'run';
}

// Bounded discovery, with pagination and explicit scan limits. Never follow
// symlinks supplied by a project; paths are relative to the actual run root.
export function reportIndex(job, {prefix = '', offset = 0, limit = 100, stage, filter} = {}) {
  if (typeof prefix !== 'string' || prefix.includes('..') || path.isAbsolute(prefix) || /[:\\]/.test(prefix)) throw Error('prefix must be a relative path prefix in the report index');
  if (!Number.isInteger(offset) || offset < 0 || !Number.isInteger(limit) || limit < 1 || limit > 500) throw Error('Use offset >= 0 and limit 1–500');
  const reports = [];
  let visited = 0, truncated = false;
  const walk = (dir, depth) => {
    if (depth > 12 || visited >= 20000) { truncated = true; return; }
    let entries;
    try { entries = fs.readdirSync(dir, {withFileTypes:true}).sort((a,b) => b.name.localeCompare(a.name)); }
    catch (error) { if (error.code === 'ENOENT') return; throw error; }
    for (const entry of entries) {
      if (++visited > 20000) { truncated = true; break; }
      if (entry.isSymbolicLink()) continue;
      const full = path.join(dir, entry.name), relative = path.relative(job, full).replaceAll('\\','/');
      if (entry.isDirectory()) {
        if (!prefix || prefix.startsWith(relative + '/') || relative.startsWith(prefix)) walk(full, depth+1);
      } else if (entry.isFile() && relative.startsWith(prefix) && /\.(json|jsonl|log|rpt|sdc|txt|md|lyrdb|lvsdb)$/i.test(entry.name) &&
          (!stage || evidenceStage(relative)===stage) && (typeof filter!=='function' || filter(relative))) reports.push(relative);
    }
  };
  if (fs.existsSync(job)) walk(job, 0);
  const priority = name => /(?:^|\/)(?:verdict|constraint-admission|synthesis-admission|summary)\.json$/.test(name) ? 0 : /execution\.json$/.test(name) ? 1 : 2;
  reports.sort((a,b) => priority(a)-priority(b) || b.localeCompare(a, undefined, {numeric:true}));
  return {reports:reports.slice(offset, offset+limit), report_count:reports.length,
    next_offset:offset+limit<reports.length?offset+limit:null, scan_truncated:truncated,
    ...(truncated?{hint:'Scan limit reached. Narrow the prefix to an attempt or step.'}:{})};
}

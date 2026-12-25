import fs from 'node:fs';
import path from 'node:path';
import {confined, digest} from '../../harness/project.mjs';
import {readJson} from '../../dsh-shell/eda/state.mjs';
import {isSshOrfsRun, sshDelivery} from '../../dsh-shell/eda/ssh-delivery.mjs';
import {readRun} from '../../dsh-shell/eda/runs.mjs';
import {resolveWork} from './evidence.mjs';

// The SSH summary contains only the estimate. Fetch just the indexed corner
// reports, never VCDs or arbitrary model-supplied paths.
export async function hydratePower(session, s, transfer = sshDelivery) {
  const dir = resolveWork(session, s),
    run = readRun(session, s.runId).run;
  if (run.tag !== s.tag || !isSshOrfsRun(run)) return false;
  const corners = readJson(path.join(dir, 'power-estimate.json'))?.corners;
  if (!Array.isArray(corners) || corners.length > 16) return false;
  const index = readJson(path.join(dir, '../ssh-artifacts.json'))?.files ?? [];
  let changed = false;
  for (const corner of corners) {
    if (
      !/^power-[\w-]+\/[\w.-]+\/power\.rpt$/.test(corner.path) ||
      !/^[a-f0-9]{64}$/.test(corner.sha256)
    )
      continue;
    const relative = path.basename(dir) + '/' + corner.path;
    if (!index.some((f) => f.path === relative && f.bytes > 0 && f.bytes <= 1048576)) continue;
    if (fs.existsSync(confined(dir, corner.path, true))) continue;
    await transfer(session.workspace, run, {action: 'download', path: relative});
    if (digest(confined(dir, corner.path)) !== corner.sha256)
      throw Error('SSH power report digest mismatch');
    changed = true;
  }
  return changed;
}

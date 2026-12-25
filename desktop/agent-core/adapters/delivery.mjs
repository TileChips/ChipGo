import path from 'node:path';
import {readJson} from '../../dsh-shell/eda/state.mjs';
import {confined, digest} from '../../harness/project.mjs';
import {validate} from './evidence.mjs';
import {seal} from '../state/evaluation.mjs';
export function selectDelivery(view) {
  const {accepted, delivery} = view.pointers;
  const base = view.snapshot.find((r) => r.id === accepted);
  const row = view.snapshot.find((r) => r.id === (delivery ?? accepted));
  if (!base?.accepted || !row?.accepted || !row.acceptanceId || seal(row) !== seal(base))
    throw Error('Missing or inconsistent delivery seal');
  return row;
}
export function deliveryReceipt(session, view) {
  const s = selectDelivery(view),
    work = validate(session, s);
  const verdict = readJson(path.join(work, 'verdict.json'));
  if (verdict?.acceptance_id !== s.acceptanceId || !verdict.passed)
    throw Error('Stale delivery acceptance');
  const registered = readJson(path.join(work, '../manifest.json'))?.flowProfile?.adapters;
  const layout = registered ? verdict.artifacts?.layout : verdict.artifacts?.gds;
  if (!layout?.sha256 || digest(confined(work, layout.path)) !== layout.sha256)
    throw Error('Missing or altered layout');
  const gds = !registered || /^(gds|gdsii)$/i.test(layout.format);

  return {
    snapshot: s.id,
    version: view.scope.version,
    accepted: view.pointers.accepted,
    tag: s.tag,
    runId: s.runId,
    attempt: s.attempt,
    acceptanceId: s.acceptanceId,
    ...(registered ? {layout} : {}),
    ...(gds ? {gds: {path: layout.path, sha256: layout.sha256}} : {}),
    artifacts: Object.fromEntries(
      Object.entries(verdict.artifacts)
        .filter(
          ([kind, e]) =>
            (registered || ['gds', 'def', 'nl', 'lef', 'odb', 'sdc'].includes(kind)) &&
            e?.path &&
            e.sha256,
        )
        .map(([kind, e]) => [
          kind,
          {
            path: 'attempt-' + String(s.attempt).padStart(2, '0') + '/' + e.path,
            sha256: e.sha256,
            bytes: e.bytes,
          },
        ]),
    ),
    seal: seal(s),
  };
}

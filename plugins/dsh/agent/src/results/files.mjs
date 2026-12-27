import fs from 'node:fs';
import path from 'node:path';
import {EDA_RUNTIME_RELATIVE} from '../../../../../engine/runner/runtime-paths.cjs';
import {readJson} from '../../../../../engine/runner/api/projects.mjs';

export const MAX_RESULT_BYTES = 2 * 1024 * 1024;

export function engineRunsRoot(workspace) {
  return path.join(workspace, `${EDA_RUNTIME_RELATIVE}/runs`);
}

export function safeStat(file) {
  try {
    return fs.statSync(file);
  } catch {
    return null;
  }
}

/** Regular-file stat or null; directories and unreadable paths are skipped. */
export function regularFileStat(file) {
  const stat = safeStat(file);
  return stat && stat.isFile() ? stat : null;
}

/** Bounded JSON read for attempt results; oversized files are reported as missing. */
export function readResultJson(file, fallback = null) {
  const stat = regularFileStat(file);
  if (!stat || stat.size > MAX_RESULT_BYTES) return fallback;
  return readJson(file, fallback);
}

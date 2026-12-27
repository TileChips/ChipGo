import fs from 'node:fs';
import path from 'node:path';
import {readJson} from '../state.mjs';

export function ownedTags(session) {
  const tags = new Set();
  try {
    for (const entry of fs.readdirSync(session.runsDir, {withFileTypes: true})) {
      if (!entry.isDirectory()) continue;
      const run = readJson(path.join(session.runsDir, entry.name, 'run.json'), null);
      if (run?.tag) tags.add(run.tag);
    }
  } catch {}
  const record = readJson(session.sessionFile, null) || {};
  for (const tag of record.boundTags || []) tags.add(tag);
  return tags;
}

export function bindTag(session, tag) {
  const record = readJson(session.sessionFile, null) || {};
  const tags = new Set(record.boundTags || []);
  tags.add(tag);
  session.persist({currentTag: tag, boundTags: [...tags]});
}

import fs from 'node:fs';
import path from 'node:path';
import repositories from '../harness/repositories.json' with {type:'json'};
import {execFileSync} from 'node:child_process';

export function checkReleaseDocuments(root, version, channel) {
  for (const language of ['zh','en']) {
    const read = name => fs.readFileSync(path.join(root,'docs',language,name),'utf8');
    const record = read('VALIDATION-'+version+'.md');
    const notes = read('RELEASE_NOTES.md');
    const heading = '## ChipGO v'+version;
    if (!record.startsWith('# ChipGO v'+version+' ') ||
        !record.split(/\r?\n/).includes('<!-- chipgo-channel: '+channel+' -->') ||
        read('CHANGELOG.md').split(/\r?\n/).find(line => line.startsWith('## ')) !== heading ||
        notes.split(/\r?\n/)[0] !== heading || !notes.slice(heading.length).trim()) {
      throw Error('Release version or channel mismatch in docs/'+language);
    }
    const foreign = (notes.match(/[\w.-]+\/ChipGO\b/gi) || [])
      .some(repo => repo.toLowerCase() !== repositories.publicRelease.toLowerCase());
    if (channel === 'public' && (foreign || /私库|私测(?:发行|版|包)|private (?:release|repository|collaborator release)/i.test(notes))) {
      throw Error('Development notes in public release');
    }
  }
}

// Source snapshots contain the reviewed Git tree only. Neither the checkout,
// ignored profiles nor commits from the development repository are exported.
export function checkedTree(root, commit) {
  const git = args => execFileSync('git',args,{cwd:root,encoding:'utf8',maxBuffer:16*1024*1024});
  if (!/^[a-f0-9]{40}$/.test(commit)) throw Error('Expected a full reviewed commit ID');
  const tree = git(['rev-parse','--verify',commit+'^{tree}']).trim();
  for (const file of git(['ls-tree','-rz','--name-only',tree]).split('\0')) {
    if (/(?:^|\/)(?:\.runtime|\.git|node_modules|\.env(?:\..*)?|dsh-home|eda-agent-api|(?:operator-|approval-)?token|connection\.json|private-collaborators\.txt)(?:\/|$)/i.test(file)) {
      throw Error('Unexpected local data in release source: '+file);
    }
  }
  return tree;
}

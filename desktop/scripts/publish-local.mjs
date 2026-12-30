// Direct GitHub Release publication. No Actions dispatch or hosted runner required.
import {checkReleaseDocuments,checkedTree} from './release-source.mjs';
import fs from 'node:fs';
import integrity from '../src/update-integrity.cjs';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {execFileSync} from 'node:child_process';
import {parseArgs} from 'node:util';
import {INTEGRITY,installerUploads,verifySetupRelease,verifySetupUpload} from './verify-setup-release.mjs';
import {manifest, releaseSeries} from '../tooling/setup.mjs';
import {verifyRegistry} from './verify-registry.mjs';
import repositories from '../harness/repositories.json' with {type:'json'};

const desktop = fileURLToPath(new URL('..',import.meta.url));
const root = path.dirname(desktop);
const {values} = parseArgs({options:{assets:{type:'string'},'private-collaborators':{type:'boolean',default:false},'reviewed-pr':{type:'string'}}});
if (!values.assets) throw Error('Usage: node scripts/publish-local.mjs --assets <complete asset directory> (--reviewed-pr <private PR number> | --private-collaborators)');
const exec = (command,args) => execFileSync(command,args,{cwd:root,encoding:'utf8',maxBuffer:8*1024*1024}).trim();
const pkg = JSON.parse(fs.readFileSync(path.join(desktop,'package.json')));
const tag = 'v'+pkg.version;
const prerelease = pkg.version.includes('-');
const privateCollaborators = values['private-collaborators'];
const privateRepo = process.env.CHIPGO_PRIVATE_REPOSITORY || repositories.privateDevelopment;
if (!/^[\w.-]+\/[\w.-]+$/.test(privateRepo || '') || privateRepo.toLowerCase() === repositories.publicRelease.toLowerCase())
  throw Error('Set CHIPGO_PRIVATE_REPOSITORY to the reviewed private repository');
const repo = privateCollaborators ? privateRepo : repositories.publicRelease;
function requireRepositoryVisibility() {
  const visibility = JSON.parse(exec('gh',['repo','view',repo,'--json','visibility'])).visibility;
  if (visibility !== (privateCollaborators ? 'PRIVATE' : 'PUBLIC')) throw Error('Release target has unexpected visibility');
}
if (!privateCollaborators && prerelease) throw Error('Publish preview builds to the private development repository');
if (!privateCollaborators && !/^[1-9]\d*$/.test(values['reviewed-pr'] || '')) {
  throw Error('A public release requires --reviewed-pr with the approved private pull request number');
}
if (exec('git',['status','--porcelain'])) throw Error('Commit the complete release source before publishing');
if (exec('git',['status','--porcelain','--untracked-files=normal'])) throw Error('Release requires a clean checkout');
checkReleaseDocuments(root,pkg.version,privateCollaborators ? 'private' : 'public');
const sourceCommit = exec('git',['rev-parse','HEAD']);
const sourceTree = checkedTree(root,sourceCommit);
if (sourceCommit !== exec('git',['rev-parse',`${tag}^{commit}`])) throw Error('Version tag must point to the current source commit');
if (!privateCollaborators) {
  const visibility = JSON.parse(exec('gh',['repo','view',privateRepo,'--json','visibility'])).visibility;
  if (visibility !== 'PRIVATE') throw Error('Review source repository must be private');
  const review = JSON.parse(exec('gh',['pr','view',values['reviewed-pr'],'--repo',privateRepo,
    '--json','state,reviewDecision,mergeCommit']));
  const mergeCommit = review.mergeCommit?.oid;
  if (review.state !== 'MERGED' || review.reviewDecision !== 'APPROVED' || !/^[a-f0-9]{40}$/.test(mergeCommit || '')) {
    throw Error('The private pull request must be approved and merged');
  }
  const reviewedTree = exec('gh',['api',`repos/${privateRepo}/git/commits/${mergeCommit}`,'--jq','.tree.sha']);
  if (reviewedTree !== sourceTree) {
    throw Error('The public source snapshot differs from the approved private tree');
  }
}
requireRepositoryVisibility();
const remote = exec('git',['ls-remote',`https://github.com/${repo}.git`,`refs/tags/${tag}`,`refs/tags/${tag}^{}`]);
if (!remote.split('\n').some(line => line.split(/\s+/)[0] === exec('git',['rev-parse','HEAD']))) throw Error('Push the matching version tag before publishing');
const directory = path.resolve(values.assets);
const schemaVersion = releaseSeries.schemaVersion;
const rows = await verifySetupRelease(directory,{version:pkg.version,sourceCommit,schemaVersion,
  publicKey:manifest.readStableSetupPublicKey(),installerPublicKey:integrity.installerPublicKey(pkg.version,releaseSeries.channel),privateCollaborators});
const appRows = installerUploads(rows,pkg.version,schemaVersion);
await verifyRegistry(directory);
let release;
try { release = JSON.parse(exec('gh',['release','view',tag,'--repo',repo,'--json','isDraft,assets'])); }
catch (error) { if (!/release not found|404/i.test(String(error.stderr))) throw error; }
if (release && !release.isDraft) throw Error('Refusing to overwrite an already-published release');
const notes = path.join(desktop,'.runtime',`local-release-notes-${pkg.version}.md`);
fs.mkdirSync(path.dirname(notes),{recursive:true});
const releaseHeading = `## ChipGO ${tag}`;
const localizedNotes = ['zh', 'en'].map(locale => {
  const releaseNotes = fs.readFileSync(path.join(root, 'docs', locale, 'RELEASE_NOTES.md'), 'utf8').trim();
  const [heading, ...lines] = releaseNotes.split(/\r?\n/);
  const content = lines.join('\n').trim();
  if (heading !== releaseHeading || !content) {
    throw Error(`Release notes in docs/${locale} must begin with the current version`);
  }
  const validationFile = `VALIDATION-${pkg.version}.md`;
  return content.replaceAll(`](${validationFile}#`,
    `](https://github.com/${repo}/blob/${tag}/docs/${locale}/${validationFile}#`);
});
let body = [releaseHeading, ...localizedNotes].join('\n\n');
const receipt = fs.readFileSync(path.join(directory,INTEGRITY));
if (!privateCollaborators) {
  const compact = Buffer.from(JSON.stringify(JSON.parse(receipt))).toString('base64url');
  body += '\n\n[Installation guide / 安装指南](https://github.com/'+repo+'/blob/main/docs/en/RELEASING.md?chipgo-receipt='+compact+'#verify-downloads)';
}
body += '\n\n<!-- chipgo-release-schema:'+schemaVersion+' -->\n<!-- chipgo-integrity:'+receipt.toString('base64')+' -->\n';
fs.writeFileSync(notes,body);
const title = `ChipGO ${tag}`;
const visibility = prerelease ? ['--prerelease','--latest=false'] : [];
if (!release) exec('gh',['release','create',tag,'--repo',repo,'--verify-tag','--draft','--title',title,'--notes-file',notes,...visibility]);
else exec('gh',['release','edit',tag,'--repo',repo,'--title',title,'--notes-file',notes,...visibility]);
const pending = appRows.filter(row => !release?.assets.some(asset =>
  asset.name === row.name && asset.state === 'uploaded' && asset.size === row.size && asset.digest === row.digest));
if (pending.length) {
  console.log(`Uploading ${pending.length} locally verified files to draft ${tag}`);
  exec('gh',['release','upload',tag,'--repo',repo,'--clobber',...pending.map(row=>path.join(directory,row.name))]);
}
const uploaded = JSON.parse(exec('gh',['release','view',tag,'--repo',repo,'--json','assets']));
verifySetupUpload(appRows,uploaded.assets);
requireRepositoryVisibility();
exec('gh',['release','edit',tag,'--repo',repo,'--draft=false',...(prerelease ? visibility : ['--latest'])]);
const final = JSON.parse(exec('gh',['release','view',tag,'--repo',repo,'--json','url,isDraft,isPrerelease,assets']));
if (final.isDraft || final.isPrerelease !== prerelease) throw Error('Published release status does not match the source version');
console.log(JSON.stringify({url:final.url,files:final.assets.length,published:true}));

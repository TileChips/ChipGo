// Read-only setup baseline. Requires the selected Docker engine to be running.
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {fileURLToPath} from 'node:url';
import {runtimeManifest,resolveImage} from '../desktop/src/setup/eda-image.cjs';

const run = promisify(execFile);
const cli = process.env.CHIPGO_DOCKER_CLI || 'docker';
const sourceWorkspace = fileURLToPath(new URL('../',import.meta.url));
const manifest = runtimeManifest({sourceWorkspace});
const {id,platform} = await resolveImage(args => run(cli,args,{timeout:10000}),manifest);
const durations = [];
for (let i = 0; i < 9; ++i) {
  const start = performance.now();
  const {stdout} = await run(cli, ['image','inspect','--format','{{.Id}} {{.Os}}/{{.Architecture}}',id],{timeout:10000});
  durations.push(performance.now()-start);
  if (stdout.trim() !== id+' '+platform) throw Error('Image mismatch');
}
console.log(JSON.stringify({id,platform,inspectMedianMs:durations.sort((a,b)=>a-b)[4]}));

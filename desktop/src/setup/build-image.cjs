'use strict';

const {execFile} = require('node:child_process');
const {promises: fs} = require('node:fs');
const {tmpdir} = require('node:os');
const path = require('node:path');
const {digest} = require('../../../engine/runner/image-identity.cjs');

// Both the developer CLI and Desktop send only the pinned Dockerfile on stdin.
// An empty context prevents a project, credentials or profiles entering the build.
async function buildImage(recipe, {cli, env, platform, noCache = false, verbose = false, onProgress}) {
  if (platform !== 'linux/amd64') throw Error('The pinned ORFS base requires linux/amd64');
  const dir = await fs.mkdtemp(path.join(tmpdir(),'chipgo-build-'));
  try {
    const file = path.join(dir,'image');
    const args = ['build', ...(onProgress ? ['--progress=plain'] : []), ...(noCache ? ['--pull','--no-cache'] : []),
      '--platform',platform,'--tag','chipgo/chipgo-toolchain:local','--iidfile',file,'-'];
    await new Promise((resolve,reject) => {
      const child = execFile(cli,args,{env,windowsHide:true,timeout:3600000,maxBuffer:32*1024*1024},
        (err,stdout,stderr) => err ? reject(Error('Docker build failed: ' + (stderr || err.message).slice(-900))) : resolve());
      if (onProgress) {
        const lines = require('node:readline').createInterface({input:child.stderr});
        lines.on('line', line => {
          const step = line.match(/^#\d+ \[(?:\S+ )?(\d+)\/(\d+)\]/);
          if (step) onProgress({stage:'image-build',step:Number(step[1]),steps:Number(step[2])});
        });
      }
      if (verbose) child.stderr.pipe(process.stderr,{end:false});
      child.stdin.on('error',reject);
      child.stdin.end(recipe);
    });
    const id = (await fs.readFile(file,'utf8')).trim();
    if (!digest.test(id)) throw Error('Invalid local Docker build result');
    return id;
  } finally {
    await fs.rm(dir,{recursive:true,force:true});
  }
}

module.exports = {buildImage};

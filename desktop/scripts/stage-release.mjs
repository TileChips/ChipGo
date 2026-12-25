import fs from 'node:fs';
import path from 'node:path';
import {createHash} from 'node:crypto';
const pkg=JSON.parse(fs.readFileSync('package.json'));
const source=pkg.build.directories.output;
const dest='.runtime/release-assets';
fs.mkdirSync(dest,{recursive:true});
const suffix=process.platform==='darwin'?'macOS-'+process.arch:'windows-'+process.arch;
const files=fs.readdirSync(source).filter(name=>name.startsWith(`ChipGO-${pkg.version}`) && /\.(exe|dmg|zip)$/.test(name));
if(files.length!==(process.platform==='darwin'?2:1))throw Error('Incomplete platform packages');
const hashes=[];
for(const name of files){
  const file=path.join(source,name);
  const hash=createHash('sha256');
  for await(const chunk of fs.createReadStream(file))hash.update(chunk);
  hashes.push(`${hash.digest('hex')}  ${name}`);
  fs.copyFileSync(file,path.join(dest,name));
}
fs.writeFileSync(path.join(dest,`SHA256SUMS-${suffix}.txt`),hashes.join('\n')+'\n');
console.log(`Staged ${suffix}: ${files.join(', ')}`);

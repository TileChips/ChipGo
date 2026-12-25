// Run with the signed application's bundled Node runtime.
const path = require('node:path');
const os = require('node:os');
const {execFileSync} = require('node:child_process');
const resources=path.resolve(__dirname,'..');
const shell=path.join(resources,'app.asar.unpacked','dsh-shell');
const {macDataRoot,readPointer}=require(path.join(shell,'data-dir.cjs'));
const {setupDocker}=require(path.join(shell,'setup/docker-runtime.cjs'));

async function install() {
  if(process.platform!=='darwin' || process.arch!=='arm64' || process.getuid()===0)
    throw Error('Run as the desktop user on an Apple Silicon Mac.');
  const version=execFileSync('/usr/libexec/PlistBuddy',['-c','Print :CFBundleShortVersionString',
    path.join(resources,'../Info.plist')],{encoding:'utf8'}).trim();
  const base=macDataRoot(path.join(os.homedir(),'Library/Application Support'));
  const userData=process.argv[2] || process.env.EDA_STUDIO_TEST_DATA || readPointer(base) || base;
  if (!path.isAbsolute(userData)) throw Error('The desktop data directory must be absolute.');
  const {stages}=require(path.join(shell,'startup-stages.cjs'));
  await setupDocker({resources,userData,version,onStage:stage=>console.log(stages[stage].text)});
}
install().catch(error=>{console.error(error.message);process.exitCode=1;});

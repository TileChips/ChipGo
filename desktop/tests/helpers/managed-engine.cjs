const fs = require('node:fs');
const path = require('node:path');
const {engineIdentity,stageEngine,prepareEngineWorkspace,runtimeDirectory} = require('../../src/setup/managed-runtime.cjs');
const {version} = require('../../../engine/runner/engine-version.json');
const files = require('../../../engine/runner/engine-inventory.json');

function probe(id) {
  return {runtime:{id,platform:'linux/amd64',python:'python3'},report:{passed:true,image_id:id,
    versions:{klayout:'KLayout 0.30.12'},simulators:{iverilog:'13.0',verilator:'5.040'}}};
}
function install(resources,userData) {
  const engine={version,...engineIdentity(path.join(resources,'eda-engine'))};
  fs.mkdirSync(path.join(resources,'eda-setup'),{recursive:true});
  fs.writeFileSync(path.join(resources,'eda-setup','engine-release.json'),JSON.stringify(engine));
  stageEngine(resources,userData,engine);
  return {workspace:prepareEngineWorkspace(userData,engine),engine};
}
function archive(resources,userData,version) {
  const root=runtimeDirectory(userData,version);
  const workspace=path.join(root,'engine');
  fs.cpSync(path.join(resources,'eda-engine'),workspace,{recursive:true});
  fs.mkdirSync(path.join(workspace,'desktop/eda/.runtime'),{recursive:true});
  fs.writeFileSync(path.join(root,'ready.json'),JSON.stringify({version,platform:process.platform,arch:process.arch,
    files,identity:engineIdentity(workspace)}));
  return fs.realpathSync(workspace);
}
module.exports={probe,install,archive};

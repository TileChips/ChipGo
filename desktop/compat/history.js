const {EDA_RUNTIME_RELATIVE} = require('../../engine/runner/runtime-paths.cjs');
const fs=require('node:fs'),path=require('node:path');
function purgeHistory(store,userData,workspace){
  const base=path.resolve(userData),runs=path.resolve(workspace,`${EDA_RUNTIME_RELATIVE}/runs`);
  const targets=[path.resolve(store.root,'sessions'),path.join(base,'harness-home','sessions')];
  const ids=[...new Set(store.data.sessions.flatMap(s=>s.runIds||[]))];
  for(const id of ids){if(!/^[a-zA-Z0-9_-]+$/.test(id))throw Error('Invalid historical run tag');for(const name of ['desktop-chat.json','harness-trajectory.jsonl','llm'])targets.push(path.join(runs,id,name));}
  for(const target of targets){if(!target.startsWith(base+path.sep)&&!target.startsWith(runs+path.sep))throw Error('Cleanup path outside the records directory');for(let p=target;p!==base&&p!==runs;p=path.dirname(p)){if(p===path.dirname(p))throw Error('Invalid cleanup path');if(fs.existsSync(p)&&fs.lstatSync(p).isSymbolicLink())throw Error('Stopped because the records path contains a symlink');}}
  // Persist suppression first, so interruption cannot resurrect deleted imports.
  store.data.historyPurgedAt=new Date().toISOString();store.save();
  for(const target of targets)fs.rmSync(target,{recursive:true,force:true});
  const count=store.data.sessions.length;store.data.sessions=[];store.save();return {count};
}
module.exports={purgeHistory};

const busyStates=new Set(['starting','running','waiting-user','pausing','paused','cancelling']);
function liveWorker(status,now=Date.now()/1000){return busyStates.has(status?.state)&&Number.isFinite(status.heartbeat)&&status.heartbeat>now-90&&status.heartbeat<now+10;}
function resolveRuntime(saved={},owned=null,workers=[]){
 const live=workers.filter(w=>liveWorker(w.status));
 if(owned&&!owned.turn.done)return {...saved,state:owned.stopping?'cancelling':owned.turn.question?.state==='pending'?'waiting-user':'running',busy:true,canStop:true,owner:'harness',runIds:live.map(w=>w.id)};
 if(live.length)return {...saved,state:live.some(w=>w.cancelling||w.status.state==='cancelling')?'cancelling':'running',busy:true,canStop:true,owner:'eda-worker',runIds:live.map(w=>w.id),activity:'Model turn finished with EDA tools still running'};
 if(busyStates.has(saved.state))return {...saved,state:'interrupted',interrupted:true,error:'The turn ended or was interrupted. Run status was reconciled and records were retained. You can continue the conversation.',busy:false,canStop:false,owner:null,runIds:[]};
 return {...saved,state:saved.state||'idle',busy:false,canStop:false,owner:null,runIds:[]};
}
module.exports={liveWorker,resolveRuntime};

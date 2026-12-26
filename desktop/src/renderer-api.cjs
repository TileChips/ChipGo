const {randomUUID}=require('node:crypto');
const {sshLayoutTimeoutMs}=require('../../plugins/dsh/agent/src/desktop-contract.cjs');

// An authenticated desktop job can ask the live client to use its owned services.
// No eval, selectors from callers, synthetic events, or arbitrary IPC channels.
function createRendererApi({ipcMain,getWindow,assertSender}) {
  const pending=new Map();
  ipcMain.on('chipgo:presentation-result',(event,message)=>{
    try {assertSender(event);} catch {return;}
    const request=pending.get(message?.id);
    if(!request || request.sender!==event.sender) return;
    clearTimeout(request.timer);pending.delete(message.id);
    if(message.ok===true)request.resolve({ok:true,value:message.value});
    else request.reject(Object.assign(Error(String(message?.error?.message || 'Presentation request failed')),{code:message?.error?.code || 'PRESENTATION_ERROR'}));
  });
  return async (method,args={})=>{
    const window=getWindow();
    if(!window || window.isDestroyed())throw Object.assign(Error('No application window is available; launch without --api-only'),{code:'WINDOW_UNAVAILABLE'});
    const id=randomUUID();
    const layoutJob=method==='workbench-action' &&
      (['layout-open','layout-focus','issue-locate','layout-load-checkpoint'].includes(args.action) ||
       (args.action==='layout-window' && args.windowAction==='open'));
    const timeout=layoutJob ? sshLayoutTimeoutMs+60000 : 60000;
    return new Promise((resolve,reject)=>{
      const timer=setTimeout(()=>{pending.delete(id);reject(Object.assign(Error(`Client presentation request timed out: ${method}`),{code:'CLIENT_TIMEOUT'}));},timeout);
      pending.set(id,{resolve,reject,timer,sender:window.webContents});
      window.webContents.send('chipgo:presentation-command',{id,method,args});
    });
  };
}
module.exports={createRendererApi};

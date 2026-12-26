import {toolEnvironment, withController} from '../dsh-shell/environment-command.cjs';
import {spawn} from 'node:child_process';

export function runVerifierCommand(command, options = {}) {
  if (options.signal?.aborted) return Promise.reject(Error('ABORTED'));
  return withController(command, plan => executeVerifier(plan, options));
}

function executeVerifier(command, {signal, timeoutMs = 24 * 3600 * 1000, onCancel}) {
  return new Promise((resolve, reject) => {
    if(signal?.aborted){reject(Error('ABORTED'));return;}
    const child=spawn(command.executable,command.args,{env:toolEnvironment(),windowsHide:true,stdio:['ignore','pipe','pipe'],detached:process.platform!=='win32'});
    let stdout='',stderr='',done=false,termination=null,forceTimer=null,finalTimer=null;
    const finish=(error,result)=>{if(done)return;done=true;clearTimeout(timer);clearTimeout(forceTimer);clearTimeout(finalTimer);signal?.removeEventListener('abort',abort);error?reject(error):resolve(result);};
    const kill=()=>{
      if(!child.pid)return;
      if(process.platform==='win32')spawn('taskkill.exe',['/PID',String(child.pid),'/T','/F'],{env:toolEnvironment(),windowsHide:true,stdio:'ignore'}).on('error',()=>child.kill());
      else {try{process.kill(-child.pid,'SIGKILL');}catch{}}
    };
    const stop=reason=>{
      if(done||termination)return;termination=Error(reason);
      try{onCancel?.();}catch{}
      if(!onCancel)kill();
      forceTimer=setTimeout(kill,onCancel?10000:0);
      finalTimer=setTimeout(()=>finish(termination),12000);
    };
    const abort=()=>stop('ABORTED: verifier cancellation requested');
    const timer=setTimeout(()=>stop('Verifier timed out'),timeoutMs);
    signal?.addEventListener('abort',abort,{once:true});
    child.stdout.on('data',chunk=>{stdout=(stdout+String(chunk)).slice(-8000);});
    child.stderr.on('data',chunk=>{stderr=(stderr+String(chunk)).slice(-8000);});
    child.once('error',error=>finish(error));
    child.once('close',code=>finish(termination,{returncode:code,stdout,stderr}));
    if(signal?.aborted)abort();
  });
}

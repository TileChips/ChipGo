const fs=require('node:fs'),path=require('node:path'),crypto=require('node:crypto');
const http=require('node:http');
const {readConnection,localApiUrl}=require('../../dsh-shell/api-connection.cjs');
module.exports=async function connect(profile){
  const file=path.join(profile,'dsh-home/eda-agent-api/connection.json');
  // UI polling shares one keep-alive socket instead of creating parallel
  // connections while other local EDA tests are also using the Host API.
  const agent=new http.Agent({keepAlive:true,maxSockets:1,maxFreeSockets:1});
  const request=async(route,body)=>{
    const payload=body?JSON.stringify(body):undefined;
    const key=crypto.randomUUID();
    const send=()=>{
      const selected=readConnection(file);
      return new Promise((resolve,reject)=>{
        const req=http.request(localApiUrl(selected,route),{agent,method:body?'POST':'GET',headers:{...selected.headers,'X-EDA-Operator-Token':fs.readFileSync(path.join(path.dirname(file),'operator-token'),'utf8').trim(),'Content-Type':'application/json','Idempotency-Key':key,...(payload?{'Content-Length':Buffer.byteLength(payload)}:{})}},response=>{
          let data='';response.setEncoding('utf8');response.on('data',chunk=>data+=chunk);response.on('error',reject);
          response.on('end',()=>{try{const result=JSON.parse(data);if(response.statusCode<200||response.statusCode>=300)throw Error(JSON.stringify(result));resolve(result);}catch(error){reject(error);}});
        });
        req.on('error',reject);req.setTimeout(45000,()=>req.destroy(new Error('Native API request timeout')));req.end(payload);
      });
    };
    try {
      return await send();
    } catch (error) {
      if (error.code!=='ECONNRESET') throw error;
      // Reload can close a pooled socket between requests. Keep the same
      // idempotency key in case the Host accepted the first POST.
      agent.destroy();
      return await send();
    }
  };
  const native=async(method,args={})=>{
    const started=await request('/v1/ui/desktop',{method,arguments:args});
    const deadline=Date.now()+45000;
    while(Date.now()<deadline){const job=await request(started.poll);if(['failed','interrupted'].includes(job.status))throw Error(job.error?.message||job.result?.error||'Native job failed');if(job.status==='succeeded')return job.result;await new Promise(resolve=>setTimeout(resolve,100));}
    throw Error('Native job timeout: '+started.jobId);
  };
  return {request,native,close:()=>agent.destroy()};
};

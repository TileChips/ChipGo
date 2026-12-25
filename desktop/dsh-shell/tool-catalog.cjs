const fs=require('node:fs');
const path=require('node:path');
const {readConnection,fetchLocalApi}=require('./api-connection.cjs');

async function readToolCatalog(discovery,sessionId) {
  const connection=readConnection(discovery);
  const options={signal:AbortSignal.timeout(10000),headers:{
    'X-EDA-Operator-Token':fs.readFileSync(path.join(path.dirname(discovery),'operator-token'),'utf8').trim(),
  }};
  let response=await fetchLocalApi(connection,'/v1/ui/tool-catalog?'+new URLSearchParams({sessionId}),options);
  let body=await response.json();
  const legacy=response.status===404 && body.error?.code==='NOT_FOUND';
  if(legacy){
    response=await fetchLocalApi(connection,'/v1/tools',{signal:options.signal});
    body=await response.json();
  }
  if(!response.ok || !Array.isArray(body.tools))throw Error('Tool registry unavailable');
  // Current desktop clients also accept the original array reply.
  return legacy?{scope:'eda',tools:body.tools}:body.tools;
}

module.exports={readToolCatalog};

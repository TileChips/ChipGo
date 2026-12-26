const path=require('node:path');
const {Worker}=require('node:worker_threads');

function extractPdf(encoded, workerFile=path.join(__dirname,'manual-pdf-worker.mjs')) {
  if(typeof encoded!=='string'||encoded.length>16*1024*1024)throw Error('PDF 超过 12 MiB / PDF exceeds 12 MiB');
  const bytes=Buffer.from(encoded,'base64');
  if(!bytes.subarray(0,1024).includes(Buffer.from('%PDF-')))throw Error('无效的 PDF / Invalid PDF');
  return new Promise((resolve,reject)=>{
    const worker=new Worker(workerFile,{workerData:new Uint8Array(bytes),resourceLimits:{maxOldGenerationSizeMb:256}});
    const timer=setTimeout(()=>{reject(Error('PDF 读取超时 / PDF extraction timed out'));void worker.terminate();},60000);
    worker.once('message',result=>result.error?reject(Error(result.error)):resolve(result.pages));
    worker.once('error',reject);
    worker.once('exit',()=>{clearTimeout(timer);reject(Error('PDF reader stopped'));});
  });
}
module.exports={extractPdf};

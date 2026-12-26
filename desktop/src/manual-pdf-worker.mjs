import {parentPort,workerData} from 'node:worker_threads';
import {getDocumentProxy} from 'unpdf';

// Only the text layer is needed for offline reading and searching.
try {
  const pdf=await getDocumentProxy(workerData,{isEvalSupported:false,useSystemFonts:false,useWasm:false,
    disableFontFace:true,useWorkerFetch:false,verbosity:0});
  try {
    if(pdf.numPages>1500)throw Error('PDF 超过 1500 页 / PDF exceeds 1500 pages');
    const pages=[];
    let bytes=0;
    for(let number=1;number<=pdf.numPages;number++){
      const page=await pdf.getPage(number);
      const {items}=await page.getTextContent();
      const text=items.map(item=>item.str===undefined?'':item.str+(item.hasEOL?'\n':' ')).join('').trim();
      page.cleanup();
      bytes+=Buffer.byteLength(text)+2;
      if(bytes>2097152)throw Error('提取的文本超过 2 MiB / Extracted text exceeds 2 MiB');
      pages.push(text);
    }
    parentPort.postMessage({pages});
  } finally {await pdf.destroy();}
} catch(error) {
  parentPort.postMessage({error:error.name==='PasswordException'?'请先解锁 PDF / Unlock the PDF first':error.message});
}

const fs = require('node:fs/promises');
const path = require('node:path');
const {createHash, randomUUID} = require('node:crypto');
const {runtimeDirectory} = require('./setup/managed-runtime.cjs');
const {readFileWithin} = require('../../engine/runner/file-bytes.cjs');

const {manualAsset:asset,legacyManualAsset,isManual} = require('./setup/toolchain-manifest.cjs');
const maxImport = 2 * 1024 * 1024;
const installedBundle = (userData, version) => path.join(runtimeDirectory(userData,version),asset);
const both = value => ({zh:value,en:value});
const local = (field,locale) => field[locale === 'en' ? 'en' : 'zh'];

// Only the verified built-in bundle is migrated. Imported documents and the
// digest-addressed download cache must retain their original bytes.
function manualCopy(text) {
  return text.replace(/\bChipMind(?: Agent)?\b/g, 'ChipGO').replaceAll('0.30.12-chipmind.1','0.30.12-chipgo.1');
}

function decodeBundle(bytes) {
  const data = JSON.parse(bytes);
  const ids = new Set();
  const pair = value => ['zh','en'].every(key => typeof value?.[key] === 'string' && value[key].trim());
  const key = value => typeof value === 'string' && /^[a-z0-9][a-z0-9-]{0,100}$/.test(value);
  if (data.schemaVersion !== 1 || !Array.isArray(data.documents) || !data.documents.length)
    throw Error('Invalid toolchain manual catalog');
  for (const doc of data.documents) {
    const sections = new Set();
    if (!key(doc.id) || doc.id.startsWith('user-') || ids.has(doc.id) || !pair(doc.title) ||
        !doc.tool || !doc.version || !/^https:\/\//.test(doc.source) || !Array.isArray(doc.sections) || !doc.sections.length)
      throw Error('Invalid toolchain manual');
    ids.add(doc.id);
    for (const lang of ['zh','en']) doc.title[lang] = manualCopy(doc.title[lang]);
    if (typeof doc.version === 'string') doc.version = manualCopy(doc.version).replace('0.30.12-chipgo.1', '0.30.12 (build 1)');
    for (const section of doc.sections) {
      if (!key(section.id) || sections.has(section.id) || !pair(section.title) || !pair(section.text)) throw Error('Invalid manual section');
      sections.add(section.id);
      for (const lang of ['zh','en']) {
        section.title[lang] = manualCopy(section.title[lang]);
        section.text[lang] = manualCopy(section.text[lang]);
      }
    }
  }
  return data.documents;
}

async function installBundle(file,userData,version) {
  const bytes = manualCopy(await fs.readFile(file,'utf8'));
  decodeBundle(bytes);
  const dest = installedBundle(userData,version);
  await fs.mkdir(path.dirname(dest),{recursive:true});
  const tmp = dest+'.'+randomUUID()+'.tmp';
  try {
    await fs.writeFile(tmp,bytes,{flag:'wx',mode:0o600});
    await fs.rename(tmp,dest);
    // Only retire a previous built-in file if it matches the installed catalog.
    const previous = path.join(path.dirname(dest),legacyManualAsset);
    const old = await fs.readFile(previous,'utf8').catch(error=>{
      if (error.code !== 'ENOENT') throw error;
    });
    if (old && manualCopy(old) === bytes) await fs.unlink(previous).catch(error=>{
      if (error.code !== 'ENOENT') throw error;
    });
  } finally { await fs.rm(tmp,{force:true}); }
}

function importedDocument(id, name, text) {
  const chunks = [];
  let current;
  let fence = '';
  for (const line of text.replace(/\r\n?/g,'\n').split('\n')) {
    const heading = !fence && chunks.length < 100 && /^#{1,6}\s+(.{1,160})\s*$/.exec(line);
    if (heading || !current) {
      current = {heading:heading?.[1].trim() || name, lines:[]};
      chunks.push(current);
    }
    if (!heading) current.lines.push(line);
    const marker = /^\s{0,3}(`{3,}|~{3,})/.exec(line)?.[1];
    if (marker && (!fence || marker.startsWith(fence))) fence = fence ? '' : marker;
  }
  return {id,title:both(name),tool:'',version:'',source:name,sections:chunks.map(({heading,lines},i) =>
    ({id:'s'+(i+1),title:both(heading),text:both(lines.join('\n').trim() || heading)}))};
}

function createLibrary({bundle,userDir}) {
  let builtin;
  const users = new Map();
  async function catalog() {
    let available = true;
    try {
      const stat = await fs.stat(bundle);
      if (!builtin || builtin.mtime !== stat.mtimeMs)
        builtin = {mtime:stat.mtimeMs,docs:decodeBundle(await fs.readFile(bundle,'utf8'))};
    } catch(error) {
      if (error.code !== 'ENOENT') throw error;
      builtin = undefined;
      available = false;
    }
    const docs = [...(builtin?.docs || [])];
    const entries = await fs.readdir(userDir,{withFileTypes:true}).catch(error=>{
      if (error.code === 'ENOENT') return [];
      throw error;
    });
    const live = new Set();
    for (const entry of entries.sort((a,b)=>a.name.localeCompare(b.name))) {
      if (!entry.isFile() || !/^user-[a-f0-9]{64}\.json$/.test(entry.name)) continue;
      const id = entry.name.slice(0,-5);
      live.add(id);
      if (!users.has(id)) {
        const {name,text,pages,originalPdf} = JSON.parse(await fs.readFile(path.join(userDir,entry.name),'utf8'));
        const doc=Array.isArray(pages)?{id,title:both(name),tool:'',version:'',source:name,
          sections:pages.map((body,i)=>({id:'s'+(i+1),title:{zh:'第 '+(i+1)+' 页',en:'Page '+(i+1)},page:i+1,
            text:body?both(body):{zh:'此页无文本层',en:'No text layer on this page'}}))}:importedDocument(id,name,text);
        users.set(id,{...doc,originalPdf:originalPdf===true});
      }
      docs.push(users.get(id));
    }
    for (const id of users.keys()) if (!live.has(id)) users.delete(id);
    return {docs,available};
  }
  const metadata = (doc,locale) => ({id:doc.id,title:local(doc.title,locale),titles:doc.title,tool:doc.tool,version:doc.version,
    source:doc.source,origin:doc.id.startsWith('user-')?'user':'toolchain',
    format:doc.originalPdf?'pdf':doc.id.startsWith('user-')?(/\.md$/i.test(doc.source)?'markdown':'text'):'manual'});
  async function search({query='',tool='',locale='zh',offset=0,limit=12}={}) {
    if (typeof query!=='string' || query.length>256 || typeof tool!=='string' || !Number.isSafeInteger(offset) || offset<0 ||
        !Number.isInteger(limit) || limit<1 || limit>100) throw Error('Invalid manual search');
    const {docs,available} = await catalog();
    const words = query.trim().toLowerCase().split(/\s+/).filter(Boolean);
    const results = [];
    for (const doc of docs) {
      if (tool && tool.toLowerCase()!==doc.tool.toLowerCase() && tool.toLowerCase()!==doc.id) continue;
      const meta = metadata(doc,locale);
      if (!words.length) { results.push(meta); continue; }
      for (const section of doc.sections) {
        const title = [doc.tool,doc.id,...Object.values(doc.title),...Object.values(section.title)].join(' ').toLowerCase();
        const body = Object.values(section.text).join(' ').toLowerCase();
        if (!words.every(word=>title.includes(word)||body.includes(word))) continue;
        const paragraph = local(section.text,locale);
        const at = Math.max(0,paragraph.toLowerCase().indexOf(words[0])-35);
        results.push({...meta,section:section.id,heading:local(section.title,locale),offset:at,excerpt:paragraph.slice(at,at+220),
          score:words.reduce((n,word)=>n+Number(title.includes(word)),0)});
      }
    }
    if(words.length) results.sort((a,b)=>b.score-a.score);
    return {available,total:results.length,results:results.slice(offset,offset+limit),next:offset+limit<results.length?offset+limit:null};
  }
  async function read({id,section,locale='zh',offset=0,limit=12000,contentsOffset=0}) {
    if (!Number.isSafeInteger(offset)||offset<0||!Number.isInteger(limit)||limit<1||limit>16000) throw Error('Invalid manual page');
    const doc=(await catalog()).docs.find(item=>item.id===id);
    if (!doc) throw Error('Unknown manual ID');
    const part=section===undefined?doc.sections[0]:doc.sections.find(s=>s.id===section);
    if (!part) throw Error('Unknown manual section');
    if(!Number.isSafeInteger(contentsOffset)||contentsOffset<0)throw Error('Invalid contents offset');
    const text=local(part.text,locale);
    return {...metadata(doc,locale),section:part.id,heading:local(part.title,locale),...(part.page?{page:part.page}:{}),offset,text:text.slice(offset,offset+limit),
      next:offset+limit<text.length?offset+limit:null,contentsNext:contentsOffset+100<doc.sections.length?contentsOffset+100:null,
      contents:doc.sections.slice(contentsOffset,contentsOffset+100).map(s=>({id:s.id,title:local(s.title,locale)}))};
  }
  async function original({id}) {
    if (typeof id!=='string'||!/^user-[a-f0-9]{64}$/.test(id)) throw Error('Unknown imported manual');
    const doc=(await catalog()).docs.find(item=>item.id===id);
    if (!doc) throw Error('Unknown imported manual');
    if(doc.originalPdf) {
      const file=path.join(userDir,id+'.pdf');
      if(!(await fs.lstat(file)).isFile())throw Error('Invalid PDF in the manual library');
      const bytes=readFileWithin(file,12*1024*1024);
      if(!bytes)throw Error('PDF exceeds the import limit');
      return {encoded:bytes.toString('base64')};
    }
    const {text}=JSON.parse(await fs.readFile(path.join(userDir,id+'.json'),'utf8'));
    return {text};
  }
  async function add({name,text,pages},pdf) {
    if(typeof name!=='string'|| !/^[^\\/:\x00-\x1f]{1,180}\.(md|txt|pdf)$/i.test(name) ||
       (pdf ? !Array.isArray(pages)||!pages.length : typeof text!=='string'||!text.trim()||text.includes('\0')||Buffer.byteLength(text)>maxImport))
      throw Error('需要有效的文档名和不超过 2 MiB 的正文 / Provide a valid document name and up to 2 MiB of text');
    const id='user-'+createHash('sha256').update(name).update('\0').update(pdf||text).digest('hex');
    await fs.mkdir(userDir,{recursive:true,mode:0o700});
    const temp=path.join(userDir,randomUUID()+'.tmp');
    async function publish(target, data) {
      await fs.writeFile(temp,data,{flag:'wx',mode:0o600});
      try {
        await fs.link(temp,target);
      } catch(error) {
        if (error.code !== 'EEXIST' || !(await fs.lstat(target)).isFile() ||
            !(await fs.readFile(target)).equals(Buffer.from(data))) throw error;
      } finally {
        await fs.rm(temp,{force:true});
      }
    }
    try {
      if(pdf) await publish(path.join(userDir,id+'.pdf'),pdf);
      await publish(path.join(userDir,id+'.json'),JSON.stringify({name,...(pdf?{pages,originalPdf:true}:{text})}));
    } finally {await fs.rm(temp,{force:true});}
    return {id};
  }
  return {search,read,add,original};
}
module.exports={asset,isManual,installedBundle,installBundle,decodeBundle,createLibrary,maxImport};

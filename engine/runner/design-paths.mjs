import fs from 'node:fs';
import path from 'node:path';
import {confined, blocked} from './project.mjs';
import {validateTcl} from './tcl-preflight.mjs';

const generatedInputs = new Set([
  'config.json','task-requirements.json','benchmark-spec.json','input-paths.json',
  'implementation-intent.json','implementation-policy.json','power-policy.json',
  'sdc-compatibility.json','verification-contract.json',
]);
export const isGeneratedInput = name => generatedInputs.has(name.toLowerCase());

const localFields = /^config\.(?:(?:VERILOG_FILES|VERILOG_INCLUDE_DIRS|ADDITIONAL_LEFS|ADDITIONAL_LIBS|ADDITIONAL_GDS|ADDITIONAL_CDL)\[\d+\]|(?:PNR|SIGNOFF)_SDC_FILE)$/;

// Normalize config-local references into project-relative snapshot paths.
// The fallback is only for old configs whose dir:: paths were project-relative.
export function resolveDesignPaths(root, configFile, config, {registered=false}={}) {
  const contract = registered ? null :
    JSON.parse(fs.readFileSync(new URL('../chipgo_engine/implementation-parameters.json',import.meta.url),'utf8'));
  const tclFields = new Set(contract?.orfsTcl.map(field=>'config.'+field));
  const base=path.dirname(configFile), records=[], files=new Map();
  const relative=p=>path.relative(root,p).replaceAll('\\','/');
  const collect=p=>{
    p=confined(root,relative(p));
    const stat=fs.statSync(p);
    if(stat.isDirectory())for(const e of fs.readdirSync(p,{withFileTypes:true})){
      if(blocked(e.name))continue;
      collect(path.join(p,e.name));
    }else if(stat.isFile())files.set(relative(p),p);
  };
  const expand=absolute=>{
    const rel=relative(absolute);
    if(rel==='..'||rel.startsWith('../')||path.isAbsolute(rel))throw Error('DESIGN_PATH_OUTSIDE_PROJECT: '+rel);
    if(!/[?*\[{}]/.test(rel))return fs.existsSync(absolute)?[confined(root,rel)]:[];
    const matches=[];
    const walk=dir=>{for(const e of fs.readdirSync(dir,{withFileTypes:true})){
      if(blocked(e.name)||['runs','build','dist'].includes(e.name))continue;
      const p=path.join(dir,e.name);
      if(e.isSymbolicLink())continue;
      if(path.matchesGlob(relative(p),rel))matches.push(confined(root,relative(p)));
      if(e.isDirectory())walk(p);
    }};walk(root);return matches;
  };
  const visit=(value,key)=>{
    if(tclFields.has(key) && (typeof value !== 'string' || !/^(?:dir::)?[a-zA-Z0-9_./-]+\.tcl$/.test(value.replaceAll('\\','/'))))
      throw Error('Expected one project-relative .tcl file for '+key);
    if(Array.isArray(value))return value.map((v,i)=>visit(v,key+'['+i+']'));
    if(value&&typeof value==='object')return Object.fromEntries(Object.entries(value).map(([k,v])=>[k,visit(v,key+'.'+k)]));
    if(typeof value!=='string'||(!value.startsWith('dir::')&&!localFields.test(key)&&!tclFields.has(key)))return value;
    const ref=(value.startsWith('dir::')?value.slice(5):value).replaceAll('\\','/');
    if(path.isAbsolute(ref)||/^[A-Za-z]:/.test(ref))
      throw Error('DESIGN_PATH_OUTSIDE_PROJECT: '+ref);
    const candidates=[path.resolve(base,ref),path.resolve(root,ref)];
    let selected=candidates[0], matches=expand(selected), fallback=false;
    if(!matches.length&&candidates[1]!==selected){selected=candidates[1];matches=expand(selected);fallback=true;}
    if(!matches.length)throw Error('DESIGN_INPUT_MISSING: '+JSON.stringify({key,reference:value,configDirectory:base,projectDirectory:root,tried:candidates})+' Check the actual files referenced by the configuration.');
    if(tclFields.has(key)){
      if(!fs.statSync(matches[0]).isFile())throw Error('Expected a Tcl file for '+key);
      validateTcl(fs.readFileSync(matches[0],'utf8'),config.PDK,key.slice('config.'.length),contract.tclPreflight);
    }
    for(const p of matches)collect(p);
    const normalized='dir::'+relative(selected);
    records.push({key,original:value,normalized,base:fallback?'project-compatibility':'config-directory',matches:matches.map(relative)});
    return normalized;
  };
  return {config:visit(config,'config'),files,records};
}

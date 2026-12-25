import fs from 'node:fs';
import path from 'node:path';
import {confined,digest} from './project.mjs';

// Explicit C++/Python contract; all evaluator inputs become immutable admission assets.
export function admitVerification(root,dest,relative){
  const filename=confined(root,relative),c=JSON.parse(fs.readFileSync(filename,'utf8'));
  const supported=new Set(['kind','cpp_sources','rtl_models','gate_models','runner','files','implementation_files','scope','timeout','pass_marker']);
  for(const key of Object.keys(c))if(!supported.has(key))throw Error('Unknown verification contract field: '+key);
  if(c.kind!=='cpp-python'||!Array.isArray(c.cpp_sources)||!c.cpp_sources.length||typeof c.runner!=='string'||typeof c.scope!=='string'||!c.scope.trim())throw Error('C++/Python verification requires cpp_sources, runner and scope');
  if(!Number.isInteger(c.timeout)||c.timeout<1||c.timeout>14400)throw Error('Verification timeout must be 1–14400 seconds');
  if(typeof c.pass_marker!=='string'||!c.pass_marker||c.pass_marker.length>200)throw Error('Provide an explicit pass marker');
  const split=Object.hasOwn(c,'implementation_files');
  const implementation=new Set([...(c.implementation_files||[]),...(c.rtl_models||[]),...(c.gate_models||[])]);
  const tests=new Set([...c.cpp_sources,c.runner,...(c.files||[])]);
  if(split&&[...implementation].some(p=>tests.has(p)))throw Error('Test and implementation assets cannot overlap');
  const assets=[...tests,...implementation];
  const hashes={},implementationHashes={};let bytes=0;
  for(const rel of new Set(assets)){
    const source=confined(root,rel);if(!fs.statSync(source).isFile())throw Error('Verification assets must be regular files: '+rel);
    if(fs.statSync(source).size>8*1024*1024||(bytes+=fs.statSync(source).size)>32*1024*1024)throw Error('Verification assets exceed the size limit');
    const target=path.resolve(dest,rel);if(!target.startsWith(path.resolve(dest)+path.sep))throw Error('Verification asset outside scope');
    fs.mkdirSync(path.dirname(target),{recursive:true});fs.copyFileSync(source,target);(split&&implementation.has(rel)?implementationHashes:hashes)[rel]=digest(source);
  }
  const contract={...c,asset_hashes:hashes,...(split?{implementation_hashes:implementationHashes}:{}),testbench:c.cpp_sources[0],top:null,simulator:'verilator',data_files:[]};
  fs.writeFileSync(path.join(dest,'verification-contract.json'),JSON.stringify(contract,null,2));return contract;
}

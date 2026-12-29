// Preview the literal OpenROAD checks repeated by the frozen-input controller.
import {PDK_PLATFORMS,platformId} from './platforms.mjs';

const script=/^\s*(?:::)?(?:proc|if|expr|foreach|for|while|catch|try|switch|eval|uplevel|namespace|time|apply|lmap|dict)\s/;

function* commands(text){
  // Keep command substitutions inside quoted strings. Braced data and
  // literal strings must not spill flags into another command.
  const stack=[];
  let command='',quoted=false,literal=0,comment=false;
  const source=text.replace(/\\\r?\n[ \t]*/g,' ')+'\n';
  for(const [token] of source.matchAll(/\\.|[^\\{};\n\[\]"#]+|./gs)){
    if(comment){
      comment=token!=='\n';
    }else if(literal){
      if(token==='{')literal++;
      if(token==='}')literal--;
      command+=token;
    }else if(token==='#'&&!command.trim()){
      comment=true;
    }else if(token==='"'){
      quoted=!quoted;
      command+=token;
    }else if(token==='['||(!quoted&&token==='{'&&script.test(command))){
      stack.push([command,quoted,token==='['?']':'}']);
      command='';
      quoted=false;
    }else if(!quoted&&(token===';'||token==='\n'||token===stack.at(-1)?.[2])){
      const words=command.trim().split(/\s+/);
      if(['log_cmd','tailcall','eval'].includes(words[0]))words.shift();
      if(words[0])yield [words[0].replace(/^::/,''),words.slice(1)];
      command='';
      if(token===stack.at(-1)?.[2]){
        [command,quoted]=stack.pop();
        command+='{}';
      }
    }else{
      if(!quoted&&token==='{')literal=1;
      command+=token;
    }
  }
}

export function validateTcl(text,platform,field,rules){
  const isolation=PDK_PLATFORMS[platformId(platform)].capabilities.antennaRepairMode==='buffer_isolation';
  const prefix='TCL_PREFLIGHT: '+field+': ';
  for(const [command,args] of commands(text)){
    if(command==='dbGet')
      throw Error(prefix+'dbGet requires Innovus. Use OpenDB via ord::get_db_block.');
    if(['puts','error','utl::info','utl::warn','utl::error'].includes(command))continue;
    if(isolation && (['repair_antennas','ANTENNA_X1'].includes(command)||args.some(word=>/\bANTENNA_X1\b/.test(word))))
      throw Error(prefix+'repair_antennas / ANTENNA_X1 cannot repair this platform. Use ANTENNA_BUFFER_PORTS, ANTENNA_BUFFER_MACRO_OUTPUTS or ANTENNA_BUFFER_MACRO_TIES.');
    const flags=new Set(args.map(word=>word.replace(/^["{}]+|["{}]+$/g,'')));
    for(const [code,choices] of Object.entries(rules.exclusive[command]??{})){
      const conflict=choices.filter(flag=>flags.has(flag));
      if(conflict.length>1)throw Error(prefix+code+' '+command+': mutually exclusive '+conflict.sort().join(', '));
    }
    if(command==='pdngen'){
      const active=[...Object.keys(rules.alone),...rules.otherFlags].filter(flag=>flags.has(flag));
      for(const [flag,code] of Object.entries(rules.alone))
        if(flags.has(flag)&&active.length>1)throw Error(prefix+code+' '+command+': '+flag+' must be the only flag');
    }
  }
}

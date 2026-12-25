export const constraintCommands = [
  'create_clock','create_generated_clock','set_input_delay','set_output_delay',
  'set_false_path','set_multicycle_path','set_clock_groups',
];

/** Inspect source text without evaluating Tcl or guessing resolved objects. */
export function lintSdc(source,{truncated=false}={}) {
  const declarations=[], issues=[];
  const clocks=new Set(), declared={};
  const stack=[];
  let line=1,start=1,quote=false,buffer='';
  function finish() {
    const text=buffer.trim();
    const command=/^\s*(\w+)\b/.exec(text)?.[1];
    buffer='';
    if(!command || !constraintCommands.includes(command))return;
    declarations.push({line:start,command,text});
    const issue=(code,level='warning')=>issues.push({code,level,line:start});
    const literal=option=>new RegExp(`(?:^|\\s)${option}\\s+(?:\\{([^}]+)\\}|"([^"]+)"|([^\\s\\[\\]{}]+))`).exec(text)?.slice(1).find(Boolean);
    if(command==='create_clock'){
      const period=literal('-period');
      if(!/(?:^|\s)-period\s+\S/.test(text))issue('clock-period','error');
      else if(period && !period.startsWith('$') && (!Number.isFinite(Number(period))||Number(period)<=0))issue('clock-period','error');
    }
    if(command==='create_generated_clock'&&!/(?:^|\s)-source\s+\S/.test(text))issue('generated-source','error');
    if(command==='create_clock'||command==='create_generated_clock'){
      const name=literal('-name');
      if(name && !name.includes('$')){
        if(clocks.has(name)&&!/(?:^|\s)-add(?:\s|$)/.test(text))issue('duplicate-clock');
        clocks.add(name);
      }
    }
    if(command==='set_clock_groups'&&!(text.match(/(?:^|\s)-group\s/g)||[]).length)issue('clock-group','error');
    declared[command]=(declared[command]||0)+1;
  }
  const pairs={'}':'{',']':'['};
  for(let i=0;i<source.length;i++){
    const ch=source[i];
    if(ch==='\\' && i+1<source.length){
      const next=source[++i];
      if(next==='\n'||next==='\r'&&source[i+1]==='\n'){
        if(next==='\r')i++;
        if(!buffer.trim())start=line;
        buffer+=' ';line++;
      }else buffer+=ch+next;
      continue;
    }
    if(ch==='#'&&!buffer.trim()&&!stack.length&&!quote){
      while(i+1<source.length&&source[i+1]!=='\n')i++;
      continue;
    }
    const braced=stack.at(-1)==='{';
    if(!braced && ch==='"') quote=!quote;
    else if(ch==='{'&&(!quote||braced) || ch==='['&&!braced&&!quote)stack.push(ch);
    else if(!quote&&(ch==='}' || ch===']'&&!braced)){
      if(stack.at(-1)===pairs[ch])stack.pop();
      else issues.push({line,code:'delimiter',level:'error'});
    }
    if(!quote&&!stack.length&&(ch==='\n'||ch===';')){finish();start=line+(ch==='\n'?1:0);}
    else buffer+=ch;
    if(ch==='\n')line++;
  }
  if(!truncated){
    if(quote||stack.length)issues.push({line:start,code:'unclosed',level:'error'});
    else finish();
    if(!declared.create_clock&&!declared.create_generated_clock)issues.push({line:1,code:'no-clock',level:'warning'});
  }
  return {declarations,issues,declared};
}

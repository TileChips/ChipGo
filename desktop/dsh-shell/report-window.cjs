const fs = require('node:fs');
const readline = require('node:readline');

const MAX_BYTES = 64 * 1024 * 1024;
const severityOf = line => /\b(?:fatal|error)\b/i.test(line) ? 'error' : /\bwarn(?:ing)?\b/i.test(line) ? 'warning' : 'info';

/** Scan without retaining file contents. Offsets apply to matching rows. */
async function readReportWindow(file, options) {
  if (['document','lines','search','watch'].includes(options.mode)) {
    return require('./file-document.cjs').readFileDocument(file,options);
  }
  const limit = Math.min(400, Math.max(1, Number.isInteger(options.limit) ? options.limit : 180));
  const offset = Number.isSafeInteger(options.offset) ? Math.max(0,options.offset) : 0;
  const bounded = value => typeof value === 'string' ? value.slice(0,500) : '';
  const query=bounded(options.query).toLowerCase(), anchor=bounded(options.anchor);
  const severity=['error','warning'].includes(options.severity)?options.severity:'all';
  const stat=await fs.promises.stat(file);
  const rows=[], preceding=[];
  let total=0, lineNumber=0, anchorLine=null, context=[];
  if (stat.size) {
    const input=fs.createReadStream(file,{encoding:'utf8',end:Math.min(stat.size,MAX_BYTES)-1});
    const reader=readline.createInterface({input,crlfDelay:Infinity});
    try {
      for await (const original of reader) {
        const line=original.replace(/\x1b\[[0-?]*[ -/]*[@-~]|\0/g,'');
        const level=severityOf(line);
        const row={line:++lineNumber,text:line.slice(0,8192),severity:level};
        if (anchor) {
          if (line.includes(anchor)) {
            anchorLine=lineNumber;
            context=[...preceding,row];
          } else if (anchorLine && context.length<limit) context.push(row);
          preceding.push(row);
          if (preceding.length>8) preceding.shift();
        }
        if ((severity==='all'||severity===level) && (!query||line.toLowerCase().includes(query))) {
          if (total>=offset && rows.length<limit) rows.push(row);
          total++;
        }
      }
    } finally {
      reader.close();
      input.destroy();
    }
  }
  return {rows:anchorLine?context:rows,offset:anchorLine?context[0].line-1:offset,total,
    anchorLine,truncated:stat.size>MAX_BYTES};
}

module.exports={readReportWindow};

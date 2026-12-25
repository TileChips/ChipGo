const fs=require('node:fs'),path=require('node:path'),crypto=require('node:crypto');
// Historical evidence is read-only: expose the existing STA reports, never
// invent a new execution or rewrite historical metrics/verdicts.
function existingPower(work){
  try{
    const flow=path.join(work,'input/runs/flow');
    const step=fs.readdirSync(flow).filter(n=>/^\d+-openroad-stapostpnr$/.test(n)).sort((a,b)=>parseInt(a)-parseInt(b)).at(-1);
    if(!step)return null;
    const root=path.join(flow,step),corners=[];
    for(const dir of fs.readdirSync(root,{withFileTypes:true}).filter(d=>d.isDirectory()&&!d.isSymbolicLink())){
      const file=path.join(root,dir.name,'power.rpt');if(!fs.existsSync(file))continue;
      const text=fs.readFileSync(file,'utf8'),m=text.match(/^Total\s+(\S+)\s+(\S+)\s+(\S+)\s+(\S+)/m);
      if(!m||!text.includes('Power (Watts)'))return null;
      const v=m.slice(1).map(Number);if(v.some(n=>!Number.isFinite(n)||n<0)||Math.abs(v[0]+v[1]+v[2]-v[3])>Math.max(1e-15,v[3]*1e-5))return null;
      corners.push({corner:dir.name,internal_w:v[0],switching_w:v[1],leakage_w:v[2],total_w:v[3],path:path.relative(work,file).replaceAll('\\','/'),sha256:crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex')});
    }
    if(!corners.length)return null;
    const config=JSON.parse(fs.readFileSync(path.join(root,'config.json'),'utf8'));
    const expected=config.STA_CORNERS;
    if(!Array.isArray(expected)||expected.length!==corners.length||expected.some(c=>!corners.some(x=>x.corner===c)))return null;
    const worst=corners.reduce((a,b)=>a.total_w>b.total_w?a:b);
    return {status:'estimated',source:'existing-report',method:'ORFS / OpenSTA report_power (existing post-route report)',unit:'W',total_w:worst.total_w,corner:worst.corner,corners,activity:'Default vectorless activity propagation without workload VCD or SAIF'};
  }catch{return null;}
}
module.exports={existingPower};

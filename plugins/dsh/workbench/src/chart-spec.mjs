import {fmtByUnit} from './format.mjs';

// Pick a 1–2–5 step, preferring four to six ticks. Extend small integer domains
// instead of introducing fractional counts.
export function chartScale(values, {integer=false, minSpan=0, padding=.05}={}) {
  const measured=values.filter(Number.isFinite);
  let low=measured.length ? Math.min(...measured) : 0;
  let high=measured.length ? Math.max(...measured) : 1;
  const minimum=Math.max(minSpan,integer?3:0);
  if (high-low<minimum || high===low) {
    const span=Math.max(minimum,Math.abs(low)*.08,.001);
    if (integer && low>=0 && low<span/2) {low=0;high=Math.max(high,span);}
    else {const center=(low+high)/2;low=center-span/2;high=center+span/2;}
  }
  const exponent=Math.floor(Math.log10((high-low)/4));
  const candidates=[];
  for (const shift of [-1,0,1]) for (const factor of [1,2,5]) {
    const step=factor*10**(exponent+shift);
    if (integer && step<1) continue;
    const first=Math.floor(low/step+1e-9);
    const last=Math.ceil(high/step-1e-9);
    const count=last-first+1;
    candidates.push({step,first,count,rank:Math.abs(count-5)+(count>6?20:count<4?10:0)});
  }
  const {step,first,count}=candidates.sort((a,b)=>a.rank-b.rank||a.step-b.step)[0];
  const firstTick=count<4 && low<0 && high<=0 ? first-(4-count) : first;
  const ticks=Array.from({length:Math.max(4,count)},(_,index)=>Number(((firstTick+index)*step).toPrecision(13)));
  const extent=ticks.at(-1)-ticks[0];
  return {ticks,step,low:ticks[0]-extent*padding,high:ticks.at(-1)+extent*padding};
}

export function chartTick(value,unit,step) {
  const digits=Math.max(0,Math.min(12,-Math.floor(Math.log10(step)+1e-9)));
  return fmtByUnit(value,unit,{display:true,withUnit:false,digits});
}

export function slackBins(values) {
  const measured=values.filter(Number.isFinite);
  const scale=chartScale([...measured,0],{padding:0});
  if (measured.includes(0) && scale.high===0) {
    scale.high=scale.step;
    scale.ticks.push(scale.high);
  }
  const bins=scale.ticks.slice(1).map((high,index)=>({low:scale.ticks[index],high,count:0}));
  for (const value of measured) {
    const index=bins.findIndex((bin,i)=>value<bin.high || i===bins.length-1);
    bins[index].count++;
  }
  return {bins,scale};
}

export function chartStatus(verdict,state) {
  if(typeof verdict==='boolean')return verdict?'pass':'fail';
  if(['pass','passed'].includes(state))return 'pass';
  return ['fail','failed'].includes(state)?'fail':'pending';
}

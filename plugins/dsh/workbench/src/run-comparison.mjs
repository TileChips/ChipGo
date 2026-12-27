import {sessionIdentity} from '../../shared/session-id.cjs';
import {attemptList,finite} from './format.mjs';
import {analysisComparison,powerComparable,POWER_ANALYSIS_KEYS} from './analysis-basis.mjs';
const identity = sessionIdentity;
export function compareRuns(baseline,candidate,{baselineAttempt,candidateAttempt}={}){
  const select=(row,n)=>n===undefined ? attemptList(row).at(-1) ?? (row?.metrics ? {
    n:null,analysis:null,area:row.metrics.area,setup:row.metrics.setup,hold:row.metrics.hold,powerW:row.power?.totalW,
  } : null) : attemptList(row).find(attempt=>attempt.n===n);
  const a=select(baseline,baselineAttempt),b=select(candidate,candidateAttempt);
  const result={baseline:a,candidate:b,basis:'insufficient',powerComparable:false,delta:{}};
  if(!baseline || !candidate || !a || !b || baseline.id===candidate.id && a.n===b.n || !identity(baseline.sessionId) || identity(baseline.sessionId)!==identity(candidate.sessionId))return result;
  const x=a.analysis,y=b.analysis;
  const conditions=analysisComparison(x,y);
  result.conditions=conditions;
  result.powerConditions={
    differences:POWER_ANALYSIS_KEYS.filter(key=>x?.[key] && y?.[key] && x[key]!==y[key]).map(key=>({key,baseline:x[key],candidate:y[key]})),
    missing:POWER_ANALYSIS_KEYS.filter(key=>!x?.[key]||!y?.[key]),
  };
  result.basis=conditions.basis==='unknown'?'insufficient':conditions.basis;
  result.powerComparable=result.basis==='matched' && powerComparable(x,y);
  const pct=(next,base)=>finite(next)&&finite(base)&&base!==0?(next-base)/Math.abs(base)*100:null;
  const diff=(next,base)=>finite(next)&&finite(base)?next-base:null;
  result.delta={areaPct:pct(b.area,a.area),setupNs:diff(b.setup,a.setup),holdNs:diff(b.hold,a.hold),powerPct:result.powerComparable?pct(b.powerW,a.powerW):null};
  result.rawDelta={area:diff(b.area,a.area),setupNs:diff(b.setup,a.setup),holdNs:diff(b.hold,a.hold),powerW:diff(b.powerW,a.powerW)};
  return result;
}

// Aggregate once per completed provider request. Cache is weighted by prompt tokens.
function recordUsage(previous,stream,turnId){
  const u=stream.usage;if(stream.active||!Number.isFinite(u?.prompt_tokens)||!Number.isFinite(u?.completion_tokens)||u.prompt_tokens<0||u.completion_tokens<0)return previous;
  const key=turnId+':'+stream.turn,p=previous||{calls:{}};if(p.calls?.[key])return p;
  const hit=Number.isFinite(u.prompt_cache_hit_tokens)?Math.min(u.prompt_tokens,Math.max(0,u.prompt_cache_hit_tokens)):null;
  const calls={...p.calls,[key]:{turnId,input:u.prompt_tokens,output:u.completion_tokens,hit,speed:stream.metrics?.outputTokensPerSecond??null}};
  const rows=Object.values(calls),known=rows.filter(r=>r.hit!==null),denominator=known.reduce((s,r)=>s+r.input,0);
  return {calls,rounds:new Set(rows.map(r=>r.turnId)).size,steps:rows.length,totalTokens:rows.reduce((s,r)=>s+r.input+r.output,0),cacheHitRate:denominator?known.reduce((s,r)=>s+r.hit,0)/denominator:null,cachePartial:known.length!==rows.length,outputTokensPerSecond:calls[key].speed};
}
module.exports={recordUsage};

function validateAnswer(pending,answers){
  if(!pending||pending.state!=='pending')throw Error('No open question');
  if(!Array.isArray(answers)||answers.length!==pending.questions.length)throw Error('Answer each question');
  const ids=new Set();return {answers:answers.map(a=>{
    if(!a||typeof a!=='object'||typeof a.id!=='string'||!a.id)throw Error('Invalid response format');
    const q=pending.questions.find(q=>q.id===a.id);if(!q||ids.has(a.id))throw Error('Invalid or duplicate question ID');ids.add(a.id);
    if(!Array.isArray(a.selected)||a.selected.some(v=>!q.options?.some(o=>o.label===v))||new Set(a.selected).size!==a.selected.length||(!q.multiSelect&&a.selected.length>1))throw Error('Invalid option');
    if(a.custom!=null&&(typeof a.custom!=='string'||a.custom.length>6000))throw Error('Additional response too long');
    if(!a.selected.length&&!a.custom?.trim())throw Error('Select an option or enter a response');
    return {id:a.id,selected:a.selected,...(a.custom?.trim()?{custom:a.custom.trim()}:{})};
  })};
}
module.exports={validateAnswer};

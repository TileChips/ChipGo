import {snapshotJsonValue} from '@deepseek-ai/dsh-util-values';

// Undefined object members are optional protocol fields. Array positions and
// unsupported values must survive validation or fail explicitly.
export function toolResult(value) {
  const ancestors = new Set();
  function project(item, at) {
    if (typeof item === 'number' && Object.is(item, -0)) return 0;
    if (item === null || typeof item !== 'object') return item;
    if (ancestors.has(item)) throw Error('Cyclic output at '+at);
    ancestors.add(item);
    try {
      if (Array.isArray(item)) return item.map((entry,index)=>project(entry,at+'['+index+']'));
      const prototype = Object.getPrototypeOf(item);
      if (prototype !== null && prototype !== Object.prototype) throw Error('Unsupported output at '+at);
      return Object.fromEntries(Object.entries(item).filter(([,entry])=>entry!==undefined)
        .map(([key,entry])=>[key,project(entry,at+'.'+key)]));
    } finally { ancestors.delete(item); }
  }
  const checked = snapshotJsonValue(project(value ?? {},'$'));
  if (checked === undefined) throw Error('Tool result contains unsupported JSON values');
  return checked;
}

export function executionOutcome(result) {
  if (result?.executionStatus) return result.executionStatus;
  if (result?.running || result?.stopping) return 'running';
  const observed = result?.result ?? result;
  if (result?.blocked || result?.waiting || observed?.blocked || observed?.waiting) return 'blocked';
  if ((!result?.executed && result?.state?.current_verdict?.passed===false) || observed?.execution_passed===false ||
      Number.isInteger(observed?.returncode) && observed.returncode!==0) return 'failed';
  if (result?.passed===false || observed?.passed===false) return 'failed';
  if (result?.error || observed?.error) return 'failed';
  return 'succeeded';
}

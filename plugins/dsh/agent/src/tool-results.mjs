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

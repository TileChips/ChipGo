// The catalog and the local project binding can arrive in either order on a
// new conversation. Key the two paths as consumed by the Host and the view,
// so remembering the same directory cannot invalidate an in-flight read.
export function workbenchSelectionKey(row, runId, project, locale) {
  return JSON.stringify([row.id, runId || null, row.cwd || project || '', project || row.cwd || '', locale]);
}

// Only background polls may reuse a read. Writes and explicit scans take precedence.
export function createSpecReader(read, {now=Date.now, ttl=30000, successTtl=0, capacity=32}={}) {
  const entries=new Map();
  const lookup=(cwd, {background=false}={})=>{
    const entry=entries.get(cwd);
    if(background && entry && (entry.pending || now()<entry.until))return entry.result;
    const next={pending:true};
    next.result=Promise.resolve().then(()=>read(cwd)).then(result=>{
      if(result?.ok===true && successTtl>0)next.until=now()+successTtl;
      if(result?.code==='not-found' && result.ok===false)next.until=now()+ttl;
      return result;
    }).finally(()=>{
      next.pending=false;
      if(!next.until && entries.get(cwd)===next)entries.delete(cwd);
    });
    entries.delete(cwd);
    entries.set(cwd,next);
    while(entries.size>capacity)entries.delete(entries.keys().next().value);
    return next.result;
  };
  lookup.invalidate=cwd=>entries.delete(cwd);
  lookup.clear=()=>entries.clear();
  return lookup;
}

/** Bounded presentation snapshots; every explicit refresh still reads the Host. */
export function createWorkbenchCache({read, keyOf, valid, now=Date.now, maxAge=30000, capacity=3, selectionChanged=()=>Error('Workbench selection changed during loading')}) {
  const snapshots=new Map(), inflight=new Map();
  const peek=(selection,fresh=false)=>{
    const key=keyOf(selection), entry=key && snapshots.get(key);
    if(!entry)return null;
    if(!valid(entry.value,selection)){snapshots.delete(key);return null;}
    // An older same-session snapshot can still paint immediately. It must not
    // satisfy a fresh prefetch, and the mounted workbench always revalidates.
    if(fresh && now()-entry.at>=maxAge)return null;
    snapshots.delete(key);snapshots.set(key,entry);
    return entry.value;
  };
  const load=(selection={}, {preferCache=false,refresh=false}={})=>{
    if(preferCache){const value=peek(selection,true);if(value)return Promise.resolve(value);}
    const key=keyOf(selection);
    if(!key)return Promise.resolve().then(()=>read(selection,{refresh}));
    const previous=inflight.get(key);
    if(previous && !refresh)return previous;
    const checkSelection=()=>{
      if(keyOf(selection)!==key)throw Object.assign(selectionChanged(),{code:'WORKBENCH_SELECTION_CHANGED'});
    };
    // A scan already in progress can predate the change that triggered an
    // explicit refresh. Queue a new read after it, even if that scan failed.
    const ready=previous ? previous.then(checkSelection,checkSelection) : Promise.resolve();
    const pending=ready.then(()=>read(selection,{refresh})).then(value=>{
      // A deleted/archived session or changed project must not be repopulated
      // by a late background response. It also cannot supply foreground data.
      checkSelection();
      if(valid(value,selection)){
        snapshots.delete(key);snapshots.set(key,{at:now(),value});
        while(snapshots.size>capacity)snapshots.delete(snapshots.keys().next().value);
      }
      return value;
    }).finally(()=>{if(inflight.get(key)===pending)inflight.delete(key);});
    inflight.set(key,pending);return pending;
  };
  load.peek=(selection={})=>peek(selection);
  // Speculative failures stay silent. Opening the workbench retries normally.
  load.prefetch=(selection={})=>load(selection,{preferCache:true}).catch(()=>null);
  return load;
}

/** One speculative read at a time; rapid conversation changes keep only the latest. */
export function createConversationPrefetch(load, delay=80) {
  let timer=null, running=false, queued=null, lastKey=null, disposed=false;
  const pump=async()=>{
    timer=null;
    if(disposed||running||!queued)return;
    const selection=queued;queued=null;running=true;
    try{await load.prefetch(selection);}finally{
      running=false;
      if(!disposed&&queued)timer=setTimeout(pump,delay);
    }
  };
  return {
    select(selection,key){
      if(disposed||key===lastKey)return;
      lastKey=key;queued=selection;
      clearTimeout(timer);timer=null;
      if(selection&&!running)timer=setTimeout(pump,delay);
    },
    dispose(){disposed=true;queued=null;clearTimeout(timer);},
  };
}

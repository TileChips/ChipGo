import {useSyncExternalStore} from 'react';
const defaults={layoutZoom:1,layoutPanX:0,layoutPanY:0,issueQuery:'',issueSeverity:'all',issueCategory:'all',memoryQuery:'',memoryKind:'all',attemptBaseline:'',attemptCandidate:'',executionUniformScale:true,showEmptyQorMetrics:false};
let values={...defaults};
const listeners=new Set();
export const getViewOptions=()=>values;
// Older API clients can still send this option. The timeline always shares a time scale.
export function setViewOptions(patch){values={...values,...patch,executionUniformScale:true};for(const listener of listeners)listener();return values;}
export function useViewOption(key){
  const value=useSyncExternalStore(listener=>{listeners.add(listener);return ()=>listeners.delete(listener);},()=>values[key]);
  return [value,next=>setViewOptions({[key]:typeof next==='function'?next(values[key]):next})];
}

import {taskPrompt} from './design-model.mjs';
import {lz} from './i18n.js';

const normalize = value => value.replaceAll('\\','/').replace(/\/+$/,'');

function launchOptions(spec) {
  if (!spec) return null;
  const number = (key,label,min,max,integer=false) => {
    if (spec[key] == null || spec[key] === '') return undefined;
    const value=Number(spec[key]);
    if (!Number.isFinite(value) || value < min || value > max || integer && !Number.isInteger(value)) throw Error(label);
    return value;
  };
  const utilization=number('utilization',lz('核心利用率须在 1% 到 100% 之间','Core utilization must be between 1% and 100%'),1,100);
  const maxAttempts=number('maxAttempts',lz('最大尝试次数须为 1 到 1000 的整数','Maximum attempts must be a whole number from 1 to 1,000'),1,1000,true);
  const maxMinutes=number('maxMinutes',lz('总时长预算须为正数','Total time budget must be positive'),0.01,Number.MAX_SAFE_INTEGER/60);
  const acceptance=spec.acceptance;
  if (acceptance !== undefined && !['physical-signoff','functional-and-physical'].includes(acceptance)) throw Error(lz('请选择有效的验收策略','Choose a valid acceptance policy'));
  const execution={...(utilization===undefined?{}:{physical_locks:{CORE_UTILIZATION:utilization}}),
    ...(maxAttempts===undefined?{}:{max_attempts:maxAttempts}),...(maxMinutes===undefined?{}:{cost_budget:{limits:{wallSeconds:maxMinutes*60}}}),
    ...(typeof spec.confirmRerun==='boolean'?{confirm_physical_reruns:spec.confirmRerun}:{})};
  const area=number('maxArea',lz('面积上限须为正数','Area limit must be positive'),Number.MIN_VALUE,Number.MAX_SAFE_INTEGER);
  const period=number('periodNs',lz('目标周期须为正数','Target period must be positive'),Number.MIN_VALUE,10000);
  return {...(spec.pdk?{pdk:spec.pdk}:{}),...(acceptance?{acceptance}:{}),...(area===undefined?{}:{limits:{max_area:area}}),
    ...(period===undefined?{}:{period}),
    ...(Object.keys(execution).length?{execution}:{})};
}

export function missionPayload(mode,{cwd,files=[],details='',spec=null,run=null,task=null,sessionId=null}={}) {
  if (typeof cwd!=='string' || !/^(?:[a-z]:[\\/]|\/|\\\\)/i.test(cwd)) throw Error(lz('请选择项目绝对路径','Choose an absolute project path'));
  const root=normalize(cwd),caseInsensitive=/^(?:[a-z]:|\\\\)/i.test(cwd);
  const comparable=value=>caseInsensitive?value.toLowerCase():value;
  if (!Array.isArray(files) || files.some(file=>typeof file!=='string' || /(?:^|[\\/])\.\.(?:[\\/]|$)/.test(file) || !comparable(normalize(file)).startsWith(comparable(root)+'/'))) throw Error(lz('文件必须位于项目目录内','Files must be inside the project directory'));
  if (['repair','ppa'].includes(mode) && !run) throw Error(lz('请先建立基线运行','Create a baseline run first'));
  const continuing=['repair','ppa'].includes(mode) && !!sessionId;
  const options=continuing?null:launchOptions(spec);
  return {cwd,sessionId:continuing?sessionId:null,prompt:taskPrompt(mode,{cwd,files,details,spec:continuing?null:spec,options,run:continuing?run:null,task:continuing?(task?.task || task):null})};
}

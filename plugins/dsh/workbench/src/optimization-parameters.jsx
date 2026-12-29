import React, {useEffect, useId, useLayoutEffect, useMemo, useRef, useState} from 'react';
import {Card} from './panels/card.jsx';
import {IconChevronDown, IconSettings} from './icons.jsx';
import {lz} from './i18n.js';
import {errorMessage, optimizationPlan} from './bridge.js';
import {optimizationStageLabel, stages} from './optimization-model.mjs';
import {WorkbenchSelect} from './workbench-select.jsx';
import {parameterHelp} from './optimization-parameter-help.mjs';
import {TableRegion} from './surfaces.jsx';

const display = value => typeof value === 'string' ? value : value == null ? '' : JSON.stringify(value);
const scalar = parameter => ['number','integer'].includes(parameter.type);
const groupOf = parameter => parameter.stage || 'locked';
const groupLabel = group => group==='locked' ? lz('冻结与准入','Frozen and admission') : optimizationStageLabel(group);
function typedEdits(parameters, edits) {
  return Object.fromEntries(Object.entries(edits).flatMap(([name,input]) => {
    const parameter = parameters.find(item=>item.name === name);
    if (!parameter || input.trim() === '') return [];
    if (parameter.type==='routing-layer' || (parameter.type==='channel-size' && !input.trim().startsWith('[')))
      return [[name,input.trim()]];
    try {return [[name,scalar(parameter) ? Number(input) : JSON.parse(input)]];}
    catch {throw Error(lz(`${name} 需要有效的 JSON 数组`, `${name} needs a valid JSON array`));}
  }));
}

function parameterRange(parameter) {
  if (!parameter.adapter && parameter.minimum===0 && parameter.maximum===1 && parameter.type==='integer') return lz('0 = 关，1 = 开','0 = off, 1 = on');
  if (parameter.minimum !== undefined) return `${parameter.minimum} – ${parameter.maximum}`;
  if (parameter.type==='rectangle') return lz('JSON [x1, y1, x2, y2]，右上坐标须大于左下坐标','JSON [x1, y1, x2, y2], with upper coordinates greater than lower coordinates');
  if (parameter.type==='routing-layer') return parameter.allowedLayers?.join(' / ');
  if (parameter.type==='channel-size') return lz('间距或 [X, Y]','Spacing or [X, Y]') + ' · ' + parameter.limits.join(' – ') + ' µm';
  if (parameter.type==='port-list') return lz('输入口名称数组，["*"] 表示全部输入口','Array of input names or ["*"] for all inputs');
  if (parameter.type==='macro-tie-list') return lz('常量驱动的宏输入路径数组，["*"] 表示全部','Array of tie-driven macro input paths or ["*"] for all');
  if (parameter.type==='macro-output-list') return lz('宏实例/输出引脚数组，["*"] 表示全部宏输出','Array of instance/output pin names or ["*"] for all macro outputs');
  if (parameter.type==='cell-remap-list') return lz('单元等价替换列表，包含原规格和目标规格','Array of verified from/to cell variants');
  if (parameter.type==='driver-list') return lz('JSON 数组，每个实例一条替换记录','JSON array with one replacement per instance');
  return null;
}

function ParameterRow({parameter, edit, changed, explicitArea, onChange}) {
  const inputId=useId();
  const [zh,en,unit,defaultValue]=parameter.adapter ? [parameter.adapter,parameter.adapter] : parameterHelp[parameter.name] ?? ['自定义参数','Custom parameter'];
  const defaultSetting=explicitArea && ['CORE_UTILIZATION','CORE_MARGIN'].includes(parameter.name) ? null : defaultValue;
  const range=parameterRange(parameter);
  const withUnit=text=>unit ? `${text} ${unit}` : text;
  const stored=display(parameter.value);
  const fallback=defaultSetting ?? (scalar(parameter) || !parameter.stage ? null : lz('未设置','Unset'));
  const rule=range && scalar(parameter) ? withUnit(range) : range;
  const Name=parameter.readOnly ? 'span' : 'label';
  return <tr data-eda-opt-parameter={parameter.name} data-changed={changed?'':undefined} data-eda-table-selected={changed?'':undefined}>
    <th scope="row">
      <Name className="eda-opt-param-name" htmlFor={parameter.readOnly?undefined:inputId}>
        <span className="eda-opt-param-title">{lz(zh,en)}</span>
        <code title={parameter.name}>{parameter.name}</code>
      </Name>
    </th>
    <td className="eda-opt-param-value" title={stored?withUnit(stored):undefined}>{stored ? withUnit(stored) : '—'}</td>
    <td>{parameter.readOnly ? <span className="eda-meta-pill">{lz('只读','Read-only')}</span> : <input
      id={inputId} className="eda-input" type={scalar(parameter)?'number':'text'} step={parameter.type==='integer'?'1':'any'}
      min={parameter.minimum} max={parameter.maximum} value={edit ?? ''} placeholder="—"
      aria-describedby={unit || fallback!=null || rule ? `${inputId}-limits` : undefined}
      onChange={event=>onChange(parameter.name,event.currentTarget.value)}/>}</td>
    <td className="eda-opt-param-limits" id={`${inputId}-limits`}>
      {fallback!=null && <small>{lz('默认','Default')} {typeof fallback==='number'?withUnit(fallback):fallback}</small>}
      {rule ? <small>{rule}</small> : unit && <small>{unit}</small>}
      {fallback==null && !rule && !unit && '—'}
    </td>
  </tr>;
}

export function OptimizationParameters({scope,candidate,runState,parameterActions,active}) {
  const [loading,setLoading] = useState(false);
  const [catalog,setCatalog] = useState(null);
  const [edits,setEdits] = useState({});
  const [stageFilter,setStageFilter] = useState('');
  const [reason,setReason] = useState('');
  const [startStage,setStartStage] = useState('');
  const [preview,setPreview] = useState(null);
  const [message,setMessage] = useState(null);
  const [busy,setBusy] = useState(false);
  const [previewAttempt,setPreviewAttempt] = useState(0);
  const [submitted,setSubmitted] = useState(false);
  const [operationId,setOperationId] = useState(null);
  const submitInFlight = useRef(false);
  const section = useRef(null);
  const current = {sessionId:scope.sessionId,cwd:scope.cwd,runId:candidate.runId,attempt:candidate.n};
  useEffect(() => {
    if (!active || !candidate.n) return;
    let disposed = false;
    setLoading(true);
    optimizationPlan({...current,action:'catalog'}).then(result => {
      if (!disposed) {
        if (result.ok) setCatalog(result);
        else setMessage({error:result.message});
      }
    }, error => {if (!disposed) setMessage({error:errorMessage(error)});})
      .finally(() => {if (!disposed) setLoading(false);});
    return () => {disposed = true;};
  }, [active,scope.sessionId,scope.cwd,candidate.runId,candidate.n,candidate.state,runState]);

  const parameters = useMemo(()=>catalog?.parameters ?? [],[catalog]);
  const groups = [...new Set([...stages, ...parameters.map(groupOf)])].filter(group=>parameters.some(parameter=>groupOf(parameter)===group));
  const filter = groups.includes(stageFilter) ? stageFilter : '';
  const visibleGroups = filter ? [filter] : groups;
  const changedEdits = useMemo(()=>Object.fromEntries(Object.entries(edits).filter(([name,edit])=>{
    const parameter=parameters.find(item=>item.name===name && !item.readOnly);
    if(!parameter || !edit.trim() || edit===display(parameter.value))return false;
    return parameter.value==null || !scalar(parameter) || Number(edit)!==parameter.value;
  })),[parameters,edits]);
  const editedCount=Object.keys(changedEdits).length;
  const hasDraft=Object.keys(edits).length>0 || !!reason || !!startStage;
  const explicitArea = parameters.some(item=>item.name==='DIE_AREA' && item.value!=null);
  const frozen = catalog?.availability === 'busy';
  const editable = catalog?.availability === 'available' && !loading && !busy && !submitted;
  function change(name,value) {
    setEdits(previous=>{
      const next = {...previous};
      if (!value) delete next[name];
      else next[name] = value;
      return next;
    });
    setPreview(null);
    setMessage(null);
  }
  function reset() {
    setEdits({});
    setReason('');
    setStartStage('');
    setPreview(null);
    setMessage(null);
  }
  useLayoutEffect(()=>{
    parameterActions.current=args=>{
      if (args.action==='optimization-parameters-open') {
        if (args.expanded !== false) section.current?.scrollIntoView({block:'nearest'});
        return {expanded:true};
      }
      if (args.action==='optimization-parameters-reset') {
        if (!editable) throw Error('Parameter draft is not editable');
        reset();
        return {reset:true};
      }
      const parameter = parameters.find(item=>item.name===args.parameterName);
      if (!editable || !parameter || parameter.readOnly) throw Error('Parameter is not editable in the selected attempt');
      change(parameter.name,args.value ?? '');
      if (filter && filter!==groupOf(parameter))setStageFilter(groupOf(parameter));
      requestAnimationFrame(()=>{
        const field = section.current?.querySelector(`[data-eda-opt-parameter="${CSS.escape(parameter.name)}"]`);
        field?.scrollIntoView({block:'nearest'});
      });
      return {parameter:parameter.name};
    };
    return ()=>{parameterActions.current=null;};
  });
  const problems = {
    unsupported:lz('此流程未提供可编辑的优化参数。','This flow has no editable optimization parameters.'),
    historical:lz('可查看历史参数。要发起任务，请选择当前任务的最新尝试。','Historical parameters are available to inspect. Select the latest attempt of the current task to start an experiment.'),
  };
  const availabilityMessage = problems[catalog?.availability];
  useEffect(() => {
    if (!active || !editable || !editedCount) return;
    let disposed = false;
    const timer = setTimeout(async () => {
      setMessage(null);
      try {
        const changes = typedEdits(catalog.parameters,changedEdits);
        const result = await optimizationPlan({...current,action:'preview',changes,reason,direct:true,...(startStage?{startStage}:{})});
        if (!result.ok) throw Error(result.message);
        if (!disposed) setPreview(result.plan);
      } catch(error) {if (!disposed) setMessage({error:errorMessage(error),previewError:true});}
    }, 420);
    return () => {disposed = true;clearTimeout(timer);};
  },[active,editable,catalog,changedEdits,editedCount,reason,startStage,previewAttempt]);

  useEffect(()=>{
    if(!operationId)return;
    let disposed=false,timer;
    const check=async()=>{
      try {
        const result=await optimizationPlan({...current,action:'status',operationId});
        if(disposed)return;
        if(!result.ok)throw Error(result.message);
        if(['queued','running','waiting_for_user'].includes(result.status)) {
          timer=setTimeout(check,2000);
          return;
        }
        setMessage(result.status==='succeeded' && !result.error
          ? {text:result.passed===true?lz('重跑完成，独立验收通过。','Restart completed and passed independent verification.')
            : lz('重跑已结束。请在实验台账查看阶段报告。','Restart finished. See the experiment ledger for stage reports.')}
          : {error:result.error || lz('重跑中止。','Restart was interrupted.')});
        setOperationId(null);
      }catch(error){if(!disposed){setMessage({error:errorMessage(error)});setOperationId(null);}}
    };
    timer=setTimeout(check,2000);
    return ()=>{disposed=true;clearTimeout(timer);};
  },[operationId,candidate.id,scope.sessionId,scope.cwd]);

  async function submit() {
    if (!editable || submitInFlight.current || !preview) return;
    submitInFlight.current = true;
    setMessage(null);
    setBusy(true);
    try {
      const changes = typedEdits(parameters,changedEdits);
      const result = await optimizationPlan({...current,action:'run',changes,reason:preview.reason,direct:true,
        ...(startStage?{startStage}:{}),revision:preview.revision});
      if (!result.ok) throw Error(result.message);
      setSubmitted(true);
      setOperationId(result.operationId);
      setMessage({text:lz('已启动独立重跑。','Implementation restart started.')});
    } catch(error) { setMessage({error:errorMessage(error)}); }
    finally { submitInFlight.current = false;setBusy(false); }
  }

  return <Card className="eda-opt-section" icon={IconSettings} title={lz('实现参数','Implementation parameters')} data-eda-opt-parameters
    extra={frozen ? <span className="eda-pill eda-pill-good">{lz('已冻结','Frozen')}</span> : null}>
    <div ref={section}>
      {loading && <p role="status">{lz('读取参数…','Loading parameters…')}</p>}
      {!candidate.n && <p>{lz('尚无尝试配置。','An attempt configuration is needed.')}</p>}
      {availabilityMessage && <p>{availabilityMessage}</p>}
      {parameters.length > 0 && <div className="eda-opt-params">
        <div className="eda-opt-param-toolbar">
          <WorkbenchSelect id="optimizationParameterStage" label={lz('按阶段筛选参数','Filter parameters by stage')} value={filter}
            onChange={stage=>{setStageFilter(stage);section.current?.querySelector('.eda-opt-param-scroll')?.scrollTo(0,0);}}
            options={[{id:'',label:lz('全部阶段','All stages')},...groups.map(id=>({id,label:groupLabel(id)}))]}/>
          {editedCount > 0 && <span className="eda-meta-pill" role="status">{lz(`已修改 ${editedCount} 项`,`${editedCount} changed`)}</span>}
          {hasDraft && !submitted && <button type="button" className="eda-btn eda-btn-sm eda-btn-quiet" disabled={!editable}
            onClick={reset}>{lz('清空草稿','Clear draft')}</button>}
        </div>
        <fieldset className="eda-opt-param-fields" disabled={!editable}>
          <TableRegion className="eda-opt-param-scroll" label={lz('实现参数','Implementation parameters')}>
            <table className="eda-table eda-opt-param-table">
              <colgroup><col/><col/><col/><col/></colgroup>
              <thead><tr>
                {[lz('参数','Parameter'),lz('当前值','Current'),lz('新值','New value'),lz('默认值与范围','Default and range')].map(label=><th key={label} scope="col">{label}</th>)}
              </tr></thead>
              {visibleGroups.map(group=><tbody key={group}>
                {!filter && <tr className="eda-opt-param-group"><th scope="rowgroup" colSpan={4}>{groupLabel(group)}</th></tr>}
                {parameters.filter(parameter=>groupOf(parameter)===group).map(parameter=><ParameterRow key={parameter.name} parameter={parameter}
                  edit={edits[parameter.name]} changed={Object.hasOwn(changedEdits,parameter.name)} explicitArea={explicitArea} onChange={change}/>)}
              </tbody>)}
            </table>
          </TableRegion>
        </fieldset>
        {catalog.availability === 'available' && <section className="eda-opt-param-plan">
          <div className="eda-opt-plan-head">
            <h3>{lz('重跑方案','Restart plan')}</h3>
            {!submitted && <div className="eda-opt-param-actions">
              {message?.previewError && <button type="button" className="eda-btn eda-btn-sm eda-btn-quiet"
                onClick={()=>setPreviewAttempt(value=>value+1)}>{lz('重试预览','Retry preview')}</button>}
              <button type="button" className="eda-btn eda-btn-sm eda-btn-primary" disabled={!editable || !preview}
                onClick={()=>void submit()}>{lz('按方案重跑','Run implementation')}</button>
            </div>}
          </div>
          {preview ? <dl className="eda-opt-restart" role="status" data-eda-opt-restart>
            <div><dt>{lz('最早受影响阶段','First affected stage')}</dt><dd>{optimizationStageLabel(preview.earliestStage)}</dd></div>
            <div><dt>{lz('恢复检查点','Restore checkpoint')}</dt><dd>{preview.checkpoint ? <>{optimizationStageLabel(preview.checkpoint.stage)} <span className="eda-meta-pill">{lz(`复用 ${preview.checkpoint.completed} 个阶段`,`Reuse ${preview.checkpoint.completed} stages`)}</span></> : '—'}</dd></div>
            <div><dt>{lz('开始执行阶段','Start execution at')}</dt><dd>{optimizationStageLabel(preview.nextStage)}</dd></div>
          </dl> : !message?.error && <p className="eda-opt-note" role="status">{editedCount
            ? lz('正在计算重跑方案…','Calculating restart plan…')
            : lz('修改参数后自动计算重跑范围。','Edit a parameter to preview the restart.')}</p>}
          {!submitted && <div className="eda-opt-option-fields">
            <div><span>{lz('指定起点','Restart from')}</span><WorkbenchSelect id="optimizationRestartStage" label={lz('指定重跑阶段','Select restart stage')}
              value={startStage} onChange={stage=>{setStartStage(stage);setPreview(null);setMessage(null);}} options={[
                {id:'',label:lz('自动选择','Automatic'),disabled:busy},...stages.map(id=>({id,label:optimizationStageLabel(id),disabled:busy})),
              ]}/></div>
            <details>
              <summary className="eda-opt-disclosure"><IconChevronDown size={14}/>{lz('修改原因（可选）','Reason (optional)')}</summary>
              <textarea aria-label={lz('修改原因','Reason for changes')} className="eda-input" rows={2} maxLength={2400} value={reason}
                disabled={busy} onChange={event=>{setReason(event.currentTarget.value);setPreview(null);setMessage(null);}}/>
            </details>
          </div>}
        </section>}
      </div>}
      {message?.error && <p className="eda-alert" role="alert">{message.error}</p>}
      {message?.text && <p role="status">{message.text}</p>}
    </div>
  </Card>;
}

import React, {useEffect, useMemo, useRef, useState} from 'react';
import {readDesignInput,errorMessage} from './bridge.js';
import {IconSpec} from './icons.jsx';
import {lz} from './i18n.js';
import {SectionHeading} from './surfaces.jsx';
import {WorkbenchSelect} from './workbench-select.jsx';
import {ReportLine} from './reader/report-reader.jsx';
import {lintSdc} from './sdc-lint.mjs';
import {DetailButton, closeWorkbenchDetail} from './details.jsx';

const diagnostic = code => ({
  'clock-period':lz('create_clock 需要正数周期。','create_clock requires a positive period.'),
  'duplicate-clock':lz('时钟名称重复。','Repeated clock name.'),
  'generated-source':lz('generated clock 缺少 -source。','Generated clock is missing -source.'),
  'clock-group':lz('set_clock_groups 缺少 -group。','set_clock_groups is missing -group.'),
  delimiter:lz('括号或花括号不匹配。','Mismatched bracket or brace.'),
  unclosed:lz('引号、方括号或花括号未闭合。','Unclosed quote, bracket, or brace.'),
  'no-clock':lz('没有找到本文件内的时钟声明。','No clock declaration was found in this file.'),
})[code];

export function ConstraintChecks({checks,onOpenReport,id}) {
  if(!checks?.length)return null;
  return <div className="eda-constraint-checks" data-eda-unconstrained>
    <DetailButton id={id} title={lz('未约束端点','Unconstrained endpoints')}>
    {checks.map((check,index)=><div key={`${check.reportPath}/${index}`}>
      <button className="eda-btn eda-btn-sm eda-btn-outline" onClick={()=>{closeWorkbenchDetail();onOpenReport(check.reportPath);}}>{check.reportPath.split('/').slice(-2).join('/')}</button>
      <span className="eda-meta-pill">{check.expected===null?lz('未报告数量','Count unreported'):`${check.endpoints.length} / ${check.expected}`}</span>
      {!!check.endpoints.length && <ul>{check.endpoints.map((endpoint,i)=><li key={i}><code>{endpoint}</code></li>)}</ul>}
    </div>)}
    </DetailButton>
  </div>;
}

const SdcSource = React.memo(function SdcSource({text, label}) {
  const lines = text.split(/\r?\n/);
  const gutterWidth = Math.max(2, String(lines.length).length);
  return <div className="eda-report-lines eda-sdc-lines eda-scroll-region" role="region" tabIndex={0} aria-label={label}
    style={{'--eda-sdc-gutter':`${gutterWidth}ch`}}>
    {lines.map((line,index)=><div className="eda-report-line" key={index}><span aria-hidden="true">{index+1}</span><code><ReportLine text={line}/></code></div>)}
  </div>;
});

export function ConstraintView({run,designInputs,readArtifactFile}) {
  const [selected,setSelected]=useState(null),[preview,setPreview]=useState(null);
  const artifact=run?.artifacts?.sdc;
  const entries=designInputs?.entries?.filter(item=>item.participation!=='missing'&&/\.sdc$/i.test(item.relPath))||[];
  const options=[...(artifact?.path&&readArtifactFile?[{id:'effective',label:lz('运行的有效 SDC','Effective run SDC')}]:[]),
    ...entries.map(item=>({id:item.relPath,label:item.relPath}))];
  const active=options.some(item=>item.id===selected)?selected:options[0]?.id;
  const effective = active === 'effective';
  const sourcePath = effective ? artifact.path : active;
  const cwd = effective ? null : designInputs?.cwd;
  const sessionId = effective ? null : designInputs?.sessionId;
  const sourceKey = sourcePath ? JSON.stringify([effective ? run.id : sessionId, cwd, sourcePath, effective]) : null;
  const revision = effective ? artifact.sha256 ?? readArtifactFile : designInputs;
  const reader = useRef(readArtifactFile);
  useEffect(() => { reader.current = readArtifactFile; }, [readArtifactFile]);
  useEffect(()=>{
    if(!sourceKey)return;
    let disposed=false;
    const request = Promise.resolve().then(async () => {
      if (effective) return reader.current(sourcePath);
      const response = await readDesignInput(cwd, sourcePath, sessionId);
      if (!response.ok) throw Error(response.message);
      return response.value;
    });
    request.then(({text, truncated})=>{
      if (!disposed) setPreview(current => current?.key === sourceKey && current.text === text && current.truncated === truncated
        ? current : {key:sourceKey, text, truncated, status:'ok'});
    },error=>{
      if (!disposed) setPreview({key:sourceKey, status:'error', error:errorMessage(error)});
    });
    return ()=>{disposed=true;};
  },[sourceKey, sourcePath, cwd, sessionId, effective, revision]);
  const result = preview?.key === sourceKey ? preview : null;
  const facts=useMemo(()=>result?.status==='ok'?lintSdc(result.text,{truncated:result.truncated}):null,[result]);
  return <section className="eda-card eda-constraint-view" data-eda-constraint-view>
    <SectionHeading icon={IconSpec} title={lz('SDC 时序约束','SDC timing constraints')}/>
    {options.length ? <WorkbenchSelect id="constraintSource" label={lz('SDC 来源','SDC source')} value={active} onChange={setSelected} options={options}/>
      : <p className="eda-hint">{lz('当前项目没有可读取的 SDC。','No readable SDC is available for this project.')}</p>}
    {active&&!result && <p role="status">{lz('读取 SDC…','Reading SDC…')}</p>}
    {active&&result?.error && <p role="alert">{result.error}</p>}
    {active&&facts && <>
      {result.truncated && <p role="status">{lz('仅检查已载入的文件前缀。','Lint covers the loaded file prefix.')}</p>}
      <div className="eda-row" data-eda-sdc-counts>{Object.entries(facts.declared).map(([name,count])=><span className="eda-pill" key={name}><code>{name}</code> {count}</span>)}</div>
      {facts.issues.length ? <ul className="eda-sdc-issues" data-eda-sdc-lint>{facts.issues.map((item,i)=><li key={i} data-severity={item.level}>
        <code>{item.line}</code> {diagnostic(item.code)}
      </li>)}</ul> : <p data-eda-sdc-lint>{lz('已读取的文本未发现静态问题。','No static issues in the loaded text.')}</p>}
      <SdcSource text={result.text} label={lz('SDC 源文件','SDC source file')}/>
    </>}
  </section>;
}

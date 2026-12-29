import * as optionalBridge from '../bridge.js';
import React, {useCallback, useEffect, useRef, useState} from 'react';
import {Button, Modal} from '@deepseek-ai/dsh-client-ui-primitives';
import {DetailButton} from '../details.jsx';
import {DesignInputCode} from '../design-input-code.jsx';
import {DEFAULT_PDK, PDK_PLATFORMS, platformId} from '../../../../../engine/runner/platforms.mjs';
import {tr, lz} from '../i18n.js';
import {designInputKindLabel, finite, metricUnit, fmtBytes, requirementSummary} from '../format.mjs';
import {WorkbenchSelect} from '../workbench-select.jsx';
import {previewWindow} from '../reader/report-reader.jsx';
import {IconFile, IconFolder, IconPackage, IconRefresh, IconSave, IconSpec} from '../icons.jsx';

import {Card,Note} from '../panels/card.jsx';

const {baseName, desktopBridge, errorMessage, joinPath, pickDirectory, pickFiles, resolveSpecSources, revealPath, writeSpec} = optionalBridge;

/** Design input files discovered by the native bridge. */
function InputFilePreview({entry, cwd, sessionId}) {
  const [preview, setPreview] = useState(null);
  const load = async () => {
    setPreview({status:'loading'});
    try {
      const result = await optionalBridge.readDesignInput(cwd, entry.relPath, sessionId);
      if (!result.ok) throw Error(result.message);
      const preview = result.value;
      const readWindow = async options => {
        const response = await optionalBridge.readDesignInput(cwd, entry.relPath, sessionId, options);
        if (!response.ok) throw Error(response.message);
        if (options.mode) return response.value;
        return response.value.rows ? response.value : previewWindow(response.value, options);
      };
      const review=async (request={})=>{
        const response=await optionalBridge.reviewDesignInput({sessionId,file:entry.relPath,absolutePath:preview.absolutePath,
          operation:request.operation??'inspect',changeId:request.changeId,hunkId:request.hunkId,includeText:request.includeText});
        if(!response.ok)throw Error(response.message??lz('文件审阅不可用','File review is unavailable'));
        return response.value;
      };
      setPreview({status:'ok', ...preview, readWindow, review});
    } catch (error) { setPreview({status:'error', error:errorMessage(error)}); }
  };
  const draft=entry.origin==='session-draft';
  const filePath=preview?.absolutePath ?? (draft ? null : joinPath(cwd,entry.relPath));
  return <DetailButton id={`input:spec:${entry.relPath}`} title={entry.relPath} className="eda-file-name eda-input-preview-trigger"
    trigger={<><span className="eda-input-file-label" title={entry.relPath}>{entry.name}</span>
      {draft && <span className="eda-meta-pill">{lz('会话草稿','Session draft')}</span>}</>} onOpen={() => void load()}
    footerActions={<button type="button" className="eda-btn eda-btn-outline" disabled={!filePath} onClick={() => void revealPath(filePath)}>{lz('定位文件','Reveal file')}</button>}
    sidebarPreview={preview?.status==='ok' ? {...preview,path:entry.relPath,kind:'code'} : null}>
    <p className="eda-input-preview-path">{filePath ?? entry.relPath}</p>
    {preview?.status==='loading' && <p role="status">{lz('正在读取…','Reading…')}</p>}
    {preview?.status==='error' && <p role="alert">{preview.error}</p>}
    {preview?.status==='ok' && <><DesignInputCode text={preview.text} fileName={entry.relPath} emptyLabel={lz('（空文件）','(empty file)')}/>{preview.truncated && <p>{lz('已截取预览','Preview truncated')}</p>}</>}
  </DetailButton>;
}

function DesignInputsPanel({designInputs, onRefresh}) {
  const entries = designInputs?.status === 'ok' && Array.isArray(designInputs.entries) ? designInputs.entries : [];
  const cwd = designInputs?.cwd || '';
  return (
    <div className="eda-stack eda-design-inputs" data-eda-design-inputs data-eda-design-inputs-status={designInputs?.status || 'unknown'}>
      <div className="eda-row eda-directory-row">
        <span className="eda-hint">{tr('wbpanel.field.projectDir', 'Project dir')}</span>
        <code className="eda-path is-truncated" title={cwd}>{cwd ? baseName(cwd) : tr('wbpanel.unknown.unbound', 'Not bound')}</code>
        <button type="button" className="eda-btn eda-btn-sm eda-btn-outline" disabled={!cwd} onClick={onRefresh}>
          <IconRefresh size={13} />{tr('wbpanel.action.rescan', 'Rescan')}
        </button>
      </div>
      {designInputs?.status === 'unsupported' && <p className="eda-hint">{tr('wbpanel.inputs.noBridge', 'The project file service is not ready. The file list is temporarily unavailable.')}</p>}
      {designInputs?.status === 'error' && <p className="eda-alert">{tr('wbpanel.error.readFailedFiles', 'Cannot read project files: ')}{designInputs.error || tr('wbpanel.unknown.error', 'Unknown error')}</p>}
      {designInputs?.status === 'ok' && entries.length === 0 && (
        <div className="eda-empty"><strong>{tr('wbpanel.inputs.empty', 'No recognizable design inputs')}</strong></div>
      )}
      {entries.length > 0 && (
        <ul tabIndex={0} className="eda-file-list">
          {entries.map(entry => (
            <li key={entry.relPath} className="eda-file-row">
              <span className="eda-file-icon"><IconFile size={13} /></span>
              <InputFilePreview key={`${cwd}/${entry.relPath}/${entry.origin??'project'}`} entry={entry} cwd={cwd} sessionId={designInputs.sessionId}/>
              <span className="eda-pill eda-pill-muted">{designInputKindLabel(entry.kind)}</span>
              {['declared','missing'].includes(entry.participation) && <span className={`eda-pill ${entry.participation==='missing'?'eda-pill-bad':'eda-pill-muted'}`}>{entry.participation==='declared' ? lz('清单引用','Filelist reference') : lz('缺失依赖','Missing dependency')}</span>}
              <span className="eda-file-meta">{fmtBytes(entry.bytes)}</span>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

function specFields() {
  return [
    ['name', tr('wbpanel.spec.name', 'Design name'), 'text', tr('wbpanel.spec.optional', 'Optional')],
    ['top', tr('wbpanel.field.top', 'Top module'), 'text', tr('wbpanel.spec.topPlaceholder', 'Required (e.g. dut)')],
    ['clock', tr('wbpanel.spec.clock', 'Clock name'), 'text', tr('wbpanel.spec.clockPlaceholder', 'clk')],
    ['periodNs', tr('wbpanel.field.periodNs', 'Target period (ns)'), 'number', tr('wbpanel.spec.periodPlaceholder', 'e.g. 5')],
    ['reset', tr('wbpanel.spec.reset', 'Reset signal'), 'text', ''],
    ['pdk', tr('wbpanel.spec.pdk', 'PDK'), 'platform', ''],
    ['testbench', tr('wbpanel.spec.testbench', 'Testbench path'), 'text', tr('wbpanel.spec.testbenchPlaceholder', 'Project-relative path')],
    ['maxAreaUm2', `${tr('wbpanel.field.maxAreaUm2', 'Area limit')} (${metricUnit('um2')})`, 'number', ''],
    ['maxPowerMw', tr('wbpanel.field.maxPowerMw', 'Power limit (mW)'), 'number', ''],
  ];
}

/** Spec Studio: write a machine-readable spec into the project for Spec→GDSII. */
export function SpecStudio({cwd, spec, task, designInputs, onPrepareTask, onRefresh, sessionId, constraints, actions}) {
  const bridge = desktopBridge();
  const requirement = requirementSummary(task);
  const confirmed = requirement?.confirmed ? requirement : null;
  const definition = task?.task?.requirements?.definition ?? task?.task?.definition;
  const confirmedSpec = confirmed ? {
    top: confirmed.top,
    clock: confirmed.clock,
    periodNs: confirmed.period,
    pdk: definition?.pdk,
    targets: {maxAreaUm2: confirmed.maxArea, maxPowerMw: definition?.limits?.max_power},
    testbench: confirmed.acceptance?.contract?.testbench,
    functionalSpec: confirmed.functionalSpec,
    interfaceSpec: confirmed.interfaceSpec,
  } : null;
  const sessionSpec = spec?.status === 'ok' ? spec.spec : confirmedSpec;
  const sessionSpecIdentity = spec?.status === 'ok' && spec.sha256 ? spec.sha256 : JSON.stringify(sessionSpec);
  const emptyForm = {name: '', top: '', clock: 'clk', periodNs: '', reset: '', pdk: DEFAULT_PDK, testbench: '', maxAreaUm2: '', maxPowerMw: '', sources: '', functionalSpec: '', interfaceSpec: '', acceptanceNotes: '', notes: ''};
  const fromSpec = value => {
    if (!value || typeof value !== 'object') return {...emptyForm};
    const toText = item => (typeof item === 'number' && Number.isFinite(item) ? String(item) : '');
    return {
      name: value.name || '',
      top: value.top || '',
      clock: value.clock || 'clk',
      periodNs: toText(value.periodNs),
      reset: value.reset || '',
      pdk: value.pdk || DEFAULT_PDK,
      testbench: value.testbench || '',
      maxAreaUm2: toText(value.targets?.maxAreaUm2),
      maxPowerMw: toText(value.targets?.maxPowerMw),
      sources: Array.isArray(value.sources) ? value.sources.join('\n') : '',
      functionalSpec: value.functionalSpec || '',
      interfaceSpec: value.interfaceSpec || '',
      acceptanceNotes: value.acceptanceNotes || '',
      notes: value.notes || '',
    };
  };
  const [form, setForm] = useState(() => fromSpec(sessionSpec));
  const [errors, setErrors] = useState({});
  const [note, setNote] = useState(null);
  const [busy, setBusy] = useState(false);
  const [directory, setDirectory] = useState(cwd || '');
  const [inputs, setInputs] = useState(designInputs);
  const [dirty, setDirty] = useState(false);
  const [pendingDirectory, setPendingDirectory] = useState(null);
  const [sourceCheck, setSourceCheck] = useState(null);
  const frozen = Boolean(confirmed && (!directory || directory === cwd));
  const storedSpec = spec?.status === 'ok' ? spec.spec : null;
  const view = frozen ? fromSpec({...storedSpec, ...Object.fromEntries(Object.entries(confirmedSpec).filter(([,value])=>value!=null)),
    targets:{...storedSpec?.targets,...Object.fromEntries(Object.entries(confirmedSpec.targets).filter(([,value])=>value!=null))}}) : form;
  const sourceSelectors = text => text.split('\n').map(line=>line.trim()).filter(Boolean);
  useEffect(() => {
    const selectors = sourceSelectors(view.sources);
    setSourceCheck(null);
    if (frozen || !directory || !selectors.length) return;
    let active = true;
    const timer = setTimeout(() => void resolveSpecSources(directory, selectors).then(result => {
      if (active) setSourceCheck(result);
    }).catch(() => { if (active) setSourceCheck({ok:false,code:'unreadable',entries:[]}); }), 260);
    return () => { active = false; clearTimeout(timer); };
  }, [directory, frozen, view.sources]);
  const directoryRequest = useRef(0);
  const draftKey = target => `eda-spec-draft:${sessionId || 'new'}:${target}`;
  const readDraft = target => { try { const value = JSON.parse(sessionStorage.getItem(draftKey(target)) || 'null'); return value && Object.keys(emptyForm).every(key => typeof value[key] === 'string') ? value : null; } catch { return null; } };
  useEffect(() => { if (dirty && directory) { try { sessionStorage.setItem(draftKey(directory), JSON.stringify(form)); } catch {} } }, [form, dirty, directory]);
  useEffect(() => { const saved = readDraft(cwd); if (saved) { setForm(saved); setDirty(true); } }, [cwd]);
  const loadedSpecRef = useRef(null);
  // Refresh the baseline when a saved file or the confirmed contract changes.
  // Keep local edits scoped to the current design directory.
  useEffect(() => {
    if (dirty || readDraft(directory || cwd) || !sessionSpec || (directory && directory !== cwd)) return;
    if (loadedSpecRef.current === sessionSpecIdentity) return;
    loadedSpecRef.current = sessionSpecIdentity;
    setForm(fromSpec(sessionSpec));
  }, [sessionSpecIdentity, directory, cwd, dirty]);
  useEffect(() => {
    setDirectory(cwd || '');
  }, [cwd]);
  // Session-level design inputs only describe the session project directory; when the
  // user picks another project in the studio, the local rescan result wins.
  useEffect(() => {
    if (!directory || directory === cwd) setInputs(designInputs);
  }, [designInputs, directory, cwd]);
  const rescan = useCallback(async target => {
    const dir = target || directory || cwd;
    if (!dir || typeof optionalBridge.listDesignInputs !== 'function') return;
    try {
      const listed = await optionalBridge.listDesignInputs(dir);
      setInputs(listed && listed.ok === true
        ? {status: 'ok', cwd: dir, entries: Array.isArray(listed.entries) ? listed.entries : []}
        : {status: 'error', cwd: dir, error: listed?.message || tr('wbpanel.inputs.readFailedShort', 'Cannot read project files')});
    } catch (error) {
      setInputs({status: 'error', cwd: dir, error: errorMessage(error)});
    }
  }, [directory, cwd]);
  const switchDirectory = async target => {
    const request = ++directoryRequest.current;
    setBusy(true);
    try {
      const read = await optionalBridge.readSpec(target);
      if (request !== directoryRequest.current) return;
      if (!read?.ok && read?.code !== 'not-found') throw Error(read?.message || lz('无法读取规格', 'Cannot read specification'));
      const draft = readDraft(target);
      setDirectory(target); setErrors({}); setNote(null);
      setForm(draft || fromSpec(read.ok ? read.spec : target === cwd ? confirmedSpec : null));
      setDirty(Boolean(draft));
      loadedSpecRef.current = read.sha256 || null;
      await rescan(target);
    } catch (error) { setNote({kind:'error', text:errorMessage(error)}); }
    finally { if (request === directoryRequest.current) setBusy(false); }
  };
  const chooseDirectory = async () => {
    try {
      const picked = await pickDirectory(tr('wbpanel.spec.pickDirTitle', 'Pick a chip design project directory'));
      if (picked && !picked.cancelled && Array.isArray(picked.paths) && picked.paths[0]) {
        const target = picked.paths[0];
        if (dirty && target !== directory) setPendingDirectory(target);
        else await switchDirectory(target);
      }
    } catch (error) {
      setNote({kind: 'error', text: errorMessage(error)});
    }
  };
  const update = key => event => { setDirty(true); setForm(current => ({...current, [key]: event.target.value})); };
  const chooseSources = async () => {
    try {
      const result = await pickFiles(lz('选择项目源文件或 .f 文件列表', 'Choose project sources or .f filelists'));
      if (result.cancelled) return;
      const root = directory.replaceAll('\\','/').replace(/\/+$/, '') + '/';
      const compare = text => /^[a-z]:|^\/\//i.test(root) ? text.toLowerCase() : text;
      const selected = result.paths.map(path=>path.replaceAll('\\','/'));
      if (selected.some(path=>!compare(path).startsWith(compare(root)))) throw Error(lz('请选择项目目录内的文件。','Choose files inside the project directory.'));
      setDirty(true);
      setForm(current=>({...current,sources:[...new Set([...sourceSelectors(current.sources),...selected.map(path=>path.slice(root.length))])].join('\n')}));
    } catch (error) { setNote({kind:'error',text:errorMessage(error)}); }
  };
  const numbered = value => {
    if (String(value).trim() === '') return null;
    const number = Number(value);
    return Number.isFinite(number) ? number : null;
  };
  const buildPayload = () => ({
    name: form.name.trim() || undefined,
    top: form.top.trim(),
    clock: form.clock.trim() || 'clk',
    periodNs: numbered(form.periodNs),
    reset: form.reset.trim() || null,
    pdk: form.pdk.trim() || null,
    sources: sourceSelectors(form.sources),
    testbench: form.testbench.trim() || null,
    targets: {
      ...(finite(numbered(form.maxAreaUm2)) ? {maxAreaUm2: numbered(form.maxAreaUm2)} : {}),
      ...(finite(numbered(form.maxPowerMw)) ? {maxPowerMw: numbered(form.maxPowerMw)} : {}),
    },
    functionalSpec: form.functionalSpec.trim(),
    interfaceSpec: form.interfaceSpec.trim() || undefined,
    acceptanceNotes: form.acceptanceNotes.trim() || undefined,
    notes: form.notes.trim() || undefined,
  });
  const validate = payload => {
    const next = {};
    try { payload.pdk=platformId(payload.pdk); }
    catch { next.pdk=lz('请选择支持的工艺。','Select a supported PDK.'); }
    if (!payload.top) next.top = tr('wbpanel.spec.errTop', 'Enter a top module name.');
    else if (!/^[A-Za-z_][A-Za-z0-9_$]{0,127}$/.test(payload.top)) next.top = tr('wbpanel.spec.errTopChars', 'Use letters, digits, underscore or $, and do not start with a digit.');
    if (!payload.functionalSpec) next.functionalSpec = tr('wbpanel.spec.errFunctional', 'Enter a verifiable functional spec.');
    if (form.periodNs !== '' && !(finite(payload.periodNs) && payload.periodNs > 0)) next.periodNs = tr('wbpanel.spec.errPeriod', 'Target period must be a positive number (ns).');
    if (form.maxAreaUm2 !== '' && !(finite(payload.targets.maxAreaUm2) && payload.targets.maxAreaUm2 > 0)) next.maxAreaUm2 = tr('wbpanel.spec.errMaxArea', 'Area limit must be a positive number.');
    if (form.maxPowerMw !== '' && !(finite(payload.targets.maxPowerMw) && payload.targets.maxPowerMw > 0)) next.maxPowerMw = tr('wbpanel.spec.errMaxPower', 'Power limit must be a positive number.');
    return next;
  };
  const save = async (andTask = false) => {
    if (frozen || busy) return {saved:false,reason:frozen?'frozen':'busy'};
    setNote(null);
    setErrors({});
    const target = directory || cwd;
    if (!target) {
      setNote({kind: 'error', text: tr('wbpanel.spec.noDir', 'No design directory bound yet.')});
      return {saved:false,reason:'no-directory'};
    }
    const payload = buildPayload();
    const localErrors = validate(payload);
    if (Object.keys(localErrors).length > 0) {
      setErrors(localErrors);
      return {saved:false,errors:localErrors};
    }
    if (typeof writeSpec !== 'function') {
      setNote({kind: 'error', text: tr('wbpanel.spec.noBridge', 'The project file service is not ready. The spec cannot be saved yet.')});
      return {saved:false,reason:'unavailable'};
    }
    setBusy(true);
    let savedPath;
    try {
      let resolvedSources=payload.sources;
      if (payload.sources.length) {
        const checked = await resolveSpecSources(target, payload.sources);
        setSourceCheck(checked);
        if (!checked?.ok) return {saved:false,sourceCheck:checked};
        resolvedSources=checked.files;
      }
      const result = await writeSpec(target, payload);
      if (!result || result.ok !== true) {
        setErrors(Object.fromEntries(Object.entries(result?.errors || {}).map(([key, value]) => [key.replace(/^targets\./, ''), value])));
        if (!result?.errors) setNote({kind: 'error', text: result?.message || tr('wbpanel.spec.writeFailed', 'Failed to write the spec file.')});
        return {saved:false,errors:result?.errors,message:result?.message};
      }
      savedPath=result.path;
      setDirty(false);
      try { sessionStorage.removeItem(draftKey(target)); } catch {}
      setNote({kind: 'done', text: `${tr('wbpanel.spec.saved', 'Saved')} ${result.path} (${fmtBytes(result.bytes)})`});
      if (target === (cwd || '')) {
        await onRefresh?.();
      } else {
        void rescan(target);
      }
      if (andTask && result.path) await onPrepareTask?.({...payload,sources:resolvedSources}, result.path, target);
      return {saved:true,path:result.path,prepared:!!(andTask && result.path && onPrepareTask)};
    } catch (error) {
      const message=errorMessage(error);
      setNote({kind: 'error', text:message});
      return savedPath ? {saved:true,path:savedPath,prepared:false,message} : {saved:false,message};
    } finally {
      setBusy(false);
    }
  };
  useEffect(()=>{
    if(!actions)return;
    actions.current=async args=>{
      if(args.action==='spec-state')return {directory,frozen,dirty,fields:view};
      if(args.action==='spec-save')return save(args.prepare===true);
      if(!directory || frozen || busy)throw Error(lz('当前规格不可编辑','The current specification is read-only'));
      if(args.action==='spec-edit'){
        setDirty(true);
        setForm(current=>({...current,...args.fields}));
        return {fields:{...form,...args.fields}};
      }
      const checked=await resolveSpecSources(directory,args.sources);
      setDirty(true);
      setForm(current=>({...current,sources:args.sources.join('\n')}));
      setSourceCheck(checked);
      return checked;
    };
    return ()=>{actions.current=null;};
  });
  const specField = ([key, label, type, placeholder]) => (
    <label key={key} className="eda-field">
      <span>{label}</span>
      {type==='platform' ? (() => {
        let selection=view.pdk;
        try {selection=platformId(selection);} catch {}
        return <>
          {frozen ? <input className="eda-input" data-eda-spec-field={key} aria-label={label} value={PDK_PLATFORMS[selection]?.label || selection} readOnly/> : <WorkbenchSelect id="specPdk" label={label} value={selection} placeholder={selection}
            options={Object.entries(PDK_PLATFORMS).map(([id,item])=>({id,label:item.label}))}
            onChange={value=>update(key)({target:{value}})}/>}
        </>;
      })() : <input
        className={`eda-input${['top','clock','reset','testbench'].includes(key) ? ' eda-mono' : ''}`}
        type={type}
        step={type === 'number' ? 'any' : undefined}
        data-eda-spec-field={key}
        value={view[key]}
        readOnly={frozen}
        placeholder={placeholder}
        onChange={update(key)}
        spellCheck={false}
      />}
      {errors[key] && <em className="eda-hint" style={{color: 'var(--eda-bad-text)', fontStyle: 'normal'}}>{errors[key]}</em>}
    </label>
  );
  if (!cwd && !directory) {
    return (
      <Card title={tr('wbpanel.spec.workbenchTitle', 'Spec studio')} icon={IconSpec}>
        <div className="eda-empty">
          <strong>{tr('wbpanel.spec.noDirTitle', 'No design directory bound')}</strong>
          {bridge?.pickDirectory && <button type="button" className="eda-btn eda-btn-sm eda-btn-outline" data-eda-spec-action="choose-directory" onClick={() => void chooseDirectory()}>{tr('wbpanel.spec.chooseDir', 'Choose design directory')}</button>}
        </div>
      </Card>
    );
  }
  return (
    <div className="eda-grid eda-grid-2" data-eda-spec-studio>
      {pendingDirectory && <Modal open title={lz('规格有未保存的修改', 'Unsaved specification changes')} onClose={() => setPendingDirectory(null)}>
        <p>{lz('当前草稿已按目录保存在本次窗口中，切换回来可以继续编辑。', 'The draft is stored for this directory in this window. Return to continue editing.')}</p>
        <div className="eda-row eda-draft-actions"><Button data-modal-autofocus variant="primary" onClick={() => setPendingDirectory(null)}>{lz('继续编辑', 'Keep editing')}</Button><Button onClick={() => { const target=pendingDirectory; setPendingDirectory(null); void switchDirectory(target); }}>{lz('保留草稿并切换', 'Keep draft and switch')}</Button><Button className="eda-discard-draft" onClick={() => { const target=pendingDirectory; try { sessionStorage.removeItem(draftKey(directory)); } catch {} setPendingDirectory(null); setDirty(false); void switchDirectory(target); }}>{lz('放弃草稿并切换', 'Discard draft and switch')}</Button></div>
      </Modal>}
      <Card
        title={tr('wbpanel.spec.title', 'Design spec')}
        icon={IconSpec}
        className="eda-stack eda-spec-form"
        data-eda-confirmed-spec={frozen ? '' : undefined}
        extra={frozen ? <span className="eda-pill eda-pill-good">{lz('已冻结','Frozen')}</span> : null}
      >
        <div className="eda-row eda-directory-row eda-spec-directory">
          <span className="eda-hint">{tr('wbpanel.spec.designDir', 'Design directory')}</span>
          <span className="eda-path is-truncated" title={directory}>{directory || tr('wbpanel.unknown.notSelected', 'Not selected')}</span>
          {bridge?.pickDirectory && <button type="button" className="eda-btn eda-btn-sm eda-btn-outline" data-eda-spec-action="choose-directory" disabled={busy} onClick={() => void chooseDirectory()}>
            <IconFolder size={13} />{tr('wbpanel.action.changeDir', 'Change directory')}
          </button>}
        </div>
        <div className="eda-grid eda-grid-3">
          {specFields().map(specField)}
        </div>
        <div className="eda-field">
          <span className="eda-row">
            <label htmlFor="eda-spec-sources">{lz('源文件','Source files')}</label>
            <span className="eda-spacer"/>
            {!frozen && bridge?.pickFiles && <button type="button" className="eda-btn eda-btn-sm eda-btn-outline" data-eda-spec-action="choose-sources" onClick={()=>void chooseSources()} disabled={busy}><IconFolder size={13}/>{lz('选择文件','Choose files')}</button>}
          </span>
          <textarea id="eda-spec-sources" className="eda-textarea eda-mono" rows={3} data-eda-spec-field="sources" value={view.sources} readOnly={frozen}
            onChange={update('sources')} placeholder={'rtl/**/*.sv\nrtl/sources.f'} spellCheck={false}/>
          {!frozen && <small className="eda-hint">{lz('每行一个项目路径、glob 或 .f 文件列表。','One project path, glob, or .f filelist per line.')}</small>}
          {!frozen && sourceSelectors(view.sources).length > 0 && <div role="status" data-eda-source-validation>
            {!sourceCheck ? lz('正在检查文件…','Checking files…') : sourceCheck.ok ? lz(`已找到 ${sourceCheck.files.length} 个文件`, `Found ${sourceCheck.files.length} files`)
              : <ul>{(sourceCheck.entries || []).filter(entry=>entry.code).map(({input,code})=><li key={input}><code>{input}</code> <span className="eda-meta-pill">{{'outside':lz('超出项目目录','Outside the project'),'missing':lz('文件不存在','File not found'),'no-match':lz('没有匹配项','No matching files'),cycle:lz('文件列表循环引用','Cyclic filelist'),limit:lz('超过扫描上限','Scan limit reached'),filelist:lz('文件列表选项不受支持','Unsupported filelist option')}[code] || lz('无法读取','Unreadable')}</span></li>)}</ul>}
            {sourceCheck && !sourceCheck.ok && !sourceCheck.entries?.length && lz('无法检查源文件列表。','Could not check the source list.')}
          </div>}
        </div>
        <label className="eda-field">
          <span>{tr('wbpanel.spec.functional', 'Functional spec')}</span>
          <textarea className="eda-textarea" rows={4} data-eda-spec-field="functionalSpec" value={view.functionalSpec} readOnly={frozen} onChange={update('functionalSpec')} placeholder={tr('wbpanel.spec.functionalPlaceholder', 'Describe behavior, interface timing, reset, and edge cases.')} />
          {errors.functionalSpec && <em className="eda-hint" style={{color: 'var(--eda-bad-text)', fontStyle: 'normal'}}>{errors.functionalSpec}</em>}
        </label>
        <label className="eda-field">
          <span>{tr('wbpanel.spec.interface', 'Interface spec')}</span>
          <textarea className="eda-textarea" rows={2} data-eda-spec-field="interfaceSpec" value={view.interfaceSpec} readOnly={frozen} onChange={update('interfaceSpec')} placeholder={tr('wbpanel.spec.interfacePlaceholder', 'Port direction, width, and protocol.')} />
        </label>
        <label className="eda-field">
          <span>{tr('wbpanel.spec.acceptanceNotes', 'Acceptance notes')}</span>
          <textarea className="eda-textarea" rows={2} data-eda-spec-field="acceptanceNotes" value={view.acceptanceNotes} readOnly={frozen} onChange={update('acceptanceNotes')} placeholder={tr('wbpanel.spec.acceptancePlaceholder', 'Only with a real fixed test or reference model.')} />
        </label>
        {!frozen && <div className="eda-row">
          <button type="button" className="eda-btn eda-btn-outline" data-eda-spec-action="save" disabled={busy} onClick={() => void save(false)}>
            <IconSave size={14} />{busy ? tr('wbpanel.action.saving', 'Saving…') : tr('wbpanel.action.saveSpec', 'Save spec')}
          </button>
          <button type="button" className="eda-btn eda-btn-primary" data-eda-spec-action="save-task" disabled={busy} onClick={() => void save(true)}>
            {tr('wbpanel.action.saveAndTask', 'Save and create Spec→GDSII task')}
          </button>
        </div>}
        {note && <Note note={note} />}
      </Card>
      <div className="eda-stack eda-spec-aside">
        <Card title={tr('wbpanel.spec.designInputs', 'Design inputs')} icon={IconPackage} className="eda-spec-inputs-card">
          <DesignInputsPanel designInputs={directory === cwd ? designInputs : inputs} onRefresh={directory === cwd ? onRefresh : () => void rescan()} />
        </Card>
        {constraints?.(directory === cwd ? designInputs : inputs, directory === cwd)}
      </div>
    </div>
  );
}

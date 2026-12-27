import React, {useEffect, useState} from 'react';
import {Button, Input} from '@deepseek-ai/dsh-client-ui-primitives';
import {clearCache, environmentCheck, errorMessage, runtimeStatus} from '../bridge.js';
import {lz} from '../i18n.js';

function Choice({label, value, items, onChange, disabled}) {
  return <label className="eda-setting-row">
    <span className="eda-setting-copy">{label}</span>
    <select className="eda-input" value={value} disabled={disabled} onChange={e=>onChange(e.target.value)}>
      {items.map(([id,text])=><option key={id} value={id}>{text}</option>)}
    </select>
  </label>;
}

export function RuntimeSettings({value, onChange, disabled}) {
  const [status, setStatus] = useState(null);
  const [busy, setBusy] = useState(true);
  const [note, setNote] = useState('');
  const [error, setError] = useState('');
  async function run(action) {
    setBusy(true);
    setError('');
    setNote('');
    try {
      if (action === 'clear') {
        const {bytesBefore, bytesAfter} = await clearCache();
        setNote(lz('已清理界面缓存 ', 'Cleared UI cache · ') + (Math.max(0,bytesBefore-bytesAfter)/1048576).toFixed(1) + ' MiB');
      } else if (action === 'doctor') {
        const {report} = await environmentCheck('run');
        const {pass, warn, fail} = report.counts;
        setNote(lz(`自检通过 ${pass} 项，警告 ${warn} 项，失败 ${fail} 项`,`Checks · ${pass} passed, ${warn} warnings, ${fail} failed`));
      } else {
        setStatus(await runtimeStatus());
      }
    } catch (e) { setError(errorMessage(e)); }
    finally { setBusy(false); }
  }
  useEffect(()=>{ void run('check'); }, []);
  const docker = status?.docker;
  const source = status?.source === 'build' ? lz('本地构建','Local build')
    : status?.source === 'pull' ? 'Docker Hub' : lz('外部配置','External manifest');
  const state = !status ? (error || lz('检查中…','Checking…')) : !docker ? lz('Docker 不可用','Docker unavailable')
    : !status.available ? lz('镜像缺失或平台不符', 'Image missing or incompatible') : lz('已就绪','Ready');
  const auto = lz('自动','Automatic');
  return <>
    <div className="eda-setting-row is-stacked" data-eda-runtime>
      <div className="eda-setting-copy">
        <label htmlFor="eda-setting-docker">{lz('本地工具环境','Local tool environment')} · {state}</label>
        {docker && <p>{status.arch} · {status.cores} CPU · {status.memoryGiB} GiB</p>}
      </div>
      <Input id="eda-setting-docker" className="eda-setting-input" type="text" value={`Docker · ${status?.platform || 'linux/amd64'}`} readOnly />
      {status?.id && <details className="eda-setting-copy">
        <summary>ChipGO Toolchain {status.version} · {source}</summary>
        <div>ID · <code>{status.id}</code></div>
        {status.registryDigest && <div>Docker Hub · <code>{status.registryDigest}</code></div>}
      </details>}
      <div className="eda-setting-actions">
        {[['check',lz('快速检查','Quick check')],['doctor',lz('完整自检','Full check')],['clear',lz('清理界面缓存','Clear UI cache')]].map(([key,text])=>
          <Button key={key} variant="toolbar" className="eda-setting-launch" data-runtime-action={key} disabled={busy || disabled} onClick={()=>void run(key)}>{text}</Button>)}
      </div>
      {note && <p role="status">{note}</p>}
      {status && error && <p role="alert">{error}</p>}
    </div>
    {status?.canSwitch && <Choice label={lz('下次启动时','On next launch')} disabled={disabled}
      value={value.next || ''} onChange={next=>onChange({next:next || null})}
      items={[[ '',lz('复用已验证镜像','Reuse verified image')],['pull',lz('从 Docker Hub 拉取','Pull from Docker Hub')],['build',lz('本地重新构建','Rebuild locally')]]}/>}
    <Choice label={lz('并行任务上限','Max parallel jobs')} value={value.jobs} disabled={disabled}
      items={[[0,auto],...[1,2,3,4,5,6,7,8].map(n=>[n,n])]} onChange={jobs=>onChange({jobs:Number(jobs)})}/>
    <Choice label={lz('为系统预留内存','Memory reserved for system')} value={value.reserve} disabled={disabled}
      items={[[0,auto],...[1,2,4,8].map(n=>[n*1024,n+' GiB'])]} onChange={reserve=>onChange({reserve:Number(reserve)})}/>
    <p className="eda-hint">{lz('保存后，在当前任务结束时重启应用。仅在新镜像自检通过后切换。','Save and restart the app when jobs finish. A new image is activated only after its checks pass.')}</p>
  </>;
}

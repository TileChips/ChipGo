import React, {useState, useSyncExternalStore} from 'react';
import {getAppearance, subscribeAppearance, setAppearance} from './appearance.js';
import {lz} from './i18n.js';
import {densities} from '../../../../desktop/src/appearance.cjs';
import {IconCheck} from './icons.jsx';

const densityLabels = {
  comfortable: ['舒适','Comfortable'], standard: ['标准','Standard'], compact: ['紧凑','Compact'],
};
const colorPresets = [
  ['glacier', '冰川蓝', 'Glacier'], ['jade', '翡翠绿', 'Jade'],
  ['amber', '琥珀金', 'Amber'], ['iris', '雾紫', 'Iris'],
];
export function AppearanceSettings() {
  const state = useSyncExternalStore(subscribeAppearance, getAppearance);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState(false);
  const classic = state.theme === 'classic';
  const change = async patch => {
    setPending(true); setError(false);
    try {await setAppearance(patch);} catch {setError(true);} finally {setPending(false);}
  };
  return <section className="eda-appearance-settings" data-eda-appearance-settings aria-labelledby="eda-appearance-title">
    <h3 id="eda-appearance-title">{lz('界面材质', 'Interface material')}</h3>
    <div className="eda-theme-presets" role="group" aria-label={lz('界面材质', 'Interface material')}>
      {[['glass','玻璃','Glass'],['classic','经典','Classic']].map(([id, zh, en]) => {
        const selected = classic === (id === 'classic');
        return <button type="button" key={id} className="eda-theme-preset" data-eda-theme={id}
        aria-pressed={selected} disabled={pending || !state.ready} onClick={() => void change({theme:id==='classic'?'classic':state.glassAccent})}>
        <span className="eda-theme-sample" aria-hidden="true"><span className="eda-theme-mini-sidebar"/><span className="eda-theme-mini-panel"><i/></span></span>
        <span className="eda-theme-name">{lz(zh, en)}<span className="eda-theme-check">{selected && <IconCheck size={14}/>}</span></span>
      </button>;})}
    </div>
    {!classic && <fieldset className="eda-accent-options">
      <legend>{lz('全局配色','App color preset')}</legend>
      {colorPresets.map(([id, zh, en]) => <button type="button" key={id} className="eda-accent-option" data-eda-accent={id}
        aria-pressed={state.theme===id} disabled={pending || !state.ready} onClick={() => void change({theme:id})}>
        <span className="eda-accent-swatch" aria-hidden="true">{state.theme===id && <IconCheck size={12}/>}</span>{lz(zh,en)}
      </button>)}
    </fieldset>}
    <div className="eda-density-setting">
      <label htmlFor="eda-density">{lz('信息密度','Information density')}</label>
      <select className="eda-input" id="eda-density" value={state.density} disabled={pending || !state.ready}
        onChange={event => void change({density:event.target.value})}>
        {densities.map(id => <option key={id} value={id}>{lz(...densityLabels[id])}</option>)}
      </select>
    </div>
    <div className="eda-appearance-options">
      <label><input type="checkbox" checked={state.reduceTransparency} disabled={pending || !state.ready}
        onChange={event => void change({reduceTransparency: event.target.checked})}/>{lz('减少透明效果', 'Reduce transparency')}</label>
      <span className="eda-action-preview" aria-hidden="true">
        <span className="eda-btn eda-btn-primary">{lz('按钮预览', 'Button preview')}</span>
      </span>
    </div>
    {error && <p role="alert">{lz('主题保存失败，请重试。', 'Could not save the theme. Please try again.')}</p>}
  </section>;
}

import {loadSettings, saveSettings} from './bridge.js';
import {chooseModules, panelCatalog} from './module-choice.mjs';
import {accentThemes, themes, defaultTheme, densities, defaultDensity} from '../../../../desktop/src/appearance.cjs';

const listeners = new Set();
let enabledPanels = chooseModules(panelCatalog, []);
export const getEnabledPanels = () => enabledPanels;
let state = {density:defaultDensity, theme: defaultTheme, glassAccent: defaultTheme, surfaceStyle:'glass', reduceTransparency: false, ready: false};
let queue = Promise.resolve();
let themeService;
let bootScheme;
export const getAppearance = () => state;
export const subscribeAppearance = listener => {listeners.add(listener); return () => listeners.delete(listener);};
function adopt(settings) {
  enabledPanels = chooseModules(panelCatalog, settings?.['chipgo.ui']?.disabledPanels);
  const theme = themes.includes(settings?.appearanceTheme) ? settings.appearanceTheme : defaultTheme;
  const glassAccent = theme !== 'classic' ? theme : accentThemes.includes(settings?.appearanceGlassAccent) ? settings.appearanceGlassAccent : state.glassAccent;
  const density = densities.includes(settings?.appearanceDensity) ? settings.appearanceDensity : defaultDensity;
  state = {...state, density, theme, glassAccent, surfaceStyle:theme==='classic'?'classic':'glass',
    reduceTransparency: settings?.reduceTransparency === true, ready: true};
  bootScheme = settings?.appearanceColorScheme;
  document.body.dataset.edaAppearance = state.theme;
  document.body.dataset.edaDensity = state.density;
  document.body.toggleAttribute('data-eda-reduce-transparency', state.reduceTransparency);
  for (const listener of listeners) listener();
}

// Both the settings buttons and the built-in API use this serialized write path.
// Preferences live in the desktop profile, independent of the Host's HTTP port.
export function setAppearance(patch) {
  if (patch.density !== undefined && !densities.includes(patch.density)) return Promise.reject(Error('Unknown interface density'));
  if (patch.theme !== undefined && !themes.includes(patch.theme)) return Promise.reject(Error('Unknown appearance theme'));
  if (patch.reduceTransparency !== undefined && typeof patch.reduceTransparency !== 'boolean') return Promise.reject(Error('Expected a boolean'));
  if (patch.colorScheme !== undefined && !['light', 'dark', 'system'].includes(patch.colorScheme)) return Promise.reject(Error('Unknown color scheme'));
  const write = async () => {
    const incoming = {};
    if (patch.density !== undefined) incoming.appearanceDensity = patch.density;
    if (patch.theme !== undefined) incoming.appearanceTheme = patch.theme;
    if (patch.reduceTransparency !== undefined) incoming.reduceTransparency = patch.reduceTransparency;
    if (Object.keys(incoming).length) {
      const result = await saveSettings(incoming);
      if (!result?.ok) throw Error('Appearance preference could not be saved');
      adopt(result.settings);
    }
    if (patch.colorScheme) themeService.setTheme(patch.colorScheme);
    return {...state, colorScheme: themeService?.getTheme().active.colorScheme};
  };
  const result = queue.then(write);
  queue = result.catch(() => {});
  return result;
}

export function installAppearance(ctx) {
  themeService = ctx.theme;
  // This is a material layer. The official light/dark/system preference is retained.
  document.body.dataset.edaAppearance = state.theme;
  document.body.dataset.edaDensity = state.density;
  let alive = true;
  const syncBootScheme = snapshot => {
    const preference = snapshot.preference;
    if (alive && ['light','dark','system'].includes(preference) && bootScheme !== preference) {
      bootScheme = preference;
      void saveSettings({appearanceColorScheme: preference}).catch(() => {});
    }
  };
  const offTheme = ctx.on('theme/change', syncBootScheme);
  const saved = event => adopt(event.detail);
  window.addEventListener('eda-settings-saved', saved);
  queue = loadSettings().then(result => {
    if (alive && result?.ok) {adopt(result.settings); syncBootScheme(themeService.getTheme());}
  }).catch(() => {if (alive) adopt({});});
  return () => {
    alive = false;
    offTheme();
    window.removeEventListener('eda-settings-saved', saved);
    delete document.body.dataset.edaAppearance;
    delete document.body.dataset.edaDensity;
    document.body.removeAttribute('data-eda-reduce-transparency');
  };
}

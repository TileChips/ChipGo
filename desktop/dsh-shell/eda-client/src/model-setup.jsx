import {loadSettings} from './bridge.js';

// Reuse the native settings shell for both first-run onboarding and manual access.
export function createModelSetup(ctx) {
  let readiness = 'waiting';
  let revision = 0;
  let finishInitialCheck;
  const initialCheck = new Promise(resolve => { finishInitialCheck = resolve; });

  function settingsShell() {
    const entry = ctx.slots.entriesOfSlot('sidebar.settings')[0];
    return entry && ctx.slots.hostFace().storeOf(entry);
  }

  function snapshot() {
    const state = settingsShell()?.getSnapshot();
    return {open: state?.open === true && state.activeId === 'models', readiness};
  }

  function open() {
    const shell = settingsShell();
    if (!shell?.actions.openSection) throw Error('Model settings are unavailable');
    revision++;
    shell.actions.openSection('models');
    return snapshot();
  }

  function close() {
    revision++;
    if (snapshot().open) settingsShell().actions.close();
    return snapshot();
  }

  function start(models) {
    let active = true;
    const request = revision;
    const openModels = () => open();
    const defer = () => close();
    const plugins = () => {
      settingsShell()?.actions.close();
      ctx.layout.selectPanel('plugins');
    };
    window.addEventListener('chipgo-open-models', openModels);
    window.addEventListener('chipgo-defer-model', defer);
    window.addEventListener('chipgo-open-plugins', plugins);
    const stopWatching = settingsShell()?.subscribe(() => {
      if (!snapshot().open) document.body.removeAttribute('data-cm-first-model');
    });
    async function promptIfNeeded() {
      readiness = 'checking';
      try {
        const info = await loadSettings();
        if (!active) return;
        if (!info?.ok) { readiness = 'unavailable'; return; }
        if (info.settings.keySource !== 'none') { readiness = 'configured'; return; }
        const catalog = await models.catalog();
        if (!active) return;
        if (!catalog.ok) { readiness = 'unavailable'; return; }
        const available = catalog.value.groups.some(group => group.models.length > 0);
        readiness = available ? 'configured' : 'unconfigured';
        if (!available && request === revision && !settingsShell()?.getSnapshot().open) {
          document.body.setAttribute('data-cm-first-model','');
          open();
        }
      } catch {
        if (active) readiness = 'unavailable';
      } finally {
        if (active) finishInitialCheck();
      }
    }
    const overlay = document.getElementById('eda-boot-overlay');
    const observer = overlay?.parentNode ? new MutationObserver(() => {
      if (overlay.isConnected) return;
      observer.disconnect();
      void promptIfNeeded();
    }) : null;
    if (observer) observer.observe(overlay.parentNode, {childList:true});
    else void promptIfNeeded();
    return () => {
      active = false;
      observer?.disconnect();
      stopWatching?.();
      document.body.removeAttribute('data-cm-first-model');
      window.removeEventListener('chipgo-open-models', openModels);
      window.removeEventListener('chipgo-defer-model', defer);
      window.removeEventListener('chipgo-open-plugins', plugins);
    };
  }

  return {start, snapshot, open, close, initialCheck};
}

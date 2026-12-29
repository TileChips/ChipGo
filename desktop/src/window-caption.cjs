const {installCaptionMenu} = require('./window-caption-menu.cjs');
const {renderBrandMark} = require('../assets/brand-mark.cjs');

// This strip occupies only the platform's draggable title area. The OS owns the
// caption buttons, snap menu, system menu and non-client hit testing.
function installWindowCaption(appearance, onFullscreen, invokeMenu) {
  const overlay = navigator.windowControlsOverlay;
  if (!overlay || !document.body || document.getElementById('chipgo-caption')) return;
  const root = document.documentElement;
  const bar = document.createElement('header');
  bar.id = 'chipgo-caption';
  bar.setAttribute('aria-label','ChipGO');
  bar.toggleAttribute('data-boot-dark',Boolean(appearance.dark));
  const mark = document.createElement('img');
  mark.src = 'data:image/svg+xml,' + encodeURIComponent(renderBrandMark());
  mark.alt = '';
  mark.draggable = false;
  bar.append(mark);
  const css = document.createElement('style');
  css.textContent = `
    #chipgo-caption { display:none }
    html[data-chipgo-caption] { --caption-height: env(titlebar-area-height, 36px) }
    html[data-chipgo-caption] body > #root { box-sizing:border-box; padding-top:var(--caption-height) }
    /* Preserve the splash center across documents while keeping the title bar interactive. */
    html[data-chipgo-caption] #eda-boot-overlay { z-index:2147483646 !important }
    html[data-chipgo-caption] #chipgo-caption {
      --paper:var(--cm-solid,#f3f6fa); --ink:var(--cm-ink,#192b3b);
      position:fixed; z-index:2147483647; inset:0 0 auto; box-sizing:border-box;
      height:var(--caption-height); display:flex; align-items:center; gap:7px;
      padding-inline-start:max(14px,env(titlebar-area-x,0px)); overflow:hidden;
      background:linear-gradient(104deg,color-mix(in srgb,var(--cm-tint,#c5dbed) 42%,var(--paper)),
        var(--paper) 53%,color-mix(in srgb,var(--cm-companion,#d6daec) 31%,var(--paper)));
      box-shadow:inset 0 -1px var(--cm-line,rgba(80,103,125,.20));
      color:var(--ink); -webkit-app-region:drag; user-select:none;
    }
    html[data-chipgo-caption] :is(body[data-ds-dark-theme],body:not([data-eda-appearance])) #chipgo-caption[data-boot-dark],
    html[data-chipgo-caption] body[data-ds-dark-theme] #chipgo-caption {
      --paper:var(--cm-solid,#19232e); --ink:var(--cm-ink,#e4ebf3);
    }
    html[data-chipgo-caption] body:is([data-eda-appearance="classic"],[data-eda-reduce-transparency]) #chipgo-caption { background:var(--paper) }
    #chipgo-caption img { width:19px; height:19px; pointer-events:none }
    .cm-caption-menu { display:flex; align-items:center; gap:2px; -webkit-app-region:no-drag }
    .cm-caption-menu button, #chipgo-caption-menu button {
      color:inherit; border:0; background:transparent; font:inherit; border-radius:var(--eda-radius-sm,7px);
      cursor:pointer;
    }
    .cm-caption-menu button { height:26px; padding-inline:8px }
    .cm-caption-menu button[data-command] { width:26px; padding:0; display:grid; place-items:center }
    .cm-caption-menu button[data-command="forward"] { margin-inline-end:6px }
    .cm-caption-menu button:disabled, #chipgo-caption-menu button:disabled { opacity:.38; cursor:default }
    .cm-caption-menu svg { width:16px; height:16px; fill:none; stroke:currentColor; stroke-width:1.5; stroke-linecap:round; stroke-linejoin:round }
    #chipgo-caption, #chipgo-caption-menu, .cm-caption-notice { font:500 13px/1.35 var(--eda-font-sans,system-ui,sans-serif) }
    #chipgo-caption-menu, .cm-caption-notice {
      position:fixed; inset-block-start:calc(var(--caption-height) + 4px); z-index:2147483647;
      padding:5px; color:var(--cm-ink,var(--eda-text,CanvasText)); background:var(--cm-solid,var(--eda-surface,Canvas));
      border:1px solid var(--cm-line,var(--eda-border,ButtonBorder)); border-radius:var(--eda-radius,10px);
      box-shadow:var(--cm-popup-shadow,0 8px 24px rgba(27,42,58,.16));
      -webkit-app-region:no-drag;
    }
    .cm-caption-notice { inset-inline-start:12px; padding:8px 12px }
    html:not([data-chipgo-caption]) :is(#chipgo-caption-menu,.cm-caption-notice) { display:none }
    #chipgo-caption-menu button { width:100%; min-width:172px; display:flex; gap:24px;
      justify-content:space-between; text-align:start; padding:7px 10px }
    #chipgo-caption-menu button kbd { font:inherit; font-size:11px; opacity:.72; align-self:center }
    .cm-caption-menu button:not(:disabled):hover, .cm-caption-menu button[aria-expanded="true"],
    #chipgo-caption-menu button:not(:disabled):hover { background:var(--cm-hover,var(--eda-accent-soft,Highlight)) }
    :is(.cm-caption-menu,#chipgo-caption-menu) button:focus-visible { outline:2px solid var(--cm-accent,Highlight); outline-offset:-2px }
    @media (forced-colors:active) { html[data-chipgo-caption] #chipgo-caption { color:CanvasText; background:Canvas; border-bottom:1px solid CanvasText } }
  `;
  document.head.append(css);
  document.body.append(bar);
  installCaptionMenu(bar,invokeMenu);
  let fullScreen = appearance.fullScreen;
  const synchronize = () => root.toggleAttribute('data-chipgo-caption',overlay.visible && !fullScreen && !document.fullscreenElement);
  onFullscreen(value => { fullScreen = value; synchronize(); });
  document.addEventListener('fullscreenchange',synchronize);
  overlay.addEventListener('geometrychange',synchronize);
  synchronize();
}

module.exports = {installWindowCaption};

'use strict';

const {renderBrandMark, renderWordmark} = require('../assets/brand-mark.cjs');
const fontStack = require('./font-stack.cjs');
const {stages} = require('../../plugins/dsh/shared/startup-stages.cjs');
const BRAND_MARK = 'data:image/svg+xml,' + encodeURIComponent(renderBrandMark());
const wordmarkUrl = appearance => 'data:image/svg+xml,' + encodeURIComponent(renderWordmark(appearance?.dark === true));

// ChipGO startup loading surface (progress bar + full-screen boot overlay).
//
// main.cjs boots the window in two stages: it loads `startup.html` while the DSH Host
// starts, then navigates to the official Host UI, whose own loading screen would
// otherwise flash between the two. This module owns the DOM half of the single,
// continuous EDA loading experience. Every function returns a self-contained IIFE
// source string for `webContents.executeJavaScript`, so the caller never imports DOM
// helpers:
//
//   startupProgressScript(45) -> move the splash bar (#eda-progress-bar)
//   bootOverlayScript()       -> install the opaque brand overlay (#eda-boot-overlay)
//   overlayProgressScript(88) -> move the overlay bar (#eda-boot-progress-bar)
//   removeOverlayScript()     -> fade the overlay out, restore page scrolling
//
// HIDE_OFFICIAL_LOADING_CSS is a belt-and-braces stylesheet for the official Harness
// boot splash (its root element carries the stable `data-dsh-boot` marker). The opaque
// overlay covers that screen even when the stylesheet is not installed.
//
// The generated scripts never reference module state, so the same strings can be
// evaluated in the splash page (file://) and in the Host page (http://127.0.0.1).

/** Accessible progress name in the current app language. */
const COPY = {
  zh: '启动进度',
  en: 'Startup progress',
  layers: {zh:'正在下载镜像分层', en:'Downloading image layers'},
  download: {zh:'下载', en:'Download'},
};

// Image bytes describe only the layers Docker has announced. Keep their
// progress separate from the checkpoint for the entire application launch.
function localizeDownload(node, english, copy) {
  const lang = english ? 'en' : 'zh';
  const title = copy.layers[lang];
  const value = node.getAttribute('data-' + lang);
  const percent = node.getAttribute('aria-valuenow');
  const text = value ? copy.download[lang] + ' ' + (percent === null ? '' : percent + '% · ') + value : title;
  node.setAttribute('aria-label', title);
  node.setAttribute('aria-valuetext', text);
  if (node.textContent !== text) node.textContent = text;
}

// The Host can finish loading the language preference after the overlay
// has been painted. Update the visible caption and its accessible equivalent
// together, without replacing the wafer or restarting the progress animation.
function syncBootLanguage(doc) {
  const meter = doc.getElementById('eda-boot-progress');
  if (!meter) return;
  const english = doc.documentElement.lang.toLowerCase().startsWith('en');
  meter.setAttribute('aria-label', english ? COPY.en : COPY.zh);
  const download = doc.getElementById('eda-boot-download');
  if (download && !download.hidden) localizeDownload(download, english, COPY);
  const label = doc.getElementById('eda-boot-stage');
  const key = label?.getAttribute('data-stage');
  if (!key || !Object.hasOwn(stages, key)) return;
  const message = english ? stages[key].text : stages[key].zh;
  label.parentNode.setAttribute('lang', english ? 'en' : 'zh-CN');
  label.textContent = message;
  meter.setAttribute('aria-valuetext', message + ', ' + meter.getAttribute('aria-valuenow') + '%');
}

const PROGRESS_MIN = 0;
const PROGRESS_MAX = 100;

/**
 * Clamp a caller supplied progress value to a whole percentage in [0, 100].
 * Non-numeric input collapses to 0 so a bad call can never produce `width: NaN%`.
 *
 * @param {number|string|undefined} percent - requested progress.
 * @returns {number} safe percentage.
 */
function clampPercent(percent) {
  const value = Number(percent);
  if (!Number.isFinite(value)) return PROGRESS_MIN;
  return Math.min(PROGRESS_MAX, Math.max(PROGRESS_MIN, Math.round(value)));
}

/**
 * Build the script that moves the startup splash progress bar.
 *
 * @param {number|string|undefined} percent - progress 0-100 (clamped).
 * @returns {string} self-contained JavaScript source for `executeJavaScript`.
 */
function startupProgressScript(percent, stage, detail = '') {
  const value = clampPercent(percent);
  const transfer = stage === 'image-pull' && typeof detail === 'object' ? detail : null;
  const customText = typeof detail === 'string' ? detail : '';
  return `(() => {
  'use strict';
  const requested = ${value};
  const checkpoint = ${JSON.stringify(stages[stage] ?? null)};
  const en = String(document.documentElement.lang || '').toLowerCase().startsWith('en');
  const message = checkpoint && (${JSON.stringify(customText)} || (en ? checkpoint.text : checkpoint.zh));
  const previous = Math.max(Number(document.getElementById('eda-boot-progress')?.getAttribute('aria-valuenow')) || 0,
    Number(document.getElementById('eda-progress')?.getAttribute('aria-valuenow')) || 0);
  const value = Math.max(requested, previous);
  const bar = document.getElementById('eda-progress-bar');
  const meter = document.getElementById('eda-progress');
  const label = document.getElementById('eda-progress-label');
  if (bar !== null) bar.style.width = value + '%';
  if (meter !== null) meter.setAttribute('aria-valuenow', String(value));
  if (meter !== null) meter.setAttribute('aria-label', String(document.documentElement.lang || '').toLowerCase().startsWith('en') ? ${JSON.stringify(COPY.en)} : ${JSON.stringify(COPY.zh)});
  if (label !== null) label.textContent = value + '%';
  const bootBar = document.getElementById('eda-boot-progress-bar');
  const bootLabel = document.getElementById('eda-boot-progress-label');
  const bootMeter = document.getElementById('eda-boot-progress');
  if (bootBar !== null) bootBar.style.width = value + '%';
  if (bootLabel !== null) bootLabel.textContent = value + '%';
  if (bootMeter !== null) bootMeter.setAttribute('aria-valuenow', String(value));
  if (message !== null && requested >= previous) {
    for (const id of ['eda-startup-stage', 'eda-boot-stage']) {
      const stageLabel = document.getElementById(id);
      if (stageLabel !== null) {
        stageLabel.setAttribute('data-stage', ${JSON.stringify(customText ? '' : stage)});
        if (stageLabel.textContent !== message) stageLabel.textContent = message;
      }
    }
    if (meter !== null) meter.setAttribute('aria-valuetext', message + ', ' + value + '%');
    if (bootMeter !== null) bootMeter.setAttribute('aria-valuetext', message + ', ' + value + '%');
    const download = document.getElementById('eda-boot-download');
    if (download) {
      download.hidden = ${stage !== 'image-pull'};
      if (!download.hidden) {
        const sample = ${JSON.stringify(transfer)};
        if (Number.isFinite(sample?.percent)) {
          download.setAttribute('aria-valuenow', String(sample.percent));
          download.style.setProperty('--download-fill', sample.percent + '%');
        } else {
          download.removeAttribute('aria-valuenow');
          download.style.removeProperty('--download-fill');
        }
        for (const lang of ['en','zh']) download.setAttribute('data-' + lang, sample?.[lang] || '');
        (${localizeDownload.toString()})(download, en, ${JSON.stringify(COPY)});
      }
    }
  }
  return value;
})();`;
}

/**
 * Build the script that installs the full-screen EDA boot overlay on the official UI.
 *
 * The overlay has an opaque gradient canvas and an unboxed brand composition,
 * sits on the maximum z-index, freezes page scrolling and
 * carries the same chip mark, ChipGO wordmark and progress bar
 * as startup.html, so navigating from the splash to the official UI never shows the
 * Harness loading screen. Injection is idempotent: a second call keeps the existing
 * overlay and refreshes the progress bar's accessible name.
 *
 * @returns {string} self-contained JavaScript source for `executeJavaScript`.
 */
function bootOverlayScript(appearance = {}) {
  const stage = stages[appearance.stage] ?? stages.launch;
  return `(() => { return (${installBootOverlay.toString()})(${JSON.stringify(COPY)}, ${JSON.stringify(BRAND_MARK)}, ${JSON.stringify(appearance)}, ${JSON.stringify(wordmarkUrl(appearance))}, ${JSON.stringify(fontStack.sans)}, ${JSON.stringify(stage)}); })();`;
}

function installBootOverlay(copyTable, brandMark, appearance, wordmarkSrc, sansFont, checkpoint) {
  'use strict';
  appearance ||= {};
  const progress = Math.min(100, Math.max(0, Math.round(Number(appearance.progress) || 0)));
  if (appearance.locale) document.documentElement.lang = appearance.locale;
  const OVERLAY_ID = 'eda-boot-overlay';
  const hues = {glacier:[209,247], jade:[165,215], amber:[36,15], iris:[265,224], classic:[209,235]};
  const [hue, companionHue] = Object.hasOwn(hues,appearance.appearanceTheme) ? hues[appearance.appearanceTheme] : hues.glacier;
  const dark = appearance.dark === true;
  const ink = dark ? '#eef3f7' : '#192b3b';
  const muted = dark ? '#afc0cf' : '#516170';
  const ground = `hsl(${hue} ${dark ? '28% 9%' : '24% 95%'})`;
  const tint = `hsl(${hue} ${dark ? '39% 23%' : '55% 82%'} / ${dark ? '.52' : '.54'})`;
  const companion = `hsl(${companionHue} ${dark ? '29% 21%' : '45% 85%'} / .44)`;
  const light = dark ? `hsl(${hue} 32% 17% / .4)` : 'rgb(255 255 255 / .85)';
  // Broad, static color fields keep the brand quiet and the document handoff
  // seamless. Glass belongs to the small progress rail, not a floating panel.
  const background = `radial-gradient(ellipse at 12% 8%,${tint},transparent 62%),radial-gradient(ellipse at 92% 88%,${companion},transparent 62%),linear-gradient(135deg,${ground},${light} 48%,${ground}),${ground}`;
  const reduceTransparency = appearance.reduceTransparency === true || (typeof window.matchMedia === 'function' && window.matchMedia('(prefers-reduced-transparency: reduce)').matches);
  const rail = `hsl(${hue} ${dark ? '24% 32%' : '30% 99%'} / ${reduceTransparency ? 1 : .55})`;
  const line = dark ? 'rgba(210,230,245,.2)' : 'rgba(83,111,134,.2)';
  const progressFill = dark ? 'linear-gradient(90deg,hsl(210 83% 69%),hsl(257 76% 72%))' :
    'linear-gradient(90deg,hsl(211 76% 51%),hsl(257 66% 57%))';

  const english = () => String(document.documentElement.lang || '').toLowerCase().indexOf('en') === 0;
  const stage = english() ? checkpoint.text : checkpoint.zh;
  const copy = () => (english() ? copyTable.en : copyTable.zh);
  const style = (node, css) => { node.style.cssText = css; };
  const element = (tag, id, css, text) => {
    const node = document.createElement(tag);
    if (id !== '') node.id = id;
    if (css !== '') style(node, css);
    if (text !== undefined) node.textContent = text;
    return node;
  };
  const existing = document.getElementById(OVERLAY_ID);
  if (existing !== null) {
    existing.querySelector('#eda-boot-progress')?.setAttribute('aria-label', copy());
    if (existing.getAttribute('data-removing') !== '1') return false;
    if (existing.parentNode !== null) existing.parentNode.removeChild(existing);
  }
  const root = element('div', OVERLAY_ID, "position:fixed;inset:0;z-index:2147483647;display:flex;" +
    `align-items:center;justify-content:center;background:${background};color:${ink};overflow:hidden;` +
    "user-select:none;-webkit-user-select:none;-webkit-app-region:no-drag;" +
    `font-family:${sansFont};font-size:14px;font-weight:400;line-height:1.5;letter-spacing:normal;text-transform:none;`);
  // Preserve the element id for loading-state/API compatibility; it has no
  // card surface, border, backdrop or enclosing shadow.
  const card = element('div', 'eda-boot-card', 'position:relative;display:flex;flex-direction:column;align-items:center;width:360px;max-width:calc(100vw - 48px);padding:24px 0;text-align:center;border:0;border-radius:0;background:transparent;backdrop-filter:none;box-shadow:none;box-sizing:border-box;');
  if (appearance.launchComposer) card.style.transform = 'translateY(-104px)';
  const mark = element('img', 'eda-boot-mark', `display:block;width:72px;height:72px;margin-bottom:24px;filter:drop-shadow(0 8px 14px hsl(${hue} 35% 20% / ${dark ? '.24' : '.1'}));`);
  mark.setAttribute('src', brandMark);
  mark.setAttribute('alt', '');
  const wordmark = element('div', 'eda-boot-wordmark', 'display:flex;align-items:center;gap:8px;line-height:1.4;');
  const name = element('img', 'eda-boot-name', 'display:block;height:36px;width:auto;');
  name.setAttribute('alt', 'ChipGO');
  name.setAttribute('src', wordmarkSrc);
  wordmark.appendChild(name);
  const meter = element('div', 'eda-boot-progress', `position:relative;width:100%;height:4px;margin-top:28px;border-radius:999px;background:${rail};backdrop-filter:${reduceTransparency ? 'none' : 'blur(12px) saturate(1.15)'};box-shadow:inset 0 0 0 1px ${line},0 2px 5px hsl(${hue} 30% 20% / .04);overflow:hidden;`);
  meter.setAttribute('role', 'progressbar');
  meter.setAttribute('aria-valuemin', '0');
  meter.setAttribute('aria-valuemax', '100');
  meter.setAttribute('aria-valuenow', String(progress));
  meter.setAttribute('aria-valuetext', stage + ', ' + progress + '%');
  meter.setAttribute('aria-label', copy());
  const reduceMotion = typeof window.matchMedia === 'function' && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  const bar = element('div', 'eda-boot-progress-bar', `position:relative;width:${progress}%;height:100%;border-radius:inherit;background:${progressFill};transition:${reduceMotion ? 'none' : 'width 0.35s ease'};`);
  meter.appendChild(bar);
  const caption = element('div', '', 'display:flex;justify-content:center;align-items:baseline;gap:8px;width:100%;margin-top:10px;font-size:13px;line-height:20px;text-align:center;');
  caption.setAttribute('lang', english() ? 'en' : 'zh-CN');
  const stageLabel = element('span', 'eda-boot-stage', '', stage);
  stageLabel.setAttribute('role', 'status');
  stageLabel.setAttribute('data-stage', appearance.stage || 'launch');
  const label = element('span', 'eda-boot-progress-label', `flex:none;color:${muted};font-variant-numeric:tabular-nums;`, progress + '%');
  label.setAttribute('aria-hidden', 'true');
  caption.appendChild(stageLabel);
  caption.appendChild(label);
  card.appendChild(mark);
  card.appendChild(wordmark);
  card.appendChild(meter);
  card.appendChild(caption);
  const downloadLabel = english() ? copyTable.layers.en : copyTable.layers.zh;
  const download = element('div', 'eda-boot-download', '', downloadLabel);
  download.hidden = appearance.stage !== 'image-pull';
  download.setAttribute('role', 'progressbar');
  download.setAttribute('aria-label', downloadLabel);
  card.appendChild(download);
  root.appendChild(element('style', '', '', `
    #eda-boot-overlay > .eda-boot-wafer {
      position:absolute; inset:0; width:100%; height:100%; z-index:-1;
      pointer-events:none; color:hsl(${hue} 51% ${dark ? 66 : 50}%);
      border-top-color:hsl(${companionHue} 45% ${dark ? 72 : 64}%);
      mask-image:radial-gradient(ellipse min(280px,40vw) 170px at center,
        rgb(0 0 0 / .14) 35%,rgb(0 0 0 / .32) 66%,black 100%);
    }
    #eda-boot-download:not([hidden]) {
      position:absolute;top:calc(100% - 12px);display:flex;align-items:center;gap:8px;
      box-sizing:border-box;width:max-content;max-width:calc(100vw - 48px);padding:6px 12px;border-radius:18px;
      text-wrap:balance;
      font-size:12px;line-height:18px;font-variant-numeric:tabular-nums;
      color:${ink};background:${rail};border:1px solid ${line};
      backdrop-filter:${reduceTransparency ? 'none' : 'blur(12px) saturate(1.15)'};
    }
    #eda-boot-download::before {
      content:"";flex:none;width:15px;height:15px;border-radius:50%;
      background:conic-gradient(${dark ? '#71c5ff' : '#2377ed'}, ${dark ? '#b39aff' : '#7241dc'} var(--download-fill, 32%), ${line} 0);
      mask:radial-gradient(circle closest-side, transparent 64%, black 72%);
    }
    @media (prefers-reduced-motion: no-preference) {
      #eda-boot-download:not([aria-valuenow])::before { animation: eda-download-spin 1s linear infinite; }
      #eda-boot-progress:not([aria-valuenow="100"])::before {
        content: ""; position: absolute; inset: 0; background: ${progressFill};
        animation: eda-startup-breathe 1.8s ease-in-out infinite;
      }
    }
    @keyframes eda-download-spin { to { transform:rotate(1turn); } }
    @keyframes eda-startup-breathe { 0%, 100% { opacity: .06; } 50% { opacity: .34; } }
  `));
  root.appendChild(card);
  const mount = document.body !== null ? document.body : document.documentElement;
  mount.appendChild(root);
  document.documentElement.setAttribute('data-eda-boot', '1');
  document.documentElement.style.overflow = 'hidden';
  if (document.body !== null) document.body.style.overflow = 'hidden';
  // The isolated preload owns rendering on both documents and on previews.
  // Keep the static progress UI independent of graphics support.
  if (!appearance.reduceTransparency) {
    root.dispatchEvent(new CustomEvent('chipgo-boot-wafer',{bubbles:true, detail:appearance.startedAt}));
  }
  return true;
}

/**
 * Build the script that moves the boot overlay progress bar. Safe to call before the
 * overlay exists (returns false) and after it was removed.
 *
 * @param {number|string|undefined} percent - progress 0-100 (clamped).
 * @returns {string} self-contained JavaScript source for `executeJavaScript`.
 */
function overlayProgressScript(percent) {
  const value = clampPercent(percent);
  const zh = JSON.stringify(COPY.zh);
  const en = JSON.stringify(COPY.en);
  return `(() => {
  'use strict';
  const overlay = document.getElementById('eda-boot-overlay');
  if (overlay === null) return false;
  const requested = ${value};
  const value = Math.max(requested, Number(document.getElementById('eda-boot-progress')?.getAttribute('aria-valuenow')) || 0);
  const bar = document.getElementById('eda-boot-progress-bar');
  const meter = document.getElementById('eda-boot-progress');
  const label = document.getElementById('eda-boot-progress-label');
  if (bar !== null) bar.style.width = value + '%';
  if (meter !== null) meter.setAttribute('aria-valuenow', String(value));
  if (label !== null) label.textContent = value + '%';
  if (meter !== null) {
    const english = String(document.documentElement.lang || '').toLowerCase().indexOf('en') === 0;
    meter.setAttribute('aria-label', english ? ${en} : ${zh});
  }
  return true;
})();`;
}

/**
 * Build the script that fades the boot overlay out and detaches it, restoring page
 * scrolling. Idempotent: with no overlay on the page it only restores scrolling and
 * returns false, which keeps error/fallback pages usable.
 *
 * @returns {string} self-contained JavaScript source for `executeJavaScript`.
 */
function removeOverlayScript() {
  return `(() => {
  'use strict';
  const overlay = document.getElementById('eda-boot-overlay');
  const root = document.documentElement;
  root.removeAttribute('data-eda-boot');
  root.style.overflow = '';
  if (document.body !== null) document.body.style.overflow = '';
  if (overlay === null) return false;
  overlay.setAttribute('data-removing', '1');
  overlay.setAttribute('aria-busy', 'false');
  overlay.style.pointerEvents = 'none';
  const detach = () => {
    if (overlay.parentNode !== null) overlay.parentNode.removeChild(overlay);
  };
  const reduceMotion = typeof window.matchMedia === 'function' && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  if (reduceMotion) {
    detach();
    return true;
  }
  overlay.style.transition = 'opacity 0.28s ease';
  overlay.style.opacity = '0';
  window.setTimeout(detach, 320);
  return true;
})();`;
}

/**
 * Stylesheet that removes the official Harness boot splash from the page while the EDA
 * boot overlay owns the loading surface. Install it with
 * `webContents.insertCSS(HIDE_OFFICIAL_LOADING_CSS)`; the overlay is opaque and covers
 * the splash anyway, so this is only a guarantee against a one-frame flash.
 *
 * The official splash root carries the stable `data-dsh-boot` attribute; the hashed
 * CSS-module class (`_boot_*`) is kept as a fallback for older frontend builds.
 */
const HIDE_OFFICIAL_LOADING_CSS = [
  '/* ChipGO owns the boot loading surface: never paint the official Harness',
  ' * boot splash. The overlay is opaque and covers it; this stylesheet guarantees that',
  ' * the official loading screen cannot flash between the splash and the EDA UI. */',
  '[data-dsh-boot],',
  '#root > div[class*="_boot_"] {',
  '  display: none !important;',
  '  visibility: hidden !important;',
  '  pointer-events: none !important;',
  '}',
  '',
].join('\n');

module.exports = {
  syncBootLanguage,
  installBootOverlay: appearance => installBootOverlay(COPY, BRAND_MARK, appearance, wordmarkUrl(appearance), fontStack.sans, stages[appearance?.stage] ?? stages.launch),
  startupProgressScript,
  bootOverlayScript,
  overlayProgressScript,
  removeOverlayScript,
  HIDE_OFFICIAL_LOADING_CSS,
};

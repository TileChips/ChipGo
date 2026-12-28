const {test} = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const overlay = require('../src/startup-overlay.cjs');
const {progressDetail} = require('../src/setup/image-progress.cjs');
const {renderBrandMark} = require('../assets/brand-mark.cjs');

const HTML = fs.readFileSync(path.join(__dirname, '..', 'src', 'startup.html'), 'utf8');
const API = ['HIDE_OFFICIAL_LOADING_CSS', 'bootOverlayScript', 'installBootOverlay', 'overlayProgressScript', 'removeOverlayScript', 'startupProgressScript', 'syncBootLanguage'];
const COPY_ZH = '启动进度';
const COPY_EN = 'Startup progress';
function wordmarkUrl(file) {
  return 'data:image/svg+xml,' + encodeURIComponent(fs.readFileSync(path.join(__dirname, '../assets', file), 'utf8').replaceAll('\r\n','\n'));
}

test('ChipGO desktop assets match the editable masters', () => {
  const svg = (dir, name) => fs.readFileSync(path.join(__dirname, dir, name), 'utf8').replaceAll('\r\n','\n');
  const master = name => svg('../../docs/brand/chipgo', name);
  assert.equal(renderBrandMark(), master('chipgo-mark.svg'));
  assert.equal(svg('../assets','icon.svg'), master('chipgo-app.svg'));
  for (const name of ['chipgo-mark.svg', 'chipgo-wordmark.svg', 'chipgo-wordmark-dark.svg']) {
    assert.equal(svg('../assets',name), master(name));
  }
});

const MARK_URL = 'data:image/svg+xml,' + encodeURIComponent(renderBrandMark());

/**
 * Minimal element: children, inline styles, attributes and ids are enough for the
 * generated startup scripts (they only touch those DOM APIs). Kept in this test so the
 * DOM half of the boot experience is testable without Electron or Playwright.
 */
class FakeNode {
  constructor(ownerDocument, tagName) {
    this.ownerDocument = ownerDocument;
    this.tagName = String(tagName).toUpperCase();
    this.id = '';
    this.children = [];
    this.parentNode = null;
    this.style = {
      setProperty(key,value) {this[key] = value;},
      removeProperty(key) {delete this[key];},
    };
    this.attributes = {};
    this.events = [];
    this.textContent = '';
    this.offsetHeight = 0;
  }
  dispatchEvent(event) {
    this.events.push({type:event.type, bubbles:event.bubbles, detail:event.detail});
  }
  setAttribute(name, value) {
    this.attributes[name] = String(value);
    if (name === 'id') this.id = String(value);
  }
  getAttribute(name) {
    return Object.hasOwn(this.attributes, name) ? this.attributes[name] : null;
  }
  removeAttribute(name) {
    delete this.attributes[name];
    if (name === 'id') this.id = '';
  }
  appendChild(child) {
    if (child.parentNode !== null) child.parentNode.removeChild(child);
    child.parentNode = this;
    this.children.push(child);
    return child;
  }
  removeChild(child) {
    const index = this.children.indexOf(child);
    if (index !== -1) this.children.splice(index, 1);
    child.parentNode = null;
    return child;
  }
  querySelector(selector) {
    const match = /^#([\w-]+)$/.exec(selector);
    return match === null ? null : this.ownerDocument.getElementById(match[1]);
  }
}

class FakeDocument {
  constructor(lang = 'zh-CN') {
    this.documentElement = new FakeNode(this, 'html');
    this.documentElement.lang = lang;
    this.body = new FakeNode(this, 'body');
    this.documentElement.appendChild(this.body);
  }
  createElement(tagName) {
    return new FakeNode(this, tagName);
  }
  createElementNS(_namespace, tagName) {
    return new FakeNode(this, tagName);
  }
  getElementById(id) {
    return findById(this.documentElement, id);
  }
}

function findById(node, id) {
  if (node.id === id) return node;
  for (const child of node.children) {
    const found = findById(child, id);
    if (found !== null) return found;
  }
  return null;
}

function walk(node, visit) {
  visit(node);
  for (const child of node.children) walk(child, visit);
}

function findAll(root, predicate) {
  const found = [];
  walk(root, node => {
    if (predicate(node)) found.push(node);
  });
  return found;
}

/** Evaluate one generated script exactly like webContents.executeJavaScript would. */
function runScript(source, document) {
  const timers = [];
  const window = {
    setTimeout(callback, delay) {
      timers.push({callback, delay});
      return timers.length;
    },
    matchMedia() {
      return {matches: false};
    },
  };
  const result = vm.runInContext(source, vm.createContext({document, window, CustomEvent}), {filename: 'startup-overlay.generated.js'});
  return {result, timers};
}

test('startup overlay module exposes the documented interface', () => {
  assert.deepEqual(Object.keys(overlay).sort(), API);
  for (const name of ['startupProgressScript', 'bootOverlayScript', 'overlayProgressScript', 'removeOverlayScript']) {
    assert.equal(typeof overlay[name], 'function', name + ' must be a function');
  }
  assert.equal(typeof overlay.HIDE_OFFICIAL_LOADING_CSS, 'string');
  assert.match(overlay.HIDE_OFFICIAL_LOADING_CSS, /\[data-dsh-boot\]/);
  assert.match(overlay.HIDE_OFFICIAL_LOADING_CSS, /#root > div\[class\*="_boot_"\]/);
  assert.match(overlay.HIDE_OFFICIAL_LOADING_CSS, /display: none !important/);
});

test('download bytes and startup checkpoints are localised, independent and cleared after the pull', () => {
  const doc = new FakeDocument('zh-CN');
  runScript(overlay.bootOverlayScript({stage:'images',progress:52}),doc);
  const download = doc.getElementById('eda-boot-download');
  assert.equal(download.hidden,true);
  const update = sample => runScript(overlay.startupProgressScript(61,'image-pull',sample),doc);
  update();
  assert.equal(download.hidden,false);
  assert.equal(download.getAttribute('aria-valuenow'),null);
  assert.equal(download.textContent,'正在下载镜像分层');
  const sample = progressDetail({bytes:1048576,size:2097152,speed:1048576,remaining:1});
  update(sample);
  assert.equal(download.getAttribute('aria-valuenow'),'50');
  assert.equal(download.style['--download-fill'],'50%');
  assert.equal(download.textContent,'下载 50% · ' + sample.zh);
  assert.equal(doc.getElementById('eda-boot-progress-label').textContent,'61%');
  doc.documentElement.lang='en';
  overlay.syncBootLanguage(doc);
  assert.equal(download.textContent,'Download 50% · ' + sample.en);
  assert.equal(download.getAttribute('aria-valuetext'),download.textContent);
  assert.equal(doc.getElementById('eda-boot-stage').textContent,'Preparing the EDA image');
  update(progressDetail({bytes:2097152,size:null,speed:0,remaining:null}));
  assert.equal(download.getAttribute('aria-valuenow'),null);
  assert.equal(download.style['--download-fill'],undefined);
  assert.equal(download.textContent,'Download 2.0 MiB');
  runScript(overlay.startupProgressScript(69,'image-check'),doc);
  update(sample);
  assert.equal(download.hidden,true);
  assert.equal(doc.getElementById('eda-boot-progress-label').textContent,'69%');
});

test('generated scripts are self-contained IIFEs for executeJavaScript', () => {
  const scripts = {
    startupProgressScript: overlay.startupProgressScript(35),
    bootOverlayScript: overlay.bootOverlayScript(),
    overlayProgressScript: overlay.overlayProgressScript(88),
    removeOverlayScript: overlay.removeOverlayScript(),
  };
  for (const [name, source] of Object.entries(scripts)) {
    assert.match(source, /^\(\(\) => \{/, name + ' must open an IIFE');
    assert.match(source, /\}\)\(\);$/, name + ' must invoke the IIFE');
    assert.doesNotThrow(() => new vm.Script(source), name + ' must compile as standalone JavaScript');
    assert.ok(!/\bclampPercent\b|\bCOPY\b/.test(source), name + ' must not reference module scope');
  }
});

test('progress scripts clamp percent into 0-100', () => {
  const cases = [
    [150, 100],
    [-5, 0],
    [42, 42],
    ['37', 37],
    [12.6, 13],
    [Number.NaN, 0],
    [undefined, 0],
    [null, 0],
    [Infinity, 0],
  ];
  for (const build of [overlay.startupProgressScript, overlay.overlayProgressScript]) {
    for (const [input, expected] of cases) {
      const source = build(input);
      assert.ok(
        source.includes('const requested = ' + expected + ';'),
        build.name + '(' + String(input) + ') must clamp to ' + expected,
      );
    }
  }
  assert.equal(overlay.startupProgressScript(70), overlay.startupProgressScript(70), 'script generation is pure');
});

test('generated scripts target the documented element ids', () => {
  const splash = overlay.startupProgressScript(0);
  for (const id of ['eda-progress-bar', 'eda-progress', 'eda-progress-label']) {
    assert.ok(splash.includes("getElementById('" + id + "')"), 'startupProgressScript must drive #' + id);
  }
  assert.ok(overlay.bootOverlayScript().includes("const OVERLAY_ID = 'eda-boot-overlay';"));
  assert.ok(overlay.overlayProgressScript(0).includes("getElementById('eda-boot-progress-bar')"));
  assert.ok(overlay.removeOverlayScript().includes("getElementById('eda-boot-overlay')"));
});

test('boot overlay script is opaque, branded and idempotent', () => {
  const boot = overlay.bootOverlayScript();
  assert.match(boot, /position:fixed;inset:0;z-index:2147483647/);
  const document = new FakeDocument();
  runScript(boot, document);
  assert.match(document.getElementById('eda-boot-overlay').style.cssText, /hsl\(209 24% 95%\)/);
  assert.match(boot, /const existing = document\.getElementById\(OVERLAY_ID\);/);
  assert.match(boot, /if \(existing !== null\) \{/);
  assert.match(boot, /data-removing/);
  assert.ok(boot.includes('eda-boot-progress-bar'));
  assert.ok(boot.includes(COPY_ZH) && boot.includes(COPY_EN), 'overlay ships a localized accessible progress name');
  assert.ok(boot.includes('ChipGO') && boot.includes('eda-boot-name'), 'overlay ships the ChipGO wordmark');
  assert.match(boot, /html\[lang\]|documentElement\.lang/);
});

test('startup progress script drives the splash bar, label and ARIA value', () => {
  const document = new FakeDocument('zh-CN');
  const bar = document.createElement('div');
  bar.id = 'eda-progress-bar';
  const meter = document.createElement('div');
  meter.id = 'eda-progress';
  const label = document.createElement('div');
  label.id = 'eda-progress-label';
  document.body.appendChild(bar);
  document.body.appendChild(meter);
  document.body.appendChild(label);
  const {result} = runScript(overlay.startupProgressScript(64), document);
  assert.equal(result, 64);
  assert.equal(bar.style.width, '64%');
  assert.equal(meter.getAttribute('aria-valuenow'), '64');
  assert.equal(label.textContent, '64%');
  // A missing splash must never throw in the main process.
  assert.doesNotThrow(() => runScript(overlay.startupProgressScript(10), new FakeDocument('en')));
});

test('boot overlay injection is idempotent and covers the official page', () => {
  const document = new FakeDocument('zh-CN');
  const first = runScript(overlay.bootOverlayScript(), document);
  assert.equal(first.result, true);
  const root = document.getElementById('eda-boot-overlay');
  assert.notEqual(root, null);
  assert.equal(document.getElementById('eda-boot-card') !== null, true);
  assert.equal(document.documentElement.getAttribute('data-eda-boot'), '1');
  assert.equal(document.documentElement.style.overflow, 'hidden');
  assert.equal(document.body.style.overflow, 'hidden');
  assert.match(document.getElementById('eda-boot-progress-bar').style.cssText, /width:0%/);
  assert.equal(document.getElementById('eda-boot-progress').getAttribute('role'), 'progressbar');
  assert.equal(document.getElementById('eda-boot-progress').getAttribute('aria-valuenow'), '0');
  assert.equal(document.getElementById('eda-boot-hint'), null);
  assert.equal(document.getElementById('eda-boot-progress').getAttribute('aria-label'), COPY_ZH);
  assert.equal(document.getElementById('eda-boot-wordmark').children.length, 1);
  const name = document.getElementById('eda-boot-name');
  assert.equal(name.getAttribute('alt'), 'ChipGO');
  assert.equal(name.getAttribute('src'), wordmarkUrl('chipgo-wordmark.svg'));
  const mark = document.getElementById('eda-boot-mark');
  assert.equal(mark.tagName, 'IMG');
  assert.equal(mark.getAttribute('src'), MARK_URL);
  assert.equal(mark.getAttribute('alt'), '');
  // A second injection keeps the single overlay and only refreshes the copy.
  const second = runScript(overlay.bootOverlayScript(), document);
  assert.equal(second.result, false);
  assert.equal(findAll(document.documentElement, node => node.id === 'eda-boot-overlay').length, 1);
});

test('the splash and Host request one interactive wafer on the same launch clock', () => {
  const startedAt = Date.now();
  for (const document of [new FakeDocument(), new FakeDocument('en')]) {
    const script = overlay.bootOverlayScript({startedAt});
    runScript(script, document);
    runScript(script, document);
    assert.deepEqual(document.getElementById('eda-boot-overlay').events, [
      {type:'chipgo-boot-wafer', bubbles:true, detail:startedAt},
    ]);
  }
  const preview = new FakeDocument();
  runScript(overlay.bootOverlayScript(), preview);
  assert.equal(preview.getElementById('eda-boot-overlay').events[0].detail, null);
});

test('boot overlay copy follows html[lang] and can refresh after activation', () => {
  const english = new FakeDocument('en');
  runScript(overlay.bootOverlayScript(), english);
  assert.equal(english.getElementById('eda-boot-hint'), null);
  assert.equal(english.getElementById('eda-boot-progress').getAttribute('aria-label'), COPY_EN);
  // The official client sets html[lang] from its locale after the first paint.
  english.documentElement.lang = 'zh-CN';
  runScript(overlay.overlayProgressScript(42), english);
  assert.equal(english.getElementById('eda-boot-progress').getAttribute('aria-label'), COPY_ZH);
});

test('a late locale update keeps the visible stage and screen reader progress aligned', () => {
  const doc = new FakeDocument('zh-CN');
  runScript(overlay.bootOverlayScript({stage:'docker-install',progress:4}),doc);
  const meter = doc.getElementById('eda-boot-progress');
  const label = doc.getElementById('eda-boot-stage');
  doc.documentElement.lang='en';
  overlay.syncBootLanguage(doc);
  assert.equal(meter.getAttribute('aria-label'),COPY_EN);
  assert.equal(label.textContent,'Installing Docker Desktop');
  assert.equal(meter.getAttribute('aria-valuetext'),'Installing Docker Desktop, 4%');
  runScript(overlay.startupProgressScript(8,'online-files'),doc);
  doc.documentElement.lang='zh-CN';
  overlay.syncBootLanguage(doc);
  assert.equal(label.textContent,'正在下载并校验工具链文件');
  assert.equal(meter.getAttribute('aria-valuetext'),label.textContent+', 8%');
  assert.equal(label.parentNode.getAttribute('lang'),'zh-CN');
  runScript(overlay.startupProgressScript(9,'online-files','Transfer 1/2'),doc);
  doc.documentElement.lang='en';
  overlay.syncBootLanguage(doc);
  assert.equal(label.textContent,'Transfer 1/2');
  assert.equal(meter.getAttribute('aria-valuetext'),'Transfer 1/2, 9%');
});

test('setup stage labels follow the locale and follow progress across the splash and Host', () => {
  const splash = new FakeDocument('zh-CN');
  runScript(overlay.bootOverlayScript({stage:'online-files', progress:8}), splash);
  const meter = splash.getElementById('eda-boot-progress');
  const label = splash.getElementById('eda-boot-stage');
  assert.equal(label.textContent, '正在下载并校验工具链文件');
  runScript(overlay.startupProgressScript(22, 'online-files'), splash);
  assert.equal(meter.getAttribute('aria-valuenow'), '22');
  assert.equal(label.textContent, '正在下载并校验工具链文件');
  runScript(overlay.startupProgressScript(52, 'images'), splash);
  assert.equal(label.textContent, '正在检查 Python 和本地 EDA 镜像');
  runScript(overlay.startupProgressScript(61, 'image-build'), splash);
  runScript(overlay.startupProgressScript(22, 'online-files'), splash);
  assert.equal(meter.getAttribute('aria-valuenow'), '61');
  assert.equal(meter.getAttribute('aria-valuetext'), '正在本地构建 EDA 镜像，首次构建需要较长时间, 61%');
  assert.equal(label.textContent, '正在本地构建 EDA 镜像，首次构建需要较长时间');
  const host = new FakeDocument('en');
  runScript(overlay.bootOverlayScript({stage:'interface', progress:86}), host);
  assert.equal(host.getElementById('eda-boot-stage').textContent, 'Loading the ChipGO interface');
});

test('overlay progress script moves the bar and removal fades the overlay out', () => {
  const document = new FakeDocument('zh-CN');
  runScript(overlay.bootOverlayScript(), document);
  const progress = runScript(overlay.overlayProgressScript(88), document);
  assert.equal(progress.result, true);
  assert.equal(document.getElementById('eda-boot-progress-bar').style.width, '88%');
  assert.equal(document.getElementById('eda-boot-progress').getAttribute('aria-valuenow'), '88');
  assert.equal(document.getElementById('eda-boot-progress-label').textContent, '88%');
  const removal = runScript(overlay.removeOverlayScript(), document);
  assert.equal(removal.result, true);
  const root = document.getElementById('eda-boot-overlay');
  assert.equal(root.getAttribute('data-removing'), '1');
  assert.equal(root.style.opacity, '0');
  assert.equal(document.documentElement.getAttribute('data-eda-boot'), null);
  assert.equal(document.documentElement.style.overflow, '');
  assert.equal(document.body.style.overflow, '');
  assert.equal(removal.timers.length, 1);
  assert.equal(removal.timers[0].delay, 320);
  removal.timers[0].callback();
  assert.equal(document.getElementById('eda-boot-overlay'), null);
});

test('progress and removal are safe without an overlay', () => {
  const document = new FakeDocument('en');
  document.documentElement.style.overflow = 'hidden';
  document.body.style.overflow = 'hidden';
  assert.equal(runScript(overlay.overlayProgressScript(50), document).result, false);
  const removal = runScript(overlay.removeOverlayScript(), document);
  assert.equal(removal.result, false);
  assert.equal(removal.timers.length, 0);
  assert.equal(document.documentElement.style.overflow, '');
  assert.equal(document.body.style.overflow, '');
});

test('startup splash ships the brand, bilingual copy and a live progress bar', () => {
  assert.match(HTML, /id="eda-progress"/);
  assert.match(HTML, /id="eda-progress-bar"/);
  assert.match(HTML, /id="eda-progress-label"/);
  assert.match(HTML, /role="progressbar"/);
  assert.match(HTML, /#eda-progress-bar\s*\{[^}]*width:\s*0%/);
  assert.match(HTML, /#eda-progress-bar\s*\{[^}]*transition:\s*width/);
  assert.match(HTML, /ChipGO/);
  assert.match(HTML, /<img src="\.\.\/assets\/chipgo-wordmark\.svg" alt="ChipGO">/);
  assert.match(HTML, /aria-label="启动进度"/);
  assert.doesNotMatch(HTML, /正在加载设计工作台|Loading the design workbench/);
});

test('startup splash stays script-free and keeps its CSP', () => {
  assert.doesNotMatch(HTML, /<script[\s>]/i, 'the splash must not carry inline scripts');
  assert.match(HTML, /http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; img-src file: data:"/);
  assert.match(HTML, /<html lang="zh-CN">/);
});

test('splash and overlay share one chip mark geometry', () => {
  assert.match(HTML, /<img class="mark" src="\.\.\/assets\/chipgo-mark\.svg" alt="">/);
  assert.ok(overlay.bootOverlayScript().includes(MARK_URL));
  assert.equal(fs.readFileSync(path.join(__dirname, '..', 'assets', 'chipgo-mark.svg'), 'utf8').replaceAll('\r\n','\n'), renderBrandMark());
});

test('startup keeps the saved canvas palette and uses blue to violet progress in dark mode', () => {
  const document = new FakeDocument('en');
  runScript(overlay.bootOverlayScript({appearanceTheme:'jade', dark:true, reduceTransparency:true}), document);
  assert.deepEqual(document.getElementById('eda-boot-overlay').events, []);
  assert.match(document.getElementById('eda-boot-overlay').style.cssText, /hsl\(165 28% 9%\)/);
  assert.match(document.getElementById('eda-boot-progress-bar').style.cssText, /linear-gradient\(90deg,hsl\(210 83% 69%\),hsl\(257 76% 72%\)\)/);
  assert.match(document.getElementById('eda-boot-card').style.cssText, /backdrop-filter:none/);
  assert.match(document.getElementById('eda-boot-card').style.cssText, /background:transparent/);
  assert.match(document.getElementById('eda-boot-progress').style.cssText, /backdrop-filter:none/);
  assert.match(document.getElementById('eda-boot-progress').style.cssText, /32% \/ 1/);
  assert.equal(document.getElementById('eda-boot-progress').getAttribute('aria-label'), COPY_EN);
  assert.equal(document.getElementById('eda-boot-name').getAttribute('src'), wordmarkUrl('chipgo-wordmark-dark.svg'));
});

test('Host handoff starts at the saved progress and never rewinds on delayed updates', () => {
  const splash = new FakeDocument('en');
  runScript(overlay.bootOverlayScript({locale:'en', progress:0}), splash);
  runScript(overlay.startupProgressScript(75), splash);
  const saved = Number(splash.getElementById('eda-boot-progress').getAttribute('aria-valuenow'));
  const host = new FakeDocument('zh-CN');
  runScript(overlay.bootOverlayScript({locale:'en', progress:saved}), host);
  assert.equal(host.getElementById('eda-boot-progress').getAttribute('aria-label'), COPY_EN);
  assert.match(host.getElementById('eda-boot-progress-bar').style.cssText, /width:75%/);
  assert.equal(host.getElementById('eda-boot-progress-label').textContent, '75%');
  runScript(overlay.startupProgressScript(35), host);
  assert.equal(host.getElementById('eda-boot-progress-label').textContent, '75%');
  runScript(overlay.overlayProgressScript(95), host);
  runScript(overlay.overlayProgressScript(88), host);
  assert.equal(host.getElementById('eda-boot-progress-label').textContent, '95%');
  runScript(overlay.overlayProgressScript(100), host);
  assert.equal(host.getElementById('eda-boot-progress-label').textContent, '100%');
  assert.equal(host.getElementById('eda-boot-overlay').getAttribute('data-removing'), null);
});

test('every visible setup stage has localized text on both startup surfaces',()=>{
  const {stages}=require('../../plugins/dsh/shared/startup-stages.cjs');
  for(const [id,stage] of Object.entries(stages)){
    assert.match(stage.zh,/\p{Script=Han}/u,id);
    assert.doesNotMatch(stage.text,/\p{Script=Han}/u,id);
    for(const lang of ['en-US','zh-CN']){
      const document=new FakeDocument(lang);
      for(const target of ['eda-startup-stage','eda-boot-stage']){
        const label=document.createElement('div');
        label.id=target;
        document.body.appendChild(label);
      }
      runScript(overlay.startupProgressScript(stage.percent,id),document);
      for(const target of ['eda-startup-stage','eda-boot-stage']){
        assert.equal(document.getElementById(target).textContent,lang==='en-US'?stage.text:stage.zh,id);
      }
    }
  }
});

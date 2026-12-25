#!/usr/bin/env node
// Standalone visual-preview harness for the EDA workbench UI.
//
// Renders the *current* product source (desktop/dsh-shell/eda-client/src) in a plain
// Electron window against the synthetic fixture in
// desktop/tests/fixtures/workbench-preview.jsx, then captures one PNG per
// tab x theme x size combination and writes a manifest with render diagnostics.
//
// This is a UI preview only: the fixture is invented data, the mock native bridge
// never touches the real filesystem/network, and no model/API request is made.
//
// Usage (run from desktop/, or any directory):
//   node scripts/preview-workbench.mjs
//   node scripts/preview-workbench.mjs --tabs=overview,issues,flow --themes=light,dark
//   node scripts/preview-workbench.mjs --sizes=1440x940,1000x780 --out=.runtime/my-preview
//   node scripts/preview-workbench.mjs --strict    # fail when a requested tab is missing
//
// Output: desktop/.runtime/preview-workbench/ (or --out): preview.js, index.html,
// main.cjs, manifest.json and workbench-<tab>-<theme>-<WxH>.png screenshots.
// The final stdout line is a JSON object with the output directory and diagnostics.
import fs from 'node:fs';
import path from 'node:path';
import {spawn} from 'node:child_process';
import {createRequire} from 'node:module';
import {fileURLToPath} from 'node:url';
import {build} from 'esbuild';

const scriptDir = path.dirname(fileURLToPath(import.meta.url));
const desktopDir = path.resolve(scriptDir, '..');
const fixtureEntry = path.join(desktopDir, 'tests/fixtures/workbench-preview.jsx');
const themeCssSource = path.join(desktopDir, 'node_modules/@deepseek-ai/dsh-client-ui-theme/lib/client.js');
const repoFallbackThemeCss = path.join(desktopDir, 'ui/harness-official.css');
const defaultOutDir = path.join(desktopDir, '.runtime/preview-workbench');

/** Tabs the redesigned workbench is specified to expose. */
const ALL_TABS = ['overview', 'issues', 'flow', 'ppa', 'spec', 'delivery', 'history', 'settings'];
const DEFAULT_SIZES = ['1440x940', '1200x900', '1000x780', '720x900'];
const DEFAULT_THEMES = ['light', 'dark'];

const require = createRequire(import.meta.url);

function log(message) {
  process.stderr.write(`[preview-workbench] ${message}\n`);
}

function parseList(flag, value) {
  if (typeof value !== 'string' || value.trim() === '') throw new Error(`${flag} 需要一个逗号分隔的列表`);
  const items = value.split(',').map(item => item.trim()).filter(Boolean);
  if (items.length === 0) throw new Error(`${flag} 列表为空`);
  return [...new Set(items)];
}

function parseSize(text) {
  const match = /^(\d{2,5})x(\d{2,5})$/i.exec(text.trim());
  if (!match) throw new Error(`无效尺寸 "${text}"，应为 <宽>x<高>（例如 1440x940）`);
  const width = Number(match[1]);
  const height = Number(match[2]);
  if (width < 640 || height < 480) throw new Error(`尺寸过小 "${text}"（最小 640x480）`);
  return {width, height, label: `${width}x${height}`};
}

/** Parse supported command line flags. Unknown flags are an error, not a silent no-op. */
function parseArgs(argv) {
  const options = {
    tabs: [...ALL_TABS],
    themes: [...DEFAULT_THEMES],
    sizes: DEFAULT_SIZES.map(parseSize),
    outDir: defaultOutDir,
    outExplicit: false,
    fullPage: false,
    maxFullPageHeight: 4000,
    strict: false,
    clean: true,
    timeoutMs: 180_000,
  };
  for (const arg of argv) {
    if (!arg.startsWith('--')) throw new Error(`无法识别的参数 "${arg}"（只接受 --flag=value 形式）`);
    const at = arg.indexOf('=');
    const flag = at === -1 ? arg : arg.slice(0, at);
    const value = at === -1 ? '' : arg.slice(at + 1);
    if (flag === '--help' || flag === '-h') {
      options.help = true;
      continue;
    }
    if (flag === '--strict') { options.strict = true; continue; }
    if (flag === '--no-clean') { options.clean = false; continue; }
    if (flag === '--full-page') { options.fullPage = true; continue; }
    if (flag === '--tabs') {
      const requested = parseList(flag, value);
      if (requested.includes('all')) options.tabs = [...ALL_TABS];
      else options.tabs = requested;
      continue;
    }
    if (flag === '--themes') {
      const themes = parseList(flag, value);
      for (const theme of themes) {
        if (!DEFAULT_THEMES.includes(theme)) throw new Error(`未知主题 "${theme}"（支持 light,dark）`);
      }
      options.themes = themes;
      continue;
    }
    if (flag === '--sizes') {
      options.sizes = parseList(flag, value).map(parseSize);
      continue;
    }
    if (flag === '--out') {
      if (!value) throw new Error('--out 需要目录参数');
      options.outDir = path.resolve(desktopDir, value);
      options.outExplicit = true;
      continue;
    }
    if (flag === '--timeout-ms') {
      const parsed = Number(value);
      if (!Number.isFinite(parsed) || parsed < 10_000) throw new Error('--timeout-ms 最小为 10000');
      options.timeoutMs = Math.round(parsed);
      continue;
    }
    throw new Error(`未知参数 "${flag}"（支持 --tabs --themes --sizes --out --strict --no-clean --timeout-ms）`);
  }
  if (options.help) return options;
  if (options.tabs.length === 0) throw new Error('至少需要一个 tab');
  if (options.tabs.some(tab => !ALL_TABS.includes(tab))) {
    throw new Error(`未知 tab（支持 ${ALL_TABS.join(',')}）`);
  }
  return options;
}

/** Read a `var name = "..."` JSON string literal out of a bundled official client module. */
function extractCssVar(text, varName) {
  const marker = `var ${varName} = "`;
  const start = text.indexOf(marker);
  if (start < 0) return null;
  let index = start + marker.length;
  let raw = '';
  while (index < text.length) {
    const char = text[index];
    if (char === '\\') {
      raw += text[index] + text[index + 1];
      index += 2;
      continue;
    }
    if (char === '"') break;
    raw += char;
    index += 1;
  }
  try {
    return JSON.parse(`"${raw}"`);
  } catch {
    return null;
  }
}

/**
 * Official DSH theme tokens for both light and dark. The installed client theme
 * package ships the authoritative token CSS as bundled string variables; the repo's
 * pinned `ui/harness-official.css` is the fallback. Keeping the real tokens (not a
 * hand-written approximation) is what makes the dark-theme screenshots meaningful.
 */
function officialThemeCss() {
  try {
    const text = fs.readFileSync(themeCssSource, 'utf8');
    const parts = ['base_css_default', 'design_platform_css_default', 'focus_css_default', 'scrollbar_css_default']
      .map(name => extractCssVar(text, name))
      .filter(part => typeof part === 'string' && part.includes('--dsw-alias-'));
    const css = parts.join('\n');
    if (css.includes('--dsw-alias-label-primary') && css.includes('body[data-ds-dark-theme]')) {
      return {css, source: path.relative(desktopDir, themeCssSource).replaceAll('\\', '/')};
    }
  } catch {}
  const fallback = fs.readFileSync(repoFallbackThemeCss, 'utf8');
  const cut = fallback.indexOf('.Y0dWHa_'); // first trajectory-module class in the pinned sheet
  const css = cut > 0 ? fallback.slice(0, cut) : fallback;
  return {css, source: path.relative(desktopDir, repoFallbackThemeCss).replaceAll('\\', '/')};
}

/** esbuild-compile the fixture entry into one self-contained IIFE. */
async function bundlePreview(outDir) {
  let result;
  try {
    result = await build({
      entryPoints: [fixtureEntry],
      outfile: path.join(outDir, 'preview.js'),
      absWorkingDir: desktopDir,
      bundle: true,
      write: false,
      platform: 'browser',
      format: 'iife',
      target: ['chrome120'],
      jsx: 'automatic',
      loader: {'.css': 'text'},
      charset: 'utf8',
      legalComments: 'none',
      logLevel: 'silent',
      define: {'process.env.NODE_ENV': '"production"'},
    });
  } catch (error) {
    // Report the exact esbuild diagnostic; never patch product source from here.
    const details = [];
    for (const item of error.errors || []) {
      const location = item.location ? `${item.location.file}:${item.location.line}:${item.location.column}: ` : '';
      details.push(`  ${location}${item.text}`);
    }
    throw new Error(`esbuild 构建预览入口失败：\n${details.length > 0 ? details.join('\n') : error.message}`);
  }
  const javascript = result.outputFiles.find(file => file.path.endsWith('preview.js'));
  if (!javascript) throw new Error('esbuild 未生成 preview.js');
  for (const file of result.outputFiles) fs.writeFileSync(file.path, file.contents);
  const code = javascript.text;
  return code.length;
}

/** index.html: official theme tokens + preview framing + the bundled entry. */
function writeIndexHtml(outDir, theme) {
  const html = `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>EDA 工作台视觉预览（合成数据）</title>
<link rel="stylesheet" href="preview.css">
<!-- Official DeepSeek Harness theme tokens (${theme.source}); light + dark. -->
<style id="official-theme-tokens">${theme.css.replace(/<\/style/gi, '<\\/style')}</style>
<style id="preview-framing">
  html, body { height: 100%; margin: 0; background: var(--dsw-alias-bg-base, #fff); }
  body { overflow: hidden; }
  #root { height: 100%; }
</style>
</head>
<body>
<div id="root"></div>
<script src="preview.js"></script>
</body>
</html>
`;
  fs.writeFileSync(path.join(outDir, 'index.html'), html);
}

/** Electron main process: one window, every combination captured in-process. */
const MAIN_CJS = String.raw`// @generated by desktop/scripts/preview-workbench.mjs — do not edit.
'use strict';
const {app, BrowserWindow} = require('electron');
const fs = require('node:fs');
const path = require('node:path');

const config = JSON.parse(fs.readFileSync(path.join(__dirname, 'preview-config.json'), 'utf8'));
const consoleErrors = [];
const fatal = [];
let finished = false;

function writeManifest(extra = {}) {
  const manifest = {
    generatedBy: 'desktop/scripts/preview-workbench.mjs',
    fixture: true,
    note: 'Screenshots render the synthetic fixture in desktop/tests/fixtures/workbench-preview.jsx — not a real chip run.',
    html: path.basename(config.htmlPath),
    tabs: config.tabs,
    themes: config.themes,
    sizes: config.sizes,
    results: extra.results || [],
    consoleErrors,
    pageErrors: extra.pageErrors || [],
    errors: [...fatal, ...(extra.errors || [])],
    ...extra.manifest,
  };
  fs.writeFileSync(path.join(config.outDir, 'manifest.json'), JSON.stringify(manifest, null, 2) + '\n');
  return manifest;
}

function finish(code, extra = {}) {
  if (finished) return;
  finished = true;
  if (typeof watchdog !== 'undefined') clearTimeout(watchdog);
  try {
    const manifest = writeManifest(extra);
    process.stdout.write(JSON.stringify({code, manifestPath: path.join(config.outDir, 'manifest.json'), errors: manifest.errors}) + '\n');
  } catch (error) {
    process.stdout.write(JSON.stringify({code: 1, errors: ['无法写入 manifest: ' + error.message]}) + '\n');
  }
  app.exit(code);
}

function delay(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

/** Pixel statistics prove a screenshot is actually rendered instead of blank. */
function imageStats(image) {
  const size = image.getSize();
  const bitmap = image.getBitmap();
  const stats = {
    width: size.width,
    height: size.height,
    empty: image.isEmpty(),
    rawBytes: 0,
    distinctColors: 0,
    lumaMean: 0,
    lumaStd: 0,
    blank: true,
    reason: '',
  };
  if (!bitmap || bitmap.length === 0 || size.width === 0 || size.height === 0) {
    stats.reason = 'empty bitmap';
    return stats;
  }
  const colors = new Set();
  let count = 0;
  let sum = 0;
  let sumSquares = 0;
  let min = 255;
  let max = 0;
  const stepPixels = Math.max(4, Math.floor((size.width * size.height) / 40000));
  for (let pixel = 0; pixel < size.width * size.height; pixel += stepPixels) {
    const offset = pixel * 4;
    const blue = bitmap[offset];
    const green = bitmap[offset + 1];
    const red = bitmap[offset + 2];
    const alpha = bitmap[offset + 3];
    if (alpha === 0) continue;
    colors.add(((red >> 4) << 8) | ((green >> 4) << 4) | (blue >> 4));
    const luma = 0.2126 * red + 0.7152 * green + 0.0722 * blue;
    count += 1;
    sum += luma;
    sumSquares += luma * luma;
    if (luma < min) min = luma;
    if (luma > max) max = luma;
  }
  stats.rawBytes = bitmap.length;
  stats.distinctColors = colors.size;
  if (count > 0) {
    const mean = sum / count;
    stats.lumaMean = Number(mean.toFixed(2));
    stats.lumaStd = Number(Math.sqrt(Math.max(0, sumSquares / count - mean * mean)).toFixed(2));
  }
  stats.blank = count === 0 || stats.distinctColors <= 6 || stats.lumaStd < 2 || (max - min) < 6;
  if (stats.blank) stats.reason = 'low pixel variance (distinctColors=' + stats.distinctColors + ', lumaStd=' + stats.lumaStd + ')';
  return stats;
}

function classifyConsole(args) {
  // Electron >= 31 passes one details object; older versions pass positional args.
  const first = args[0];
  if (first && typeof first === 'object' && 'message' in first) {
    return {level: String(first.level || ''), message: String(first.message || '')};
  }
  const level = args[1];
  return {level: level === 3 ? 'error' : level === 2 ? 'warning' : 'info', message: String(args[2] || '')};
}

app.commandLine.appendSwitch('force-device-scale-factor', '1');
app.disableHardwareAcceleration();

app.whenReady().then(async () => {
  const firstSize = config.sizes[0] || {width: 1440, height: 940};
  const win = new BrowserWindow({
    width: firstSize.width,
    height: firstSize.height,
    useContentSize: true,
    show: false,
    frame: false,
    backgroundColor: '#ffffff',
    webPreferences: {
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      backgroundThrottling: false,
      spellcheck: false,
    },
  });
  win.removeMenu();
  win.webContents.setBackgroundThrottling(false);
  win.webContents.setZoomFactor(1);
  win.on('page-title-updated', event => event.preventDefault());
  win.webContents.on('console-message', (...args) => {
    const {level, message} = classifyConsole(args);
    if (level === 'error') consoleErrors.push(message);
  });
  win.webContents.on('render-process-gone', (_event, details) => {
    fatal.push('render-process-gone: ' + JSON.stringify(details));
    finish(1, {errors: fatal});
  });
  win.webContents.on('did-fail-load', (_event, code, description, url) => {
    fatal.push('did-fail-load ' + code + ': ' + description + ' ' + url);
    finish(1, {errors: fatal});
  });

  try {
    await win.loadFile(config.htmlPath);
    // Wait for the fixture entry API to exist (bounded).
    const apiDeadline = Date.now() + 15000;
    let apiReady = false;
    while (!apiReady && Date.now() < apiDeadline) {
      apiReady = await win.webContents.executeJavaScript('Boolean(window.__PREVIEW__)', true).catch(() => false);
      if (!apiReady) await delay(50);
    }
    if (!apiReady) throw new Error('预览页未暴露 window.__PREVIEW__（脚本加载失败？）');
    const readyInfo = await win.webContents.executeJavaScript('window.__PREVIEW__.whenReady()', true);
    if (!readyInfo || readyInfo.status !== 'ready') {
      throw new Error('工作台未进入 ready 状态：' + JSON.stringify(readyInfo));
    }

    const results = [];
    for (const combo of config.combinations) {
      const startedAt = Date.now();
      win.setContentSize(combo.width, combo.height);
      await delay(30);
      const payload = {tab: combo.tab, theme: combo.theme, fullPage: combo.fullPage === true};
      const payloadJson = JSON.stringify(payload);
      let info = await win.webContents.executeJavaScript('window.__PREVIEW__.apply(' + payloadJson + ')', true);
      let capturedHeight = combo.height;
      if (combo.fullPage === true && info && Number.isFinite(info.contentHeight) && info.contentHeight > combo.height) {
        capturedHeight = Math.min(Math.max(info.contentHeight, combo.height), config.maxFullPageHeight || 4000);
        win.setContentSize(combo.width, capturedHeight);
        await delay(30);
        info = await win.webContents.executeJavaScript('window.__PREVIEW__.apply(' + payloadJson + ')', true);
      }
      await delay(20);
      const audit = await win.webContents.executeJavaScript('window.__PREVIEW__.audit()', true).catch(error => ({error: String(error)}));
      const image = await win.webContents.capturePage();
      const png = image.toPNG();
      fs.writeFileSync(path.join(config.outDir, combo.file), png);
      const stats = imageStats(image);
      const result = {
        tab: combo.tab,
        theme: combo.theme,
        width: combo.width,
        height: combo.height,
        fullPage: combo.fullPage === true,
        capturedWidth: stats.width,
        capturedHeight: stats.height,
        contentHeight: info && Number.isFinite(info.contentHeight) ? info.contentHeight : null,
        horizontallyScrollable: info ? info.horizontallyScrollable === true : null,
        file: combo.file,
        pngBytes: png.length,
        elapsedMs: Date.now() - startedAt,
        requestedTab: info.requested,
        selectedTab: info.selected,
        availableTabs: info.available,
        tabMissing: info.missing === true,
        renderStatus: info.status,
        pageErrors: Array.isArray(info.errors) ? info.errors : [],
        audit,
        image: stats,
      };
      results.push(result);
      if (stats.blank) fatal.push(combo.file + ': 截图空白（' + stats.reason + '）');
      if (info.status !== 'ready') fatal.push(combo.file + ': 工作台状态为 ' + info.status);
      for (const error of result.pageErrors) fatal.push(combo.file + ': 页面错误 ' + error.message);
    }
    const pageErrors = await win.webContents.executeJavaScript('window.__PREVIEW__.errors()', true).catch(() => []);
    if (Array.isArray(pageErrors)) {
      for (const error of pageErrors) fatal.push('pageerror: ' + error.message);
    }
    const failed = fatal.length > 0;
    finish(failed ? 1 : 0, {results, pageErrors: Array.isArray(pageErrors) ? pageErrors : [], errors: fatal});
  } catch (error) {
    fatal.push(error && error.stack ? error.stack : String(error));
    finish(1, {errors: fatal});
  }
});

app.on('window-all-closed', () => {
  // The window is normally closed only after finish(); guard accidental early quit.
  if (!finished) finish(1, {errors: ['window closed before capture completed']});
});

const watchdog = setTimeout(() => {
  fatal.push('capture watchdog timeout (' + config.timeoutMs + ' ms)');
  finish(1, {errors: fatal});
}, Math.max(30_000, config.timeoutMs));
`;

function writeMainCjs(outDir) {
  fs.writeFileSync(path.join(outDir, 'main.cjs'), MAIN_CJS);
}

function electronExecutable() {
  try {
    const resolved = require('electron');
    if (typeof resolved === 'string' && fs.existsSync(resolved)) return resolved;
  } catch {}
  const candidate = path.join(desktopDir, 'node_modules/electron/dist/electron.exe');
  if (!fs.existsSync(candidate)) throw new Error(`找不到 Electron 可执行文件：${candidate}`);
  return candidate;
}

function runElectron(electronPath, mainCjs, timeoutMs) {
  return new Promise(resolve => {
    const env = {...process.env};
    delete env.ELECTRON_RUN_AS_NODE;
    env.EDA_PREVIEW_HARNESS = '1';
    const child = spawn(electronPath, [mainCjs], {
      cwd: desktopDir,
      env,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      try { child.kill('SIGKILL'); } catch {}
    }, timeoutMs);
    child.stdout.on('data', chunk => { stdout += chunk.toString(); });
    child.stderr.on('data', chunk => { stderr += chunk.toString(); });
    child.on('error', error => {
      clearTimeout(timer);
      resolve({code: -1, stdout, stderr: `${stderr}\nspawn error: ${error.message}`, timedOut});
    });
    child.on('close', code => {
      clearTimeout(timer);
      resolve({code: code === null ? -1 : code, stdout, stderr, timedOut});
    });
  });
}

function formatDuration(ms) {
  return ms < 1000 ? `${ms} ms` : `${(ms / 1000).toFixed(1)} s`;
}

function readManifest(outDir) {
  const file = path.join(outDir, 'manifest.json');
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
}

/** Aggregate per-screenshot audit findings into unique, located issue lists. */
function aggregateAudits(results) {
  const collect = (key, identity) => {
    const map = new Map();
    for (const result of results) {
      const audit = result.audit;
      if (!audit || audit.error) continue;
      const where = `${result.tab}/${result.theme}/${result.width}x${result.height}`;
      for (const item of audit[key] || []) {
        const id = identity(item);
        const entry = map.get(id) || {...item, occurrences: 0, where: []};
        entry.occurrences += 1;
        if (entry.where.length < 12 && !entry.where.includes(where)) entry.where.push(where);
        map.set(id, entry);
      }
    }
    return [...map.values()].sort((left, right) => right.occurrences - left.occurrences);
  };
  const result = {
    lowContrast: collect('lowContrast', item => `${item.element}|${item.text}`),
    clipped: collect('clipped', item => `${item.element}|${item.text}`),
    overflow: collect('overflow', item => item.element),
    headerOverlap: collect('headerOverlap', item => `${item.row}|${item.first}|${item.second}`),
    brokenImages: collect('brokenImages', item => item.src),
    kpiClipping: collect('kpiClipping', item => `${item.kpi}|${item.text}`),
    navRequiresScroll: [...new Set(results.filter(item => item.audit?.navOverflow?.requiresScroll).map(item => `${item.tab}/${item.theme}/${item.width}x${item.height}`))],
    auditErrors: results.filter(item => item.audit?.error).map(item => `${item.file}: ${item.audit.error}`),
  };
  for (const key of ['lowContrast', 'clipped', 'overflow', 'headerOverlap', 'brokenImages', 'kpiClipping']) {
    result[key] = result[key].slice(0, 12);
  }
  return result;
}

/** Non-blank + status review of a finished manifest; returns a list of problems. */
function reviewManifest(manifest, options) {
  const problems = [];
  if (!manifest) return ['manifest.json 缺失或不可解析'];
  const results = Array.isArray(manifest.results) ? manifest.results : [];
  if (results.length !== options.tabs.length * options.themes.length * options.sizes.length) {
    problems.push(`截图数量 ${results.length} 与预期 ${options.tabs.length * options.themes.length * options.sizes.length} 不一致`);
  }
  for (const result of results) {
    if (!result.image || result.image.blank) problems.push(`${result.file}: 截图空白或统计缺失`);
    if (result.renderStatus !== 'ready') problems.push(`${result.file}: 渲染状态 ${result.renderStatus}`);
    if (result.tabMissing) problems.push(`${result.file}: 请求的 tab "${result.tab}" 在当前 UI 中不存在`);
    if (result.pngBytes < 4096) problems.push(`${result.file}: PNG 仅 ${result.pngBytes} 字节，疑似空白`);
    const file = path.join(options.outDir, result.file);
    if (!fs.existsSync(file)) problems.push(`${result.file}: 文件未写出`);
  }
  for (const error of manifest.errors || []) problems.push(`渲染错误：${error}`);
  for (const error of manifest.pageErrors || []) problems.push(`页面错误：${error.message || error}`);
  for (const error of manifest.consoleErrors || []) problems.push(`console error：${error}`);
  return problems;
}

/**
 * Remove artifacts from a previous preview run. Deleting the directory itself can
 * fail while a file inside it is open (editor, redirected log, Explorer preview),
 * so fall back to deleting only this harness's own generated files.
 */
function cleanOutDir(outDir) {
  try {
    fs.rmSync(outDir, {recursive: true, force: true});
    return;
  } catch {}
  const generated = new Set(['preview.js', 'index.html', 'main.cjs', 'preview-config.json', 'manifest.json']);
  let entries = [];
  try {
    entries = fs.readdirSync(outDir, {withFileTypes: true});
  } catch {}
  for (const entry of entries) {
    const owned = entry.isFile() && (generated.has(entry.name) || /^workbench-[a-z]+-(light|dark)-\d+x\d+\.png$/.test(entry.name));
    if (!owned) continue;
    try {
      fs.rmSync(path.join(outDir, entry.name), {force: true});
    } catch {}
  }
}

async function main() {
  const options = parseArgs(process.argv.slice(2));
  if (options.help) {
    process.stdout.write(`用法：node scripts/preview-workbench.mjs [--tabs=${ALL_TABS.join(',')}] [--themes=light,dark] [--sizes=1440x940,1200x900,1000x780,720x900] [--out=<dir>] [--full-page] [--strict] [--no-clean]\n`);
    return;
  }
  const startedAt = Date.now();
  // Full-page captures are a supplementary pass; keep them out of the default
  // viewport-matrix directory unless the caller chose an explicit output directory.
  if (options.fullPage && !options.outExplicit) {
    options.outDir = path.join(options.outDir, 'fullpage');
  }
  const outDir = options.outDir;
  if (options.clean) cleanOutDir(outDir);
  fs.mkdirSync(outDir, {recursive: true});

  if (!fs.existsSync(fixtureEntry)) throw new Error(`缺少预览入口：${fixtureEntry}`);
  log(`构建预览入口 ${path.relative(desktopDir, fixtureEntry).replaceAll('\\', '/')} …`);
  const bundleBytes = await bundlePreview(outDir);
  log(`preview.js ${(bundleBytes / 1024).toFixed(1)} KiB`);

  const theme = officialThemeCss();
  log(`官方主题 token 来源：${theme.source}`);
  writeIndexHtml(outDir, theme);
  writeMainCjs(outDir);

  const combinations = [];
  for (const size of options.sizes) {
    for (const themeName of options.themes) {
      for (const tab of options.tabs) {
        combinations.push({
          tab,
          theme: themeName,
          width: size.width,
          height: size.height,
          fullPage: options.fullPage,
          file: `workbench-${tab}-${themeName}-${size.label}.png`,
        });
      }
    }
  }
  const config = {
    htmlPath: path.join(outDir, 'index.html'),
    outDir,
    timeoutMs: options.timeoutMs,
    fullPage: options.fullPage,
    maxFullPageHeight: options.maxFullPageHeight,
    tabs: options.tabs,
    themes: options.themes,
    sizes: options.sizes.map(size => size.label),
    combinations,
  };
  fs.writeFileSync(path.join(outDir, 'preview-config.json'), JSON.stringify(config, null, 2) + '\n');

  // Fail fast with an explicit diagnostic instead of a blank Electron window.
  const electronPath = electronExecutable();
  log(`Electron：${electronPath}`);
  log(`捕获矩阵：${options.tabs.length} tabs × ${options.themes.length} themes × ${options.sizes.length} sizes = ${combinations.length} 张截图`);
  const run = await runElectron(electronPath, path.join(outDir, 'main.cjs'), options.timeoutMs);
  const manifest = readManifest(outDir);
  const problems = reviewManifest(manifest, options);
  if (run.timedOut) problems.push(`Electron 捕获超时（>${formatDuration(options.timeoutMs)}）`);
  if (run.code !== 0) problems.push(`Electron 退出码 ${run.code}`);
  if (run.stderr.trim() !== '' && run.code !== 0) log(`Electron stderr:\n${run.stderr.trim().split('\n').slice(-20).join('\n')}`);

  const strictProblems = problems.filter(problem => options.strict || !problem.includes('不存在'));
  const blocking = options.strict ? problems : strictProblems;
  const results = manifest?.results || [];
  const blank = results.filter(result => !result.image || result.image.blank).map(result => result.file);
  const missingTabs = [...new Set(results.filter(result => result.tabMissing).map(result => result.tab))];
  const horizontalOverflow = [...new Set(results.filter(result => result.horizontallyScrollable).map(result => `${result.tab}/${result.theme}/${result.width}x${result.height}`))];
  const belowFold = [...new Set(results.filter(result => Number.isFinite(result.contentHeight) && result.contentHeight > result.height + 2).map(result => result.tab))];
  const audit = aggregateAudits(results);
  const summary = {
    ok: blocking.length === 0,
    fixture: true,
    note: '所有截图渲染的是 desktop/tests/fixtures/workbench-preview.jsx 的合成数据，不是真实芯片运行。',
    outDir: path.relative(desktopDir, outDir).replaceAll('\\', '/'),
    manifest: path.relative(desktopDir, path.join(outDir, 'manifest.json')).replaceAll('\\', '/'),
    electron: electronPath,
    themeTokens: theme.source,
    fullPage: options.fullPage,
    matrix: {
      tabs: options.tabs,
      themes: options.themes,
      sizes: config.sizes,
      screenshots: combinations.length,
      captured: results.length,
    },
    missingTabs,
    blankScreenshots: blank,
    horizontalOverflow,
    tabsWithBelowFoldContent: belowFold,
    audit,
    representative: results.slice(0, 4).map(result => ({
      file: result.file,
      tab: result.selectedTab,
      theme: result.theme,
      size: `${result.width}x${result.height}`,
      capturedSize: `${result.capturedWidth}x${result.capturedHeight}`,
      distinctColors: result.image?.distinctColors,
      lumaStd: result.image?.lumaStd,
    })),
    warnings: missingTabs.length > 0
      ? [`当前 UI 尚无这些 tab：${missingTabs.join(', ')}（对应截图落到默认 tab；--strict 会将其视为失败）`]
      : [],
    problems: blocking,
    durationMs: Date.now() - startedAt,
  };
  if (!summary.ok) {
    log('预览捕获存在阻塞问题：');
    for (const problem of blocking) log(` - ${problem}`);
  }
  log(`完成：${results.length} 张截图，${formatDuration(summary.durationMs)}，输出目录 ${summary.outDir}`);
  process.stdout.write(JSON.stringify(summary, null, 2) + '\n');
  if (!summary.ok) process.exitCode = 1;
}

main().catch(error => {
  log(error?.stack || error?.message || String(error));
  process.stdout.write(JSON.stringify({ok: false, error: error?.message || String(error)}, null, 2) + '\n');
  process.exitCode = 1;
});

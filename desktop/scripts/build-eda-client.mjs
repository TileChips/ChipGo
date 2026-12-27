#!/usr/bin/env node
// Assemble the managed DSH runtime, Workbench and Electron preload.
// Usage:
//   node scripts/build-eda-client.mjs           # one production build into lib/client.js
//   node scripts/build-eda-client.mjs --watch   # rebuild on src/ changes
//   node scripts/build-eda-client.mjs --check   # verify lib/client.js is current
//
// DSH adaptations are applied only to a separate, locked runtime.
import fs from 'node:fs';
import {stageRuntime} from './stage-dsh-runtime.mjs';
import {stageWorkbench, verifyWorkbench} from './stage-workbench.mjs';
import {snapshotTree, verifyTree} from './verify-clean-tree.mjs';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {build} from 'esbuild';
import {compile, compileLayoutViewer} from '../../plugins/dsh/workbench/build.mjs';
import {compileTrajectoryKeyboard, compileTerminalKeyboard, readPinnedClient, replaceOne} from './build-dsh-keyboard.mjs';
import {compileChipGOPresets} from './build-dsh-agent-presets.mjs';
import {adaptBuildGlob} from './adapt-build-glob.mjs';

const scriptDir = path.dirname(fileURLToPath(import.meta.url));
const desktopDir = path.resolve(scriptDir, '..');
const packageDir = path.join(desktopDir, '../plugins/dsh/workbench');
const srcDir = path.join(packageDir, 'src');
const outFile = path.join(packageDir, 'lib/client.js');

function writeIfChanged(file, text) {
  const previous = fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : null;
  if (previous === text) return false;
  fs.mkdirSync(path.dirname(file), {recursive: true});
  fs.writeFileSync(file, text);
  return true;
}

// Keep the workspace and access checks in requestWorkspaceDelete. Offer the
// validated request to ChipGO before falling back to the upstream dialog.
function compileWorkspaceDelete() {
  const {bundle,output,licensed}=readPinnedClient(desktopDir,'workspace-client');
  const anchor='workspaceActionRequest.set({ action: "delete", workspaceId, displayTitle: displayTitle2 });';
  return output(licensed(replaceOne(bundle,anchor,`if (window.dispatchEvent(new CustomEvent("chipgo-request-project-delete", {
    cancelable:true,detail:{workspaceId,title:displayTitle2}
  }))) ${anchor}`)));
}

function compileModelSelection() {
  const {bundle: upstream, output, licensed} = readPinnedClient(desktopDir, 'model-selection-client');
  let bundle = replaceOne(upstream, 'if (!available) return null;\n\t\t\tconst show = () => {', 'const show = (modelsOnly = false) => {');
  bundle = replaceOne(bundle, 'if (currentChoice === void 0) paneFocus.current = "drill";\n\t\t\t\tsetPane(currentChoice === void 0 ? MODEL_PANE : ROOT_PANE);', `const modelPane = modelsOnly || currentChoice === void 0;
        if (modelPane) paneFocus.current = "drill";
        setPane(modelPane ? MODEL_PANE : ROOT_PANE);`);
  bundle = replaceOne(bundle, 'const drill = (next) => {', `(0, react.useLayoutEffect)(() => {
        const root = rootRef.current;
        if (!root || !available || locked) return;
        const command = event => {
          if (event.detail === "open") show(true);
          if (event.detail === "close") close(true);
        };
        root.addEventListener("chipgo-model-menu", command);
        return () => root.removeEventListener("chipgo-model-menu", command);
      });
      if (!available) return null;
      const drill = (next) => {`);
  for (const [part, attribute] of [['root','data-eda-model-selector'], ['menu','data-eda-model-menu'], ['groups','data-eda-model-list']]) {
    const anchor = {
      root:'className: ModelSelect_module_css_default.root,',
      menu:'className: clsx(ModelSelect_module_css_default.menu, (pane.kind === "root" || pane.kind === "detail") && ModelSelect_module_css_default.settingsMenu),',
      groups:'className: clsx(ModelSelect_module_css_default.groups, "scrollable"), role: "menu",',
    }[part];
    bundle = replaceOne(bundle, anchor, `${anchor}\n              "${attribute}": "",`);
  }
  bundle = replaceOne(bundle, 'children: t(choices.length === 0 ? "empty.models" : "search.empty")',
    `children: choices.length ? t("search.empty") : [t("empty.models"), (0, react_jsx_runtime.jsx)("button", {
      type:"button", "data-cm-configure-model":"",
      onClick:()=>{ close(); window.dispatchEvent(new Event("chipgo-open-models")); },
      children:document.documentElement.lang.startsWith("zh") ? "配置模型" : "Configure models"
    },"configure")]`);
  return output(licensed(bundle));
}

function buildOverrides(check) {
  adaptBuildGlob(desktopDir,check);
  stageRuntime({check, refresh:args.includes('--refresh-adapters')});
  for (const {file, text} of [compileTrajectoryKeyboard(desktopDir), ...compileTerminalKeyboard(desktopDir), compileChipGOPresets(desktopDir), compileWorkspaceDelete(), compileModelSelection()]) {
    if (check) {
      if (!fs.existsSync(file) || fs.readFileSync(file, 'utf8') !== text) {
        throw Error(`${path.relative(desktopDir, file)} is stale; run npm run build:eda-client`);
      }
    } else writeIfChanged(file, text);
  }
}

async function buildOnce({check}) {
  const started = Date.now();
  const workbenchOnly = args.includes('--workbench');
  if (!workbenchOnly) buildOverrides(check);
  const layoutViewerFile = path.join(packageDir, 'lib/layout-window.js');
  const layoutViewerText = await compileLayoutViewer();
  if (check) {
    if (!fs.existsSync(layoutViewerFile) || fs.readFileSync(layoutViewerFile, 'utf8') !== layoutViewerText) {
      throw Error('layout viewer bundle is stale; run npm run build:eda-client');
    }
  } else writeIfChanged(layoutViewerFile, layoutViewerText);
  if (!workbenchOnly) {
    const preloadFile = path.join(desktopDir, 'src/preload.bundle.cjs');
    const preload = await build({absWorkingDir: desktopDir, entryPoints: [path.join(desktopDir, 'src/preload.cjs')], bundle: true, platform: 'node', format: 'cjs', external: ['electron'], write: false});
    const preloadText = preload.outputFiles[0].text;
    if (check) {
      if (!fs.existsSync(preloadFile) || fs.readFileSync(preloadFile, 'utf8') !== preloadText) throw Error('preload bundle is stale; run npm run build:eda-client');
    } else writeIfChanged(preloadFile, preloadText);
  }
  const text = await compile();
  if (check) {
    const current = fs.existsSync(outFile) ? fs.readFileSync(outFile, 'utf8') : '';
    if (current !== text) {
      console.error('[eda-client] lib/client.js is stale; run node scripts/build-eda-client.mjs');
      process.exitCode = 1;
      return false;
    }
    verifyWorkbench();
    console.log('[eda-client] lib/client.js is up to date');
    return true;
  }
  const changed = writeIfChanged(outFile, text);
  stageWorkbench();
  console.log(`[eda-client] ${changed ? 'wrote' : 'unchanged'} lib/client.js (${(text.length / 1024).toFixed(1)} KiB) in ${Date.now() - started} ms`);
  return true;
}

async function watch() {
  await buildOnce({check: false});
  let timer = null;
  const rebuild = () => {
    clearTimeout(timer);
    timer = setTimeout(() => {
      buildOnce({check: false}).catch(error => console.error('[eda-client] rebuild failed:', error.message));
    }, 80);
  };
  fs.watch(srcDir, {recursive: true}, rebuild);
  for(const name of ['keyboard.mjs','actions.mjs'])fs.watch(path.join(desktopDir,'src/trajectory-client',name),rebuild);
  fs.watch(path.join(scriptDir, 'build-dsh-keyboard.mjs'), () => {
    console.log('[eda-client] keyboard adapters changed; restart the watcher to reload them');
  });
  console.log(`[eda-client] watching ${path.relative(desktopDir, srcDir)} for changes (Ctrl+C to stop)`);
}

const args = process.argv.slice(2);
if (args.includes('--watch')) {
  await watch();
} else {
  // Full-tree hashing belongs to verification, not each interactive startup.
  const before = args.includes('--check') || args.includes('--verify-clean') ? snapshotTree(desktopDir) : null;
  await buildOnce({check: args.includes('--check')});
  if (before) verifyTree(before, snapshotTree(desktopDir));
}

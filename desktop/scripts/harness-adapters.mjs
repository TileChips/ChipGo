import fs from 'node:fs';
import path from 'node:path';
import {createHash} from 'node:crypto';
import {Script} from 'node:vm';
import {normalizeClient, replaceOne} from './build-dsh-keyboard.mjs';
import {brandClientCopy} from './build-client-brand.mjs';
import hashes from './client-adapters.json' with {type: 'json'};
import manifest from '../runtime/dsh/package.json' with {type: 'json'};

function region(source, from, until, replacement) {
  const start = source.indexOf(from);
  const end = source.indexOf(until, start + from.length);
  if (start < 0 || end < 0) throw Error('Review DSH region ' + from);
  return source.slice(0, start) + replacement + source.slice(end);
}

function account(source) {
  const settings =
    'ctx.remoteAccess.whenAccess("account/watch", () => ctx.slots.inject("settings.section", ';
  const launcher =
    'ctx.remoteAccess.whenAccess("account/watch", () => ctx.slots.inject("settings.launcher", ';
  source = region(source, launcher, '\n', '');
  const registration = source.match(
    /unregister \?\?= (ctx\.slots\.register\(.*?, AccountSection\));/,
  );
  if (!registration) throw Error('Missing DSH account settings');
  return region(
    source,
    settings,
    '\n  }',
    settings + '() => ' + registration[1].replace('order: -10', 'order: 80') + '));',
  );
}

function chat(source) {
  const icon = `function RunningWafer() {
      return (0, react_jsx_runtime.jsx)("span", {className:"eda-thinking-wafer", "aria-hidden":"true"});
    }`;
  let bundle = region(source, 'function RunningWhaleTail()', 'const RunningStatus =', icon + '\n');
  bundle = replaceOne(bundle, '(RunningWhaleTail, {})', '(RunningWafer, {})');
  for (const [key, oldText, newText] of [
    ['chat.deepDiving', '深度求索中', 'ChipGO 正在思考'],
    [
      'chat.deepDivingFor',
      '深度求索中，用时 {duration} ···',
      'ChipGO 正在思考，用时 {duration}',
    ],
    ['chat.deepDiving', 'Deep diving', 'ChipGO is thinking'],
    [
      'chat.deepDivingFor',
      'Deep diving for {duration} ···',
      'ChipGO is thinking for {duration}',
    ],
  ]) {
    const entry = (text) => JSON.stringify(key) + ': ' + JSON.stringify(text);
    bundle = replaceOne(bundle, entry(oldText), entry(newText));
  }
  bundle = region(
    bundle,
    'openFile: async (path, options) => {',
    'resolveFilePath: sessionFilePath',
    'openFile: async (path, options) => ctx.get("chipgoDocuments").openPath(sessionId,path,options?.line), ',
  );
  bundle = region(
    bundle,
    'if (linkOpening.getSnapshot() === "sidebar"',
    'window.open(url, "_blank", "noopener,noreferrer");',
    '',
  );
  bundle = replaceOne(bundle, '(FileOpenErrorDialog, {', '(ChipGOFileNotice, {');
  return region(
    bundle,
    'function FileOpenErrorDialog(',
    'const SIMPLE_ESCAPES =',
    `function ChipGOFileNotice({message,busy,onClose,onRetry,t}){
      const jsx=react_jsx_runtime.jsx;
      return react_jsx_runtime.jsxs("aside",{className:"eda-card eda-chat-file-notice",role:"alert",children:[
        jsx("span",{children:message}),
        jsx("button",{type:"button",className:"eda-btn eda-btn-sm",disabled:busy,onClick:onRetry,children:t("retry")}),
        jsx("button",{type:"button",className:"eda-btn eda-btn-sm",onClick:onClose,children:t("close")})
      ]});
    }
    `,
  );
}

function desktopSurfaces(patch) {
  patch('deliverables', (source) => {
    source = region(
      source,
      'const inject = [',
      'ctx.uiConversation.events.register(deliverablesDefinition);',
      'const inject=["locale","uiConversation"]; function apply(ctx){ ',
    );
    return region(
      source,
      'ctx.slots.inject("conversation.chat.turnTail"',
      'ctx.provide("chatFileMentions"',
      'const t=ctx.locale.bind(NS); ',
    );
  });
  patch('schedule', (source) => {
    if (source.includes('data-cm-schedule-create')) return source;
    return replaceOne(
      source,
      'className: TaskManagerPage_module_css_default.creationActions,',
      'className: TaskManagerPage_module_css_default.creationActions, "data-cm-schedule-create":"", hidden:status==="ready" && rows.length===0,',
    )
      .replace(
        'No tasks yet. Tasks created in your sessions appear here.',
        'Create a task in chat, for example “Summarize the latest timing report every Monday.”',
      )
      .replace(
        '还没有自动化任务，在会话中创建的任务会显示在这里',
        '在对话中创建任务，例如“每周一汇总最新的时序报告”。',
      );
  });
  patch('settings-models', (source) => {
    if (!source.includes('data-cm-defer-model')) {
      source = replaceOne(
        source,
        '!state.writable && state.status === "ready" ?',
        `
        document.body.hasAttribute("data-cm-first-model") && (0, react_jsx_runtime.jsx)("button", {
          type:"button", "data-cm-defer-model":"",
          onClick:()=>window.dispatchEvent(new Event("chipgo-defer-model")),
          children:document.documentElement.lang.startsWith("zh") ? "稍后配置，先浏览工作区" : "Explore workspace first"
        }),
        !state.writable && state.status === "ready" ?`,
      );
    }
    source = region(source, 'const deepSeekOnboardingInjected =', 'ctx.effect(() => {', '');
    return source
      .replace('welcomeController.dispose();', '')
      .replace(/^.*ctx\.slots\.inject\("settings.onboarding".*$/gm, '');
  });
  patch('sidebar-right', (source) => {
    // DSH rejects ready when a view releases its own reference mid-open.
    // Only a view that still owns its reference can fail to open.
    const openingError = 'console.error("Sidebar Session opening failed:", error);';
    source = replaceOne(source, openingError, 'if (!this.disposed) ' + openingError);
    // Let the product reader own close and fullscreen shortcuts when it has focus.
    const focused = 'const target = sidebar.focusedTarget(element);';
    const readerCommand = `const reader=element?.closest("[data-eda-file-sidebar]");
      if(reader){
        if(kind==="close" || kind==="fullscreen")return {status:"handled",run:()=>reader.dispatchEvent(new CustomEvent("chipgo-file-command",{detail:kind}))};
        return {status:"blocked",reason:t("command.noFocus")};
      }
      `;
    if (!source.includes(focused)) throw Error('Missing DSH sidebar command');
    source = source.replaceAll(focused, readerCommand + focused);
    const start = source.lastIndexOf(
      'ctx.effect(() => {',
      source.indexOf('const handle = createSidebarRightStore'),
    );
    const end = source.indexOf('}, "ui-sidebar-right: seats and shipped tab type");', start);
    if (start < 0 || end < 0) throw Error('Native right dock registrations changed');
    const seat =
      '/* ChipGO file sidebar seat */\nctx.effect(()=>ctx.slots.inject("rightbar",()=>ctx.slots.register({name:"rightbar"},()=>null)));';
    const bundle =
      source.slice(0, start) +
      seat +
      source.slice(end + '}, "ui-sidebar-right: seats and shipped tab type");'.length);
    return bundle;
  });
}

function conversation(source) {
  source = replaceOne(
    source,
    '发消息或创建任务, / 调用指令, @ 文件或对话',
    '发消息或创建任务，/ 调用指令，@ 文件或对话',
  );
  // ChipGO supplies the entire wordmark. Keep the native stack and composer geometry.
  source = region(
    source,
    'const HERO_SWIM_UP_PATH =',
    'function ConversationSessionView(',
    `function HeroShell({ renderSlot }) {
    const { jsx, jsxs } = react_jsx_runtime;
    const css = HeroShell_module_css_default;
    const mark = renderSlot("conversation.hero.brand.mark", { size: 34 });
    return jsx("div", { className: css.root, children: jsxs("div", { className: css.stack, children: [
      jsx("div", { className: css.headline, children: mark }),
      jsx("div", { className: css.body })
    ] }) });
  }
  `,
  );
  return replaceOne(
    source,
    '(HeroShell, { t: t2, renderSlot, headline: props.headline, standalone: props.variant !== "embedded" })',
    '(HeroShell, { renderSlot })',
  );
}

function sessionPanel(source) {
  // The project lives in the ChipGO sidebar. Keep native activity providers and folds.
  source = region(
    source,
    'function EnvironmentSection(',
    'function isIslandOngoing(',
    `function hasPanelContent(sections, byActivity) {
    return sections.some(section => section.kind !== "activity" || byActivity?.get(section.id)?.length > 0);
  }
  `,
  );
  source = region(source, 'const DEFAULT_WORKSPACE_DIRECTORY =', 'var ActivityStatusIcon_module_css_default =', '');
  source = region(source, 'const NO_ENVIRONMENTS =', 'const inject =', '');
  source = replaceOne(
    source,
    'const inject = ["slots", "locale", "remote", "uiResponsive"];',
    'const inject = ["slots", "locale", "uiResponsive"];',
  );
  source = replaceOne(source, 'const t = ctx.locale.bind(NS);', '');
  source = region(source, 'const host = { getSnapshot: () => ctx.remote.$host', 'ctx.slots.registerFactory({ name: "conversation.session.panel.fold"', '');
  source = region(source, 'ctx.slots.inject("conversation.session.panel.section",', '\n  }\n  exports.apply = apply;', '');
  // Subscribe even when empty so the first activity mounts the panel and its dock probe.
  const probe = 'return (0, react_jsx_runtime.jsxs)(react_jsx_runtime.Fragment, { children: [(0, react_jsx_runtime.jsx)("span", { ref: probeRef,';
  source = replaceOne(source, probe, `if (!hasPanelContent(sections, itemsByActivity)) return null;
    ${probe}`);
  source = replaceOne(source, 'glowController.current = null;\n      };\n    }, []);', 'glowController.current = null;\n      };\n    }, [available]);');
  source = replaceOne(source, '[hasRunning, reducedMotion]);', '[available, hasRunning, reducedMotion]);');
  return replaceOne(source, 'const labelledBy = summarized ?', 'if (!available) return null;\n    const labelledBy = summarized ?');
}

function settingsNavigation(source) {
  source = replaceOne(
    source,
    'onSelect(row.id);',
    'if (row.id === "feedback") window.dispatchEvent(new Event("chipgo-open-feedback")); else onSelect(row.id);',
  );
  const anchor = 'function navIcon(id) {';
  const adapted = `${anchor}
			if (id === "feedback" || id === "prompt-templates") return (0, react_jsx_runtime.jsx)("svg", {
				className: SettingsRoot_module_css_default.navIcon,
				"data-eda-feedback-icon": id === "feedback" ? "" : undefined,
				"aria-hidden": "true",
				width: 16, height: 16, viewBox: "0 0 24 24",
				fill: "none", stroke: "currentColor", strokeWidth: 1.7, strokeLinecap: "round", strokeLinejoin: "round",
				children: (0, react_jsx_runtime.jsx)("path", { d: id === "prompt-templates" ? "M14 3H6a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V9Zm0 0v6h6M8 13h8M8 17h5" : "M20.5 11.5a8 8 0 0 1-11.7 7.1L4 20l1.4-4.4A8 8 0 1 1 20.5 11.5ZM8.5 11.5h7m-7-3.5H13" })
			});`;
  return replaceOne(source, anchor, adapted);
}

function workspace(source) {
  const anchor = 'const timeout = AbortSignal.timeout(this.config.documentsLookupTimeoutMs);';
  const adapted = `const chipgoDirectory = process.env.CHIPGO_DEFAULT_CONVERSATION_DIR;
        if (chipgoDirectory) {
          signal.throwIfAborted();
          return validateDocumentsDirectory(chipgoDirectory);
        }
        ${anchor}`;
  return replaceOne(source, anchor, adapted);
}

const digest = (text) => createHash('sha256').update(text).digest('hex');
function visitAdapters(adapt) {
  const patch = (name, edit) => adapt('dsh-client-ui-' + name, 'client', edit);
  // DSH separates the schema list from the presentation waterfall. Expose
  // this step's detached schemas to ChipGO while preserving native execution,
  // declaration identity checks and the independent tools.guard policy.
  adapt('dsh-system-prompt', 'index', (source) => {
    const assembly = 'const assembly = { sections,';
    let text = replaceOne(source, assembly, 'const assembly = { tools, sections,');
    for (const next of [
      '() => []',
      '(retry) => this.systemUpdates(session, renderedSections, retry)',
    ]) {
      text = replaceOne(
        text,
        `...presentation, tools, systemUpdates: ${next}`,
        `...presentation, tools: presentation.tools, systemUpdates: ${next}`,
      );
    }
    return text;
  });
  adapt('dsh-api-workspace-controller', 'index', workspace);
  for (const entry of ['index', 'client']) {
    adapt('dsh-client-ui-theme', entry, (s) =>
      replaceOne(
        replaceOne(s, 'default: 14', 'default: 16'),
        'const DEFAULT_FONT_SIZE = 14;',
        'const DEFAULT_FONT_SIZE = 16;',
      ),
    );
    adapt('dsh-client-ui-chat', entry, (s) => {
      const field = 'union([...TRANSCRIPT_VIEW_SETTING_VALUES]).loose()';
      s = replaceOne(
        s,
        'const DEFAULT_TRANSCRIPT_VIEW_MODE = "detailed";',
        'const DEFAULT_TRANSCRIPT_VIEW_MODE = "standard";',
      );
      s = replaceOne(
        s,
        field,
        'union([...TRANSCRIPT_VIEW_SETTING_VALUES]).default(DEFAULT_TRANSCRIPT_VIEW_MODE).loose()',
      );
      return entry === 'client' ? chat(s) : s;
    });
  }
  patch('conversation', conversation);
  patch('session-panel', sessionPanel);
  patch('settings-account', account);
  patch('settings-general', settingsNavigation);
  // Keep lookup by package and original translations, plus the labels shown in @ mentions.
  patch('plugin-manager', (source) =>
    replaceOne(
      source,
      'search: [bundle.name, ...localizedValues(bundle.meta?.title),',
      'search: [bundle.name, title, description ?? "", ...localizedValues(bundle.meta?.title),',
    ),
  );
  desktopSurfaces(patch);
}

function transformAdapter(raw, pkg, entry, edit) {
  const client = entry === 'client';
  const output = edit(client ? normalizeClient(raw) : raw);
  return client ? brandClientCopy(output, pkg) : output;
}

// Apply only trusted, local text transforms in memory. Missing anchors require
// review, even when upstream may already implement the desired behavior.
export function previewAdapters(install, changed) {
  const rows = [];
  visitAdapters((pkg, entry, edit) => {
    const file = pkg + '/lib/' + entry + '.js';
    if (!changed.has(file)) return;
    const raw = fs.readFileSync(path.join(install, 'node_modules/@deepseek-ai', file), 'utf8')
      .replaceAll('\r\n', '\n');
    try {
      const output = transformAdapter(raw, pkg, entry, edit);
      rows.push({file, status: output === raw ? 'review-removal' : 'applicable'});
    } catch (error) {
      rows.push({file, status: 'blocked', reason: error.message.slice(0, 240)});
    }
  });
  return rows;
}

export function adaptHarness(desktop, {check, refresh}) {
  const root = path.join(desktop, 'node_modules/@deepseek-ai');
  const version = manifest.dependencies['@deepseek-ai/dsh'];
  const fingerprints = {};
  const pending = [];
  const adapt = (pkg, entry, edit) => {
    const filename = `${pkg}/lib/${entry}.js`;
    const file = path.join(root, filename);
    if (JSON.parse(fs.readFileSync(path.join(root, pkg, 'package.json'))).version !== version)
      throw Error('DSH package version mismatch: ' + pkg);
    const raw = fs.readFileSync(file, 'utf8').replaceAll('\r\n', '\n');
    const actual = digest(raw);
    const previous = hashes[filename];
    if (!refresh && previous?.adapted === actual) return;
    if (
      check ||
      (!refresh && previous?.source !== actual) ||
      (refresh && previous?.adapted === actual)
    )
      throw Error('Unexpected DSH file, reinstall clean dependencies and rebuild: ' + filename);
    const result = transformAdapter(raw, pkg, entry, edit);
    if (entry === 'client') new Script(result, {filename});
    fingerprints[filename] = {source: actual, adapted: digest(result)};
    pending.push([file, result]);
    if (!refresh && previous.adapted !== digest(result))
      throw Error('Review DSH adapter output: ' + filename);
  };
  visitAdapters(adapt);
  if (refresh)
    fs.writeFileSync(
      new URL('./client-adapters.json', import.meta.url),
      JSON.stringify(fingerprints, null, 2) + '\n',
    );
  for (const [file, text] of pending) fs.writeFileSync(file, text);
}

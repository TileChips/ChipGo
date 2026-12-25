// ChipGO browser half for the official DeepSeek Harness web client.
//
// This is the `exports["./client"]` entry the official client-module loader materializes.
// The product intentionally exposes one EDA workbench surface; legacy panel and
// composer-dock contributions are not registered.
import themeCss from './theme.css';
import React from 'react';
import {LoadedComponents} from './loaded-components.jsx';
import css from './client.css';
import workbenchCss from './workbench.css';
import readabilityCss from './readability.css';
import glassCss from './glass.css';
import liquidGlassCss from './liquid-glass.css';
import surfaceCss from './surface-layout.css';
import rightbarCss from './rightbar-layout.css';
import chipgoUiCss from './chipgo-ui.css';
import {installRightbarLayout} from './rightbar-layout.js';
import {createSurfaceNavigation, WORKBENCH_ID} from './surface-navigation.mjs';
import {ConversationLeading, createConversationExecutionFeed, EdaToolCallCard, TrajectoryPhaseBands} from './execution-conversation.jsx';
import {TrajectoryToolList} from './trajectory-tool-list.jsx';
import {EDA_TOOL_NAMES} from './execution-format.mjs';
import {installLiquidGlass} from './liquid-glass.js';
import {installAppearance} from './appearance.js';
import {AppearanceSettings} from './appearance.jsx';
import {EdaBrandMark, EdaBrandName, EdaHeroBrand} from './brand.jsx';
import {PromptTemplates} from './prompt-templates.jsx';
import {desktopBridge, errorMessage, hasDesktopBridge, loadBootstrap, loadSettings} from './bridge.js';
import {installDefaultWorkspace} from './default-workspace.mjs';
import {getDeletedSessionIds, getSessionProject, markDeletedSession, setSessionProject} from './eda-session.js';
import {createMissionActions} from './mission-actions.mjs';
import {createConversationPrefetch} from './workbench-cache.mjs';
import {visibleSessionCatalog} from './session-choices.mjs';
import {en, zh} from './locales.js';
import {lz,setEdaTranslator} from './i18n.js';
import {createSessionDelete} from './session-delete.jsx';
import {ConversationHeaderActions} from './surface-header-actions.jsx';
import {ConversationFileSidebar, createConversationFileSidebar} from './conversation-file-sidebar.jsx';
import {createUpdateNotice} from './update.jsx';
import {createModelSetup} from './model-setup.jsx';
import {createSettingsFeedback, SettingsLauncher} from './settings-feedback.jsx';
import {SettingsPanel} from './panels.jsx';
import {installPresentation,openSourceFromChat,openTaskFromSurface,openTutorialTab} from './presentation.js';
import {createPicoTutorial, PicoTutorial} from './pico-tutorial.jsx';
import picoTutorialCss from './pico-tutorial.css';
import {installKeyboard} from './keyboard.js';
import keyboardCss from './keyboard.css';
import executionCss from './execution.css';
import glassRefineCss from './glass-refine.css';
import optimizationCss from './optimization.css';
import unifyCss from './glass-unify.css';
import chartCss from './chart.css';
import tablesCss from './tables.css';
import fileReaderCss from './file-reader.css';
import {TurnFiles} from './turn-files.jsx';
import manualCss from './manual-library.css';
import {
  EdaWorkbenchPage,
  createWorkbenchLoader,
} from './workbench.jsx';

/** npm package identity: must match package.json `name` and package.json `dsh.client`. */
const PACKAGE = '@agentic-eda/dsh-client-ui-eda';
/** Reported in diagnostics and the plugin header. */
const VERSION = '0.6.0';
/** Locale namespace owned by this plugin. */
const NS = 'eda';

/**
 * Inject this bundle's stylesheet once per page as the official owned style tag.
 * Runs at factory materialization (module body), like the generated official bundles.
 */
function injectStyles() {
  if (typeof document === 'undefined') return;
  const tagId = `${PACKAGE}/client.css`;
  const selector = `style[data-plugin-css=${JSON.stringify(tagId)}]`;
  if (document.querySelector(selector) !== null) return;
  const tag = document.createElement('style');
  tag.dataset.plugin = PACKAGE;
  tag.dataset.pluginCss = tagId;
  tag.textContent = themeCss+'\n'+css+'\n'+workbenchCss+'\n'+readabilityCss+'\n'+glassCss+'\n'+liquidGlassCss+'\n'+surfaceCss+'\n'+rightbarCss+'\n'+chipgoUiCss+'\n'+keyboardCss+'\n'+executionCss+'\n'+glassRefineCss+'\n'+optimizationCss+'\n'+unifyCss+'\n'+fileReaderCss+'\n'+chartCss+'\n'+tablesCss+'\n'+manualCss+'\n'+picoTutorialCss;
  document.head.appendChild(tag);
}
injectStyles();

/**
 * Publish activation facts for diagnostics and the desktop UI test.
 * @param {object} extra - fields merged into the current diagnostic record.
 */
export function publishDiagnostics(extra) {
  globalThis.__EDA_DSH_CLIENT__ = {
    active: true,
    version: VERSION,
    package: PACKAGE,
    slots: ['sidebar.brand.mark', 'sidebar.brand.name', 'main', 'conversation.header.leading', 'conversation.session.header.actions', 'sidebar.workspaces.session.menu.item', 'sidebar.workspaces.session.row.action', 'shell.overlay'],
    ...extra,
  };
}

export const name = 'eda-client';

/**
 * Cordis services that must be present before this plugin activates.
 *
 * The workbench uses the optional Remote when available and falls back to native
 * projections. The right sidebar service owns session tools and their focus.
 */
export const inject = ['slots', 'layout', 'locale', 'remote', 'uiWorkspace', 'workspaces', 'sessions', 'uiSession','uiSession.sessionStatus', 'conversation', 'theme', 'shortcuts', 'sidebarRight', 'inputTriggers', 'uiConversation'];

export function apply(ctx) {
  const t = ctx.locale.bind(NS);
  ctx.effect(() => installAppearance(ctx), 'chipgo: appearance');
  ctx.effect(() => installLiquidGlass(), 'chipgo: optical material');
  ctx.effect(() => installRightbarLayout(), 'chipgo: right sidebar layout');
  ctx.effect(() => installDefaultWorkspace(ctx, loadSettings), 'eda-client: default workspace');
  ctx.effect(() => {
    const showError = event => window.alert(t('wbpanel.settings.defaultWorkspaceFailed') + '\n' + event.detail);
    window.addEventListener('eda-default-workspace-error', showError);
    return () => window.removeEventListener('eda-default-workspace-error', showError);
  }, 'eda-client: workspace errors');
  setEdaTranslator(t);
  ctx.effect(() => desktopBridge()?.onSessionDeleted?.(markDeletedSession), 'chipgo: native session deletion');
  const sessionDelete = createSessionDelete({ctx, t});
  ctx.effect(()=>{
    if (!hasDesktopBridge()) return;
    const open=event=>{
      event.preventDefault();
      sessionDelete.request(event.detail.workspaceId,event.detail.title,'project');
    };
    window.addEventListener('chipgo-request-project-delete',open);
    return ()=>window.removeEventListener('chipgo-request-project-delete',open);
  },'chipgo: workspace delete confirmation');
  const updateNotice = createUpdateNotice({t});
  const modelSetup = hasDesktopBridge() ? createModelSetup(ctx) : null;
  const feedback = createSettingsFeedback();

  ctx.effect(() => ctx.locale.register(NS, {zh, en}), 'eda-client: dictionaries');
  // The built-in Workspace delete dialog uses the same registry command after confirmation.
  ctx.effect(() => {
    if (!hasDesktopBridge()) return;
    const locale = ctx.locale;
    const translate = locale.translate;
    locale.translate = function(namespace, key, params) {
      if (namespace === 'workspace' && key === 'delete.desc') {
        const title = params?.name ?? '';
        return locale.getSnapshot().active.startsWith('zh')
          ? `将永久删除“${title}”中的对话及其 ChipGO 运行产物。保留项目源文件。`
          : `Permanently delete all conversations and their ChipGO run artifacts in “${title}”. Project source files are kept.`;
      }
      return translate.apply(this, arguments);
    };
    return () => { locale.translate = translate; };
  }, 'eda-client: workspace deletion wording');

  // Activation diagnostics: the existing loader-path test asserts this marker, and the
  // panel test reads the bridge facts published once the native bootstrap resolves.
  ctx.effect(() => {
    publishDiagnostics({remote: describeRemote(ctx), sessionDelete: sessionDelete.diagnostics});
    void loadBootstrap().then(bootstrap => {
      if (!bootstrap || typeof bootstrap !== 'object' || typeof bootstrap.error === 'string') return;
      for (const id of bootstrap.deletedSessionIds ?? []) markDeletedSession(id);
      publishDiagnostics({
        remote: describeRemote(ctx),
        sessionDelete: sessionDelete.diagnostics,
        bridge: {
          mode: bootstrap.mode,
          hostMode: bootstrap.hostMode,
          workspace: bootstrap.workspace,
          version: bootstrap.version,
          releaseApi: bootstrap.releaseApi,
        },
      });
    });
    return () => {
      delete globalThis.__EDA_DSH_CLIENT__;
    };
  }, 'eda-client: activation');

  const navigation = createSurfaceNavigation(ctx);
  ctx.effect(() => navigation.start(), 'chipgo: shared surface navigation');
  const conversationSidebar = createConversationFileSidebar(ctx, navigation);
  ctx.provide('chipgoDocuments',conversationSidebar);
  ctx.effect(()=>ctx.slots.inject('conversation.chat.turnTail',()=>ctx.slots.register({
    name:'conversation.chat.turnTail',id:'chipgo-turn-files',locale:NS,
    inject:sessionId=>({sessionId,sidebar:conversationSidebar}),
  },TurnFiles)),'chipgo: conversation file changes');
  ctx.effect(() => conversationSidebar.start(), 'chipgo: conversation file sidebar');
  ctx.effect(() => ctx.slots.inject('shell.overlay', () => ctx.slots.register({
    name: 'shell.overlay',
    id: 'chipgo-conversation-file-sidebar',
    locale: NS,
    inject: () => ({layout: ctx.layout.panelInfo, sidebar: conversationSidebar}),
  }, ConversationFileSidebar)), 'chipgo: mount conversation file sidebar');
  const executionFeed = createConversationExecutionFeed(navigation, sessionId =>
    ctx.sessions.list.getSnapshot().byId?.[sessionId]?.cwd || getSessionProject(sessionId) || '');
  ctx.effect(() => executionFeed.start(), 'chipgo: conversation execution progress');
  const picoTutorial = modelSetup && createPicoTutorial(ctx, {modelSetup, navigation, executionFeed,
    openTab:(sessionId, tab)=>openTutorialTab(navigation, sessionId, tab)});
  if (picoTutorial) {
    ctx.effect(() => picoTutorial.start(), 'chipgo: example tutorial');
    ctx.effect(() => ctx.slots.inject('shell.overlay', () => ctx.slots.register({
      name:'shell.overlay', id:'chipgo-pico-tour', locale:NS, inject:() => ({tutorial:picoTutorial}),
    }, PicoTutorial)), 'chipgo: mount guided walk-through');
  }
  ctx.effect(() => installKeyboard(ctx, navigation), 'chipgo: keyboard navigation');
  const openWorkbench = sessionId => navigation.openWorkbench(sessionId);
  ctx.effect(() => ctx.slots.inject('conversation.header.leading', () => ctx.slots.register({
    name: 'conversation.header.leading',
    locale: NS,
    inject: () => ({navigation, executionFeed, sidebar: conversationSidebar}),
  }, ConversationLeading)), 'chipgo: conversation view tabs and progress');
  ctx.effect(() => ctx.slots.inject('tool.call.toolview', function* () {
    for (const key of EDA_TOOL_NAMES) yield ctx.slots.register({
      name:'tool.call.toolview', key, locale:NS, inject:sessionId => ({executionFeed, sessionId}),
    }, EdaToolCallCard);
  }), 'chipgo: readable EDA tool calls');
  ctx.effect(() => ctx.slots.inject('conversation.trajectory.stage-bands', () => ctx.slots.register({
    name:'conversation.trajectory.stage-bands', locale:NS, inject:sessionId => ({executionFeed, sessionId}),
  }, TrajectoryPhaseBands)), 'chipgo: phase bands on the native trajectory');
  ctx.effect(() => ctx.slots.inject('conversation.trajectory.tool-list', () => ctx.slots.register({
    name:'conversation.trajectory.tool-list',locale:NS,inject:sessionId=>({sessionId}),
  },TrajectoryToolList)), 'chipgo: trajectory tool catalog');

  // Product identity: the official sidebar brand slots are single-seat, so the desktop
  // profile disables the upstream brand row and this plugin supplies the EDA mark/name.
  ctx.effect(() => ctx.slots.inject('sidebar.brand.mark', () => ctx.slots.register({
    name: 'sidebar.brand.mark',
  }, EdaBrandMark)), 'eda-client: brand mark');
  ctx.effect(() => ctx.slots.inject('sidebar.brand.name', () => ctx.slots.register({
    name: 'sidebar.brand.name',
  }, EdaBrandName)), 'eda-client: brand name');

  // Apply ChipGO branding to the new-session hero.
  ctx.effect(() => ctx.slots.inject('conversation.hero.brand.mark', () => ctx.slots.register({
    name: 'conversation.hero.brand.mark',
  }, EdaHeroBrand)), 'eda-client: hero mark');
  ctx.effect(() => ctx.slots.inject('chipgo.hero.promptTemplates', () => ctx.slots.register({
    name:'chipgo.hero.promptTemplates', locale:NS,
    inject:sessionId => {
      if (!sessionId) return {};
      const binding = ctx.sessions.binding(sessionId);
      return {
        readDraft:() => ctx.conversation.input.for(binding.ctx).state.getSnapshot().draft,
        initializeDraft:(prompt, whenDraftExists) =>
          ctx.conversation.input.requestDraftInitialization(binding, {prompt, whenDraftExists}),
      };
    },
  }, PromptTemplates)), 'chipgo: new conversation prompt templates');

  ctx.effect(() => ctx.slots.inject('settings.launcher', () => ctx.slots.register({
    name: 'settings.launcher', locale: NS,
  }, SettingsLauncher)), 'chipgo: direct sidebar settings');
  ctx.effect(() => ctx.slots.inject('settings.section', () => ctx.slots.register({
    name: 'settings.section', id: 'feedback', order: 1000, locale: NS,
    label: () => lz('意见反馈', 'Feedback'),
  }, feedback.Section)), 'chipgo: feedback settings');

  ctx.inject(['remote.pluginInventory'], scope => scope.slots.inject('settings.section', () => scope.slots.register({
    name:'settings.section', id:'plugins', order:60, locale:NS,
    label:()=>lz('已加载组件','Loaded components'),
    inject:()=>({inventory:scope.remote.pluginInventory}),
  }, LoadedComponents)));

  // Add the EDA runtime/storage controls to the native General settings section.
  ctx.effect(() => ctx.slots.inject('settings.general.item', () => ctx.slots.register({
    name: 'settings.general.item', id: 'eda-appearance', order: 10.5, locale: NS,
  }, AppearanceSettings)), 'chipgo: appearance settings');
  ctx.effect(() => ctx.slots.inject('settings.general.item', () => ctx.slots.register({
    name: 'settings.general.item',
    id: 'eda-workbench',
    order: 20,
    locale: NS,
  }, SettingsPanel)), 'eda-client: settings item');
  if (modelSetup) {
    ctx.inject(['remote.models'], scope => modelSetup.start(scope.remote.models));
  }

  // Read-only public release check shared by the sidebar footer entry and the in-app
  // update prompt. The prompt is mounted in the shell overlay so it can open once above
  // the whole UI; both surfaces stay silent offline and never block startup.
  ctx.effect(() => updateNotice.start(), 'eda-client: update notice checks');
  ctx.effect(() => ctx.slots.inject('sidebar.footer.action', () => ctx.slots.register({
    name: 'sidebar.footer.action',
    id: 'eda-update-notice',
    order: 10,
    locale: NS,
  }, updateNotice.FooterAction)), 'eda-client: update notice link');
  ctx.effect(() => ctx.slots.inject('sidebar.footer.action', () => ctx.slots.register({
    name: 'sidebar.footer.action',
    id: 'eda-version-label',
    order: 100,
    locale: NS,
  }, updateNotice.VersionAction)), 'eda-client: sidebar version label');
  ctx.effect(() => ctx.slots.inject('shell.overlay', () => ctx.slots.register({
    name: 'shell.overlay',
    id: 'eda-update-notice',
    locale: NS,
  }, updateNotice.Dialog)), 'eda-client: update notice dialog');

  let workspaceFiles;
  ctx.inject(['remote', 'remote.workspaceFiles'], scoped => {
    workspaceFiles = scoped.remote.workspaceFiles;
    return () => { workspaceFiles = undefined; };
  });
  const loadWorkbenchData = createWorkbenchLoader(ctx, () => navigation.getSnapshot().sessionId, () => workspaceFiles);
  ctx.effect(()=>{
    const prefetch=createConversationPrefetch(loadWorkbenchData);
    const observe=()=>{
      const panel=ctx.layout.panelInfo.getSnapshot().activePanelId;
      const selected=ctx.uiWorkspace.selection?.getSnapshot?.().sessionId;
      const row=!panel && visibleSessionCatalog(ctx.sessions.list.getSnapshot(),ctx.workspaces.list.getSnapshot().archivedSessionIds || [],getDeletedSessionIds())
        .find(item=>selected && item.id===selected);
      if(!row){prefetch.select(null,null);return;}
      if(row.cwd && getSessionProject(row.id)!==row.cwd)setSessionProject(row.id,row.cwd);
      prefetch.select({sessionId:row.id},JSON.stringify([row.id,row.cwd||'',ctx.locale.getLocale().active]));
    };
    const off=[ctx.sessions.list,ctx.workspaces.list,ctx.layout.panelInfo,ctx.uiWorkspace.selection].filter(Boolean).map(store=>store.subscribe(observe));
    observe();
    return ()=>{prefetch.dispose();for(const unsubscribe of off)unsubscribe();};
  },'chipgo: conversation workbench prefetch');
  const openReference=(sessionId,value)=>void openSourceFromChat(navigation,sessionId,value).catch(async error=>{
    await ctx.sessions.using(sessionId,{source:'controllerOperation'},async ref=>{
      const binding=await ref.ready;
      ctx.conversation.input.for(binding.ctx).notify('error',errorMessage(error));
    }).catch(()=>{});
  });
  const missionActions = createMissionActions(ctx,openReference);
  ctx.effect(()=>ctx.uiConversation.userText.register({
    id:'chipgo-source-line',order:18,
    match(text,from){
      const reference=/(?<![\p{L}\p{N}_./\\-])((?:[\p{L}\p{N}_.$-]+[/\\])*[\p{L}\p{N}_.$-]+\.(?:svh?|vh?|sdc|tcl|rpt|log)):(\d+)(?:[-–](\d+))?\b/giu;
      reference.lastIndex=from;
      const match=reference.exec(text);
      if(!match)return;
      return {id:'chipgo-source-line',start:match.index,end:reference.lastIndex,
        data:{path:match[1],first:Number(match[2]),last:Number(match[3]??match[2])}};
    },
  }), 'chipgo: chat source links');
  ctx.effect(()=>ctx.slots.inject('conversation.user.text.node',()=>ctx.slots.register({
    name:'conversation.user.text.node',key:'chipgo-source-line',priority:80,
  },({node,raw,interactive})=>interactive?<button type="button" className="eda-reader-chat-reference"
    title={lz('在文件侧栏打开','Open in file sidebar')} onClick={()=>openReference(navigation.getSnapshot().sessionId,node.data)}>{raw}</button>:raw)),
  'chipgo: source link renderer');
  ctx.effect(()=>installPresentation(ctx,{openWorkbench,navigation,loadData:loadWorkbenchData,modelSetup,conversationSidebar,sessionDelete,feedback,picoTutorial}),'chipgo: presentation API');
  ctx.effect(() => ctx.slots.inject('main', () => ctx.slots.register({
    name: 'main',
    key: WORKBENCH_ID,
    locale: NS,
    inject: () => ({loadData: loadWorkbenchData, navigation, executionFeed, picoTutorial, prepareTask: missionActions.prepareTask, appendFileReference:missionActions.appendFileReference}),
  }, EdaWorkbenchPage)), 'eda-client: workbench page');

  // Chat and trajectory mount the same controls as the workbench header.
  ctx.effect(() => ctx.slots.inject('conversation.session.header.actions', () => ctx.slots.register({
    name: 'conversation.session.header.actions',
    id: 'chipgo-surface-actions',
    order: 20,
    locale: NS,
    inject: () => ({sidebar: conversationSidebar, openTask: sessionId => openTaskFromSurface(navigation, sessionId)}),
  }, ConversationHeaderActions)), 'chipgo: conversation header actions');

  // EDA-first landing: a production boot starts on the EDA workbench rather than the
  // upstream chat hero. Resume-with-conversation and automated test profiles keep
  // their current surface.
  ctx.effect(() => {
    let disposed = false;
    let opened = false;
    let observer = null;
    let deadline = null;
    const openOnce = () => {
      if (disposed || opened) return;
      // The EDA hero hides the upstream headline text, so detect the hero shell itself
      // (or the plain upstream copy on a different build) instead of text only.
      const heroShown = typeof document !== 'undefined' && document.querySelector('[class*="_headline"]') !== null;
      const text = typeof document === 'undefined' ? '' : (document.body?.innerText || '');
      if (!heroShown && !/探索未至之境|Explore the unknown|Start a new session/i.test(text)) return;
      opened = openWorkbench();
      if (opened) { observer?.disconnect(); clearTimeout(deadline); }
    };
    void loadBootstrap().then(bootstrap => {
      if (disposed || !bootstrap || bootstrap.autoLanding === false) return;
      // Cold starts (packaged asar + first Host boot) can take several seconds; retry the
      // blank-landing check instead of racing the first paint.
      observer = new MutationObserver(openOnce);
      observer.observe(document.body, {childList: true, subtree: true});
      deadline = setTimeout(() => observer?.disconnect(), 15000);
      openOnce();
    });
    return () => { disposed = true; observer?.disconnect(); clearTimeout(deadline); };
  }, 'eda-client: EDA-first landing');

  // Conversation deletion: a "..." menu row and a hover button on every Session row,
  // plus one shell-level confirmation dialog. The native shell performs the actual
  // directory removal after the official Workspace service archives the Session.
  ctx.effect(() => ctx.slots.inject('sidebar.workspaces.session.menu.item', () => ctx.slots.register({
    name: 'sidebar.workspaces.session.menu.item',
    id: 'eda-delete',
    order: 500,
    locale: NS,
  }, sessionDelete.MenuItem)), 'eda-client: delete conversation menu');
  ctx.effect(() => ctx.slots.inject('sidebar.workspaces.session.row.action', () => ctx.slots.register({
    name: 'sidebar.workspaces.session.row.action',
    id: 'eda-delete',
    order: 300,
    locale: NS,
  }, sessionDelete.RowButton)), 'eda-client: delete conversation row action');
  ctx.effect(() => ctx.slots.inject('shell.overlay', () => ctx.slots.register({
    name: 'shell.overlay',
    id: 'eda-delete-session',
    locale: NS,
  }, sessionDelete.Dialog)), 'eda-client: delete conversation dialog');
}

/**
 * Read the client Remote root without declaring a hard Cordis dependency on it.
 * @param {import('@deepseek-ai/cordis').Context} ctx - client root context.
 * @returns the Remote face, or undefined before the Remote carrier connects.
 */
function remoteRoot(ctx) {
  try {
    return ctx.remote;
  } catch {
    return undefined;
  }
}

/**
 * Describe the Remote namespaces visible to this plugin for diagnostics/tests.
 * @param {import('@deepseek-ai/cordis').Context} ctx - client root context.
 * @returns a small serializable record.
 */
function describeRemote(ctx) {
  const remote = remoteRoot(ctx);
  if (!remote) return {available: false, namespaces: [], workspaceFiles: false, list: false};
  let namespaces = [];
  try {
    namespaces = Object.keys(remote).slice(0, 40);
  } catch {}
  let files;
  try {
    files = remote.workspaceFiles;
  } catch {
    files = undefined;
  }
  return {
    available: true,
    namespaces,
    workspaceFiles: !!files && typeof files.read === 'function',
    list: !!files && typeof files.list === 'function',
  };
}

// Re-exported for diagnostics from the desktop test; not part of the public cordis face.
export const diagnostics = {
  bridgeAvailable: () => hasDesktopBridge(),
};

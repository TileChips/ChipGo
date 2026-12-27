import manifest from '../package.json' with {type: 'json'};
import React from 'react';
import {createSurfaceNavigation, WORKBENCH_ID} from './surface-navigation.mjs';
import {
  ConversationLeading,
  createConversationExecutionFeed,
  EdaToolCallCard,
} from './execution-conversation.jsx';
import {EDA_TOOL_NAMES} from './execution-format.mjs';
import {BRIDGE_API, errorMessage, hasDesktopBridge} from './bridge.js';
import {getDeletedSessionIds, getSessionProject, setSessionProject} from './eda-session.js';
import {createMissionActions} from './mission-actions.mjs';
import {createConversationPrefetch} from './workbench-cache.mjs';
import {visibleSessionCatalog} from './session-choices.mjs';
import {en, zh} from './locales.js';
import {lz, setEdaTranslator} from './i18n.js';
import {ConversationHeaderActions} from './surface-header-actions.jsx';
import {
  ConversationFileSidebar,
  createConversationFileSidebar,
} from './conversation-file-sidebar.jsx';
import {openSourceFromChat, openTaskFromSurface} from './presentation.js';
import {TurnFiles} from './turn-files.jsx';
import {EdaWorkbenchPage} from './workbench.jsx';
import {createWorkbenchLoader} from './data/loader.mjs';

/** Locale namespace owned by this plugin. */
export const NS = 'eda';
/**
 * Inject this bundle's stylesheet once per page as the official owned style tag.
 * Runs at factory materialization (module body), like the generated official bundles.
 */
export function injectStyles(clientStyles) {
  if (typeof document === 'undefined') return;
  const tagId = `${manifest.name}/client.css`;
  const selector = `style[data-plugin-css=${JSON.stringify(tagId)}]`;
  if (document.querySelector(selector) !== null) return;
  const tag = document.createElement('style');
  tag.dataset.plugin = manifest.name;
  tag.dataset.pluginCss = tagId;
  tag.textContent = clientStyles;
  document.head.appendChild(tag);
}

/**
 * Publish activation facts for diagnostics and the desktop UI test.
 * @param {object} extra - fields merged into the current diagnostic record.
 */
export function publishDiagnostics(slots, extra) {
  globalThis.__EDA_DSH_CLIENT__ = {
    active: true,
    bridgeApi: BRIDGE_API,
    version: manifest.version,
    package: manifest.name,
    slots,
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
export const inject = [
  'slots',
  'layout',
  'locale',
  'remote',
  'uiWorkspace',
  'workspaces',
  'sessions',
  'uiSession',
  'uiSession:sessionStatus',
  'conversation',
  'theme',
  'shortcuts',
  'sidebarRight',
  'inputTriggers',
  'uiConversation',
];

export function installLocale(ctx) {
  const t = ctx.locale.bind(NS);
  setEdaTranslator(t);
  ctx.effect(() => ctx.locale.register(NS, {zh, en}), 'eda-client: dictionaries');
  return t;
}

export function installSurface(ctx) {
  const navigation = createSurfaceNavigation(ctx);
  ctx.effect(() => navigation.start(), 'chipgo: shared surface navigation');
  const conversationSidebar = createConversationFileSidebar(ctx, navigation);
  ctx.provide('chipgoDocuments', conversationSidebar);
  ctx.effect(
    () =>
      ctx.slots.inject('conversation.chat.turnTail', () =>
        ctx.slots.register(
          {
            name: 'conversation.chat.turnTail',
            id: 'chipgo-turn-files',
            locale: NS,
            inject: (sessionId) => ({sessionId, sidebar: conversationSidebar}),
          },
          TurnFiles,
        ),
      ),
    'chipgo: conversation file changes',
  );
  ctx.effect(() => conversationSidebar.start(), 'chipgo: conversation file sidebar');
  ctx.effect(
    () =>
      ctx.slots.inject('shell.overlay', () =>
        ctx.slots.register(
          {
            name: 'shell.overlay',
            id: 'chipgo-conversation-file-sidebar',
            locale: NS,
            inject: () => ({layout: ctx.layout.panelInfo, sidebar: conversationSidebar}),
          },
          ConversationFileSidebar,
        ),
      ),
    'chipgo: mount conversation file sidebar',
  );
  const executionFeed = createConversationExecutionFeed(
    navigation,
    (sessionId) =>
      ctx.sessions.list.getSnapshot().byId?.[sessionId]?.cwd || getSessionProject(sessionId) || '',
  );
  ctx.effect(() => executionFeed.start(), 'chipgo: conversation execution progress');
  const openWorkbench = (sessionId) => navigation.openWorkbench(sessionId);
  ctx.effect(
    () =>
      ctx.slots.inject('conversation.header.leading', () =>
        ctx.slots.register(
          {
            name: 'conversation.header.leading',
            locale: NS,
            inject: () => ({navigation, executionFeed, sidebar: conversationSidebar}),
          },
          ConversationLeading,
        ),
      ),
    'chipgo: conversation view tabs and progress',
  );
  ctx.effect(
    () =>
      ctx.slots.inject('tool.call.toolview', function* () {
        for (const key of EDA_TOOL_NAMES)
          yield ctx.slots.register(
            {
              name: 'tool.call.toolview',
              key,
              locale: NS,
              inject: (sessionId) => ({executionFeed, sessionId}),
            },
            EdaToolCallCard,
          );
      }),
    'chipgo: readable EDA tool calls',
  );
  let workspaceFiles;
  ctx.inject(['remote', 'remote:workspaceFiles'], (scoped) => {
    workspaceFiles = scoped.remote.workspaceFiles;
    return () => {
      workspaceFiles = undefined;
    };
  });
  const loadWorkbenchData = createWorkbenchLoader(
    ctx,
    () => navigation.getSnapshot().sessionId,
    () => workspaceFiles,
  );
  ctx.effect(() => {
    const prefetch = createConversationPrefetch(loadWorkbenchData);
    const observe = () => {
      const panel = ctx.layout.panelInfo.getSnapshot().activePanelId;
      const selected = ctx.uiWorkspace.selection?.getSnapshot?.().sessionId;
      const row =
        !panel &&
        visibleSessionCatalog(
          ctx.sessions.list.getSnapshot(),
          ctx.workspaces.list.getSnapshot().archivedSessionIds || [],
          getDeletedSessionIds(),
        ).find((item) => selected && item.id === selected);
      if (!row) {
        prefetch.select(null, null);
        return;
      }
      if (row.cwd && getSessionProject(row.id) !== row.cwd) setSessionProject(row.id, row.cwd);
      prefetch.select(
        {sessionId: row.id},
        JSON.stringify([row.id, row.cwd || '', ctx.locale.getLocale().active]),
      );
    };
    const off = [
      ctx.sessions.list,
      ctx.workspaces.list,
      ctx.layout.panelInfo,
      ctx.uiWorkspace.selection,
    ]
      .filter(Boolean)
      .map((store) => store.subscribe(observe));
    observe();
    return () => {
      prefetch.dispose();
      for (const unsubscribe of off) unsubscribe();
    };
  }, 'chipgo: conversation workbench prefetch');
  const openReference = (sessionId, value) =>
    void openSourceFromChat(navigation, sessionId, value).catch(async (error) => {
      await ctx.sessions
        .using(sessionId, {source: 'controllerOperation'}, async (ref) => {
          const binding = await ref.ready;
          ctx.conversation.input.for(binding.ctx).notify('error', errorMessage(error));
        })
        .catch(() => {});
    });
  const missionActions = createMissionActions(ctx, openReference);
  ctx.effect(
    () =>
      ctx.uiConversation.userText.register({
        id: 'chipgo-source-line',
        order: 18,
        match(text, from) {
          const reference =
            /(?<![\p{L}\p{N}_./\\-])((?:[\p{L}\p{N}_.$-]+[/\\])*[\p{L}\p{N}_.$-]+\.(?:svh?|vh?|sdc|tcl|rpt|log)):(\d+)(?:[-–](\d+))?\b/giu;
          reference.lastIndex = from;
          const match = reference.exec(text);
          if (!match) return;
          return {
            id: 'chipgo-source-line',
            start: match.index,
            end: reference.lastIndex,
            data: {path: match[1], first: Number(match[2]), last: Number(match[3] ?? match[2])},
          };
        },
      }),
    'chipgo: chat source links',
  );
  ctx.effect(
    () =>
      ctx.slots.inject('conversation.user.text.node', () =>
        ctx.slots.register(
          {
            name: 'conversation.user.text.node',
            key: 'chipgo-source-line',
            priority: 80,
          },
          ({node, raw, interactive}) =>
            interactive ? (
              <button
                type="button"
                className="eda-reader-chat-reference"
                title={lz('在文件侧栏打开', 'Open in file sidebar')}
                onClick={() => openReference(navigation.getSnapshot().sessionId, node.data)}
              >
                {raw}
              </button>
            ) : (
              raw
            ),
        ),
      ),
    'chipgo: source link renderer',
  );

  function registerPage(picoTutorial) {
    if (!hasDesktopBridge()) {
      // The stock profile hides the conversation header until a chat exists.
      ctx.effect(
        () =>
          ctx.slots.inject('sidebar.footer.action', () =>
            ctx.slots.register(
              {
                name: 'sidebar.footer.action',
                id: 'chipgo-workbench',
                order: 20,
                locale: NS,
              },
              ({wide = true}) => (
                <button
                  type="button"
                  data-chipgo-open-workbench
                  title="ChipGO"
                  onClick={() => openWorkbench()}
                >
                  {wide ? lz('ChipGO 工作台', 'ChipGO Workbench') : 'EDA'}
                </button>
              ),
            ),
          ),
        'chipgo: open browser workbench',
      );
    }

    ctx.effect(
      () =>
        ctx.slots.inject('main', () =>
          ctx.slots.register(
            {
              name: 'main',
              key: WORKBENCH_ID,
              locale: NS,
              inject: () => ({
                loadData: loadWorkbenchData,
                navigation,
                executionFeed,
                picoTutorial,
                prepareTask: missionActions.prepareTask,
                appendFileReference: missionActions.appendFileReference,
              }),
            },
            EdaWorkbenchPage,
          ),
        ),
      'eda-client: workbench page',
    );

    // Chat and trajectory mount the same controls as the workbench header.
    ctx.effect(
      () =>
        ctx.slots.inject('conversation.session.header.actions', () =>
          ctx.slots.register(
            {
              name: 'conversation.session.header.actions',
              id: 'chipgo-surface-actions',
              order: 20,
              locale: NS,
              inject: () => ({
                sidebar: conversationSidebar,
                openTask: (sessionId) => openTaskFromSurface(navigation, sessionId),
              }),
            },
            ConversationHeaderActions,
          ),
        ),
      'chipgo: conversation header actions',
    );
  }
  return {
    navigation,
    conversationSidebar,
    executionFeed,
    openWorkbench,
    loadWorkbenchData,
    registerPage,
  };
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
export function describeRemote(ctx) {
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

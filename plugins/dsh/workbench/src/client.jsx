import {clientStyles} from './client-styles.js';
import {installRightbarLayout} from './rightbar-layout.js';
import {TrajectoryPhaseBands} from './execution-conversation.jsx';
import {TrajectoryToolList} from './trajectory-tool-list.jsx';
import {installLiquidGlass} from './liquid-glass.js';
import {installAppearance} from './appearance.js';
import {AppearanceSettings} from './appearance.jsx';
import {EdaBrandMark, EdaBrandName, EdaHeroBrand} from './brand.jsx';
import {TemplateSettings} from './template-settings.jsx';
import {PromptTemplates} from './prompt-templates.jsx';
import {desktopBridge, hasDesktopBridge, loadBootstrap, loadSettings} from './bridge.js';
import {installDefaultWorkspace} from './default-workspace.mjs';
import {markDeletedSession} from './eda-session.js';
import {lz} from './i18n.js';
import {createSessionDelete} from './session-delete.jsx';
import {createUpdateNotice} from './update.jsx';
import {createModelSetup} from './model-setup.jsx';
import {FeedbackLink, openFeedback, SettingsLauncher} from './settings-feedback.jsx';
import {SettingsPanel} from './settings/SettingsPanel.jsx';
import {installPresentation, openTutorialTab} from './desktop-presentation.js';
import {createPicoTutorial, PicoTutorial} from './pico-tutorial.jsx';
import {installKeyboard} from './keyboard.js';

import {
  name, inject, diagnostics,
  NS,
  installLocale,
  installSurface,
  describeRemote,
  injectStyles,
  publishDiagnostics as publish,
} from './client-surface.jsx';
export {name, inject, diagnostics};

injectStyles(clientStyles);
export function publishDiagnostics(extra) {
  publish(
    [
      'sidebar.brand.mark',
      'sidebar.brand.name',
      'main',
      'conversation.header.leading',
      'conversation.session.header.actions',
      'sidebar.workspaces.session.menu.item',
      'sidebar.workspaces.session.row.action',
      'shell.overlay',
    ],
    extra,
  );
}

export async function apply(ctx) {
  // Decide which native hooks to register only after the Host confirms the
  // preload protocol. Browser-only clients still activate without a bridge.
  if (hasDesktopBridge()) await loadBootstrap();
  const t = installLocale(ctx);
  ctx.effect(() => installAppearance(ctx), 'chipgo: appearance');
  ctx.effect(() => installLiquidGlass(), 'chipgo: optical material');
  ctx.effect(() => installRightbarLayout(), 'chipgo: right sidebar layout');
  if (hasDesktopBridge())
    ctx.effect(() => installDefaultWorkspace(ctx, loadSettings), 'eda-client: default workspace');
  ctx.effect(() => {
    const showError = (event) =>
      window.alert(t('wbpanel.settings.defaultWorkspaceFailed') + '\n' + event.detail);
    window.addEventListener('eda-default-workspace-error', showError);
    return () => window.removeEventListener('eda-default-workspace-error', showError);
  }, 'eda-client: workspace errors');
  ctx.effect(
    () => desktopBridge()?.onSessionDeleted?.(markDeletedSession),
    'chipgo: native session deletion',
  );
  const sessionDelete = createSessionDelete({ctx, t});
  ctx.effect(() => {
    if (!hasDesktopBridge()) return;
    const open = (event) => {
      event.preventDefault();
      sessionDelete.request(event.detail.workspaceId, event.detail.title, 'project');
    };
    window.addEventListener('chipgo-request-project-delete', open);
    return () => window.removeEventListener('chipgo-request-project-delete', open);
  }, 'chipgo: workspace delete confirmation');
  ctx.effect(() => {
    window.addEventListener('chipgo-open-feedback', openFeedback);
    return () => window.removeEventListener('chipgo-open-feedback', openFeedback);
  }, 'chipgo: feedback action');
  const updateNotice = createUpdateNotice({t});
  const modelSetup = hasDesktopBridge() ? createModelSetup(ctx) : null;

  // The built-in Workspace delete dialog uses the same registry command after confirmation.
  ctx.effect(() => {
    if (!hasDesktopBridge()) return;
    const locale = ctx.locale;
    const translate = locale.translate;
    locale.translate = function (namespace, key, params) {
      if (namespace === 'workspace' && key === 'delete.desc') {
        const title = params?.name ?? '';
        return locale.getSnapshot().active.startsWith('zh')
          ? `将永久删除“${title}”中的对话及其 ChipGO 运行产物。保留项目源文件。`
          : `Permanently delete all conversations and their ChipGO run artifacts in “${title}”. Project source files are kept.`;
      }
      return translate.apply(this, arguments);
    };
    return () => {
      locale.translate = translate;
    };
  }, 'eda-client: workspace deletion wording');

  // Activation diagnostics: the existing loader-path test asserts this marker, and the
  // panel test reads the bridge facts published once the native bootstrap resolves.
  ctx.effect(() => {
    publishDiagnostics({remote: describeRemote(ctx), sessionDelete: sessionDelete.diagnostics});
    void loadBootstrap().then((bootstrap) => {
      if (!bootstrap || typeof bootstrap !== 'object' || typeof bootstrap.error === 'string')
        return;
      for (const id of bootstrap.deletedSessionIds ?? []) markDeletedSession(id);
      publishDiagnostics({
        remote: describeRemote(ctx),
        sessionDelete: sessionDelete.diagnostics,
        bridge: {
          bridgeApi: bootstrap.bridgeApi,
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

  const {
    navigation,
    executionFeed,
    conversationSidebar,
    openWorkbench,
    loadWorkbenchData,
    registerPage,
  } = installSurface(ctx);
  const picoTutorial =
    modelSetup &&
    createPicoTutorial(ctx, {
      modelSetup,
      navigation,
      executionFeed,
      openTab: (sessionId, tab) => openTutorialTab(navigation, sessionId, tab),
    });
  if (picoTutorial) {
    ctx.effect(() => picoTutorial.start(), 'chipgo: example tutorial');
    ctx.effect(
      () =>
        ctx.slots.inject('shell.overlay', () =>
          ctx.slots.register(
            {
              name: 'shell.overlay',
              id: 'chipgo-pico-tour',
              locale: NS,
              inject: () => ({tutorial: picoTutorial}),
            },
            PicoTutorial,
          ),
        ),
      'chipgo: mount guided walk-through',
    );
  }
  ctx.effect(() => installKeyboard(ctx, navigation), 'chipgo: keyboard navigation');
  ctx.effect(
    () =>
      ctx.slots.inject('conversation.trajectory.stage-bands', () =>
        ctx.slots.register(
          {
            name: 'conversation.trajectory.stage-bands',
            locale: NS,
            inject: (sessionId) => ({executionFeed, sessionId}),
          },
          TrajectoryPhaseBands,
        ),
      ),
    'chipgo: phase bands on the native trajectory',
  );
  ctx.effect(
    () =>
      ctx.slots.inject('conversation.trajectory.tool-list', () =>
        ctx.slots.register(
          {
            name: 'conversation.trajectory.tool-list',
            locale: NS,
            inject: (sessionId) => ({sessionId}),
          },
          TrajectoryToolList,
        ),
      ),
    'chipgo: trajectory tool catalog',
  );

  // Product identity: the official sidebar brand slots are single-seat, so the desktop
  // profile disables the upstream brand row and this plugin supplies the EDA mark/name.
  ctx.effect(
    () =>
      ctx.slots.inject('sidebar.brand.mark', () =>
        ctx.slots.register(
          {
            name: 'sidebar.brand.mark',
          },
          EdaBrandMark,
        ),
      ),
    'eda-client: brand mark',
  );
  ctx.effect(
    () =>
      ctx.slots.inject('sidebar.brand.name', () =>
        ctx.slots.register(
          {
            name: 'sidebar.brand.name',
          },
          EdaBrandName,
        ),
      ),
    'eda-client: brand name',
  );

  // Apply ChipGO branding to the new-session hero.
  ctx.effect(
    () =>
      ctx.slots.inject('conversation.hero.brand.mark', () =>
        ctx.slots.register(
          {
            name: 'conversation.hero.brand.mark',
          },
          EdaHeroBrand,
        ),
      ),
    'eda-client: hero mark',
  );
  ctx.effect(
    () =>
      ctx.slots.inject('chipgo.hero.promptTemplates', () =>
        ctx.slots.register(
          {
            name: 'chipgo.hero.promptTemplates',
            locale: NS,
            inject: (sessionId) => {
              if (!sessionId) return {};
              const binding = ctx.sessions.binding(sessionId);
              return {
                readDraft: () => ctx.conversation.input.for(binding.ctx).state.getSnapshot().draft,
                initializeDraft: (prompt, whenDraftExists) =>
                  ctx.conversation.input.requestDraftInitialization(binding, {
                    prompt,
                    whenDraftExists,
                  }),
              };
            },
          },
          PromptTemplates,
        ),
      ),
    'chipgo: new conversation prompt templates',
  );

  ctx.effect(
    () =>
      ctx.slots.inject('settings.launcher', () =>
        ctx.slots.register(
          {
            name: 'settings.launcher',
            locale: NS,
          },
          SettingsLauncher,
        ),
      ),
    'chipgo: direct sidebar settings',
  );
  ctx.effect(
    () =>
      ctx.slots.inject('settings.section', () =>
        ctx.slots.register(
          {
            name: 'settings.section',
            id: 'prompt-templates',
            order: 80,
            locale: NS,
            label: () => lz('提示词模板', 'Prompt templates'),
          },
          TemplateSettings,
        ),
      ),
    'chipgo: personal prompt templates',
  );
  ctx.effect(
    () =>
      ctx.slots.inject('settings.section', () =>
        ctx.slots.register(
          {
            name: 'settings.section',
            id: 'feedback',
            order: 1000,
            locale: NS,
            label: () => lz('意见反馈', 'Feedback'),
          },
          FeedbackLink,
        ),
      ),
    'chipgo: feedback link',
  );

  // Both ChipGO settings sections persist changes through the native profile.
  if (hasDesktopBridge()) {
    ctx.effect(
      () =>
        ctx.slots.inject('settings.general.item', () =>
          ctx.slots.register(
            {
              name: 'settings.general.item',
              id: 'eda-appearance',
              order: 10.5,
              locale: NS,
            },
            AppearanceSettings,
          ),
        ),
      'chipgo: appearance settings',
    );
    ctx.effect(
      () =>
        ctx.slots.inject('settings.general.item', () =>
          ctx.slots.register(
            {
              name: 'settings.general.item',
              id: 'eda-workbench',
              order: 20,
              locale: NS,
            },
            SettingsPanel,
          ),
        ),
      'eda-client: settings item',
    );
  }
  if (modelSetup) {
    ctx.inject(['remote:models'], (scope) => modelSetup.start(scope.remote.models));
  }

  // Read-only public release check shared by the sidebar footer entry and the in-app
  // update prompt. The prompt is mounted in the shell overlay so it can open once above
  // the whole UI; both surfaces stay silent offline and never block startup.
  ctx.effect(() => updateNotice.start(), 'eda-client: update notice checks');
  ctx.effect(
    () =>
      ctx.slots.inject('sidebar.footer.action', () =>
        ctx.slots.register(
          {
            name: 'sidebar.footer.action',
            id: 'eda-update-notice',
            order: 10,
            locale: NS,
          },
          updateNotice.FooterAction,
        ),
      ),
    'eda-client: update notice link',
  );
  ctx.effect(
    () =>
      ctx.slots.inject('sidebar.footer.action', () =>
        ctx.slots.register(
          {
            name: 'sidebar.footer.action',
            id: 'eda-version-label',
            order: 100,
            locale: NS,
          },
          updateNotice.VersionAction,
        ),
      ),
    'eda-client: sidebar version label',
  );
  ctx.effect(
    () =>
      ctx.slots.inject('shell.overlay', () =>
        ctx.slots.register(
          {
            name: 'shell.overlay',
            id: 'eda-update-notice',
            locale: NS,
          },
          updateNotice.Dialog,
        ),
      ),
    'eda-client: update notice dialog',
  );
  ctx.effect(
    () =>
      installPresentation(ctx, {
        openWorkbench,
        navigation,
        loadData: loadWorkbenchData,
        modelSetup,
        conversationSidebar,
        sessionDelete,
        picoTutorial,
      }),
    'chipgo: presentation API',
  );
  registerPage(picoTutorial);
  // Conversation deletion: a "..." menu row and a hover button on every Session row,
  // plus one shell-level confirmation dialog. The native shell performs the actual
  // directory removal after the official Workspace service archives the Session.
  ctx.effect(
    () =>
      ctx.slots.inject('sidebar.workspaces.session.menu.item', () =>
        ctx.slots.register(
          {
            name: 'sidebar.workspaces.session.menu.item',
            id: 'eda-delete',
            order: 500,
            locale: NS,
          },
          sessionDelete.MenuItem,
        ),
      ),
    'eda-client: delete conversation menu',
  );
  ctx.effect(
    () =>
      ctx.slots.inject('sidebar.workspaces.session.row.action', () =>
        ctx.slots.register(
          {
            name: 'sidebar.workspaces.session.row.action',
            id: 'eda-delete',
            order: 300,
            locale: NS,
          },
          sessionDelete.RowButton,
        ),
      ),
    'eda-client: delete conversation row action',
  );
  ctx.effect(
    () =>
      ctx.slots.inject('shell.overlay', () =>
        ctx.slots.register(
          {
            name: 'shell.overlay',
            id: 'eda-delete-session',
            locale: NS,
          },
          sessionDelete.Dialog,
        ),
      ),
    'eda-client: delete conversation dialog',
  );
}

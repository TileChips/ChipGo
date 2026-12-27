// In-app update prompt for the EDA desktop shell.
//
// `createUpdateNotice` owns one bounded, read-only release check and the two surfaces
// it feeds:
//   - `FooterAction` keeps the small sidebar-footer link (unchanged product entry), and
//   - `Dialog` is the shell-level modal that opens automatically when a newer *stable*
//     Release is found, offering installers, release notes and a
//     "remind me later" action.
//
// The network check never blocks startup: it runs after the plugin activates, times out
// after five seconds, ignores drafts/pre-releases and swallows every failure. "Remind me
// later" stores the dismissed version in localStorage for 24 hours; a newer Release
// prompts again immediately.
import {useEffect, useState, useSyncExternalStore} from 'react';
import {Button, IconDownloadOutlineRegular, Modal} from '@deepseek-ai/dsh-client-ui-primitives';
import {installUpdate, checkUpdate, loadBootstrap} from './bridge.js';
import {EdaVersionLabel} from './brand.jsx';
import {IconArrowRight} from './icons.jsx';
import {registerUpdateController} from './desktop-presentation.js';
import {
  formatAssetSize,
  isNewerVersion,
  readDismissal,
  shouldPrompt,
  versionLabel,
  writeDismissal,
} from './update-core.mjs';

/** Re-check cadence; the footer link already used six hours. */
const RELEASE_CHECK_INTERVAL_MS = 6 * 60 * 60 * 1000;

/** Read the prompt storage when the environment provides one. */
function browserStorage() {
  try {
    return typeof window === 'undefined' ? null : window.localStorage;
  } catch {
    return null;
  }
}

/**
 * Delay the automatic prompt while an official dialog is on screen (first-run onboarding,
 * preview notice, settings...). Stacking the update prompt below another modal hides the
 * download buttons, so wait for a clear shell for a bounded time and then open anyway.
 *
 * @param {number} timeoutMs - upper bound; the update prompt must never be lost.
 */
function waitForShellQuiet(timeoutMs = 15000) {
  return new Promise(resolve => {
    if (typeof document === 'undefined') {
      resolve(false);
      return;
    }
    const deadline = Date.now() + timeoutMs;
    // Late-mounting first-run dialogs appear right after hydration: observe first.
    setTimeout(function poll() {
      if (document.querySelector('[role="dialog"]') === null) {
        resolve(true);
        return;
      }
      if (Date.now() >= deadline) {
        resolve(false);
        return;
      }
      setTimeout(poll, 400);
    }, 1200);
  });
}

/** Open one validated release/installer URL in the user's browser. */
function openExternal(target) {
  if (typeof target !== 'string' || !/^https?:\/\//i.test(target)) return;
  try {
    window.open(target, '_blank', 'noopener,noreferrer');
  } catch {
    // Popup blockers and a missing window are non-fatal; the URL stays visible above.
  }
}


/** Flatten the parsed asset groups into the ordered rows the modal renders. */
function installerRows(release, translate) {
  const rows = [];
  for (const asset of release.assets.windows) {
    rows.push({
      ...asset,
      platform: 'windows',
      label: translate('update.downloadWindows'),
      version: release.version,
      meta: [asset.kind.toUpperCase(), formatAssetSize(asset.size)].filter(Boolean).join(' '),
    });
  }
  for (const asset of release.assets.linux || []) {
    rows.push({
      ...asset,
      label: translate('update.downloadUbuntu'),
      version: release.version,
      meta: [asset.kind.toUpperCase(), formatAssetSize(asset.size)].filter(Boolean).join(' '),
    });
  }
  for (const asset of release.assets.macos) {
    const archKey = asset.arch === 'arm64'
      ? 'update.arch.arm64'
      : asset.arch === 'x64'
        ? 'update.arch.x64'
        : asset.arch === 'universal' ? 'update.arch.universal' : '';
    rows.push({
      ...asset,
      platform: 'macos',
      version: release.version,
      label: archKey
        ? translate('update.downloadMacosArch', {arch: translate(archKey)})
        : translate('update.downloadMacos'),
      meta: [asset.kind.toUpperCase(), formatAssetSize(asset.size)].filter(Boolean).join(' '),
    });
  }
  return rows;
}

/**
 * Build the shared update controller and its two slot components.
 * @param {object} options
 * @param {(key: string, params?: object) => string} options.t - locale translator bound to the EDA namespace.
 * @returns {{start: Function, FooterAction: Function, Dialog: Function}}
 */
export function createUpdateNotice({t} = {}) {
  const translate = typeof t === 'function' ? t : key => key;
  let state = {release: null, current: '', visible: false, platform: '', arch: '', canInstall: false, installing: false, error: ''};
  const listeners = new Set();
  const read = () => state;
  const subscribe = listener => {
    listeners.add(listener);
    return () => listeners.delete(listener);
  };
  const publish = patch => {
    state = {...state, ...patch};
    for (const listener of listeners) listener();
  };

  let started = false;
  let disposed = false;
  let timer = null;

  /** "Remind me later": remember this version and close the prompt. */
  const dismiss = () => {
    const release = state.release;
    if (!release) return;
    writeDismissal(browserStorage(), release.version);
    publish({visible: false});
  };

  const preferredInstaller = release => {
    if (!release || !state.canInstall) return null;
    const platform = state.platform === 'win32' ? 'windows' : {darwin:'macos',linux:'linux'}[state.platform] || '';
    if (!platform) return null;
    const rows = installerRows(release, translate).filter(row => row.platform === platform && row.integrity);
    if (!rows.length) return null;
    const arch = state.arch === 'arm64' ? 'arm64' : state.arch === 'x64' ? 'x64' : '';
    return rows.find(row => row.arch === arch) || rows.find(row => row.arch === 'universal') ||
      rows.find(row => row.arch === 'unknown') || null;
  };

  const install = async () => {
    const asset = preferredInstaller(state.release);
    if (!asset) return {ok:false,message:translate('update.installError')};
    publish({installing: true, error: ''});
    const result = await installUpdate({url:asset.url,name:asset.name,sha256:asset.sha256,size:asset.size,version:asset.version,integrity:asset.integrity});
    if (!result?.ok) publish({installing: false, error: result?.message || translate('update.installError')});
    return result;
  };

  /** One silent, bounded release check; failures keep the previous state. */
  const check = async (interactive = false) => {
    if (disposed || typeof fetch !== 'function') return;
    try {
      const bootstrap = await loadBootstrap();
      if (disposed || !bootstrap || typeof bootstrap !== 'object' || typeof bootstrap.error === 'string') return;
      const current = typeof bootstrap.version === 'string' ? bootstrap.version.trim() : '';
      if (!current) return;
      publish({platform: bootstrap.platform || '', arch: bootstrap.arch || '', canInstall: bootstrap.canInstallUpdate === true});
      const checked = await checkUpdate();
      if (!checked?.ok) return;
      const release = checked.release;
      if (disposed || !release || !isNewerVersion(release.tag, current)) return;
      if (!interactive && state.visible) return;
      // An open prompt stays open until the user acts on it. A dismissed version waits
      // for the reminder interval (or a newer Release) before it opens again.
      if (!state.visible) {
        // Compare the normalized version (tag `v1.4.0` and `1.4.0` are the same release).
        const allowed = shouldPrompt(release.version, readDismissal(browserStorage()), Date.now());
        if (!allowed) {
          publish({current, release, visible: false, error: ''});
          return;
        }
        if (!interactive) {
          await waitForShellQuiet();
          // The user can open and dismiss this version while the initial check waits.
          if (disposed || state.visible || !shouldPrompt(release.version, readDismissal(browserStorage()), Date.now())) return;
        }
      }
      publish({current, release, visible: true, error: ''});
    } catch {
      // Offline, rate limits, timeouts, malformed JSON and CSP failures stay silent:
      // opening the app must never depend on GitHub being reachable.
    }
  };

  /**
   * Start the initial check plus the six-hour poll. Returns the dispose function, so the
   * plugin can hand it to `ctx.effect` and stop cleanly on deactivation.
   */
  const start = () => {
    if (started) return () => {};
    started = true;
    const unregister=registerUpdateController({
      snapshot:()=>({currentVersion:state.current || null,version:state.release?.version || null,visible:state.visible,installing:state.installing,error:state.error,installable:!!preferredInstaller(state.release)}),
      action:async action=>{
        if(action==='dismiss')dismiss();
        else if(action==='check')await check(true);
        else if(action==='show'){if(!state.release)await check(true);if(!state.release)throw Error('No newer release is available');publish({visible:true});}
        else if(action==='install'){const result=await install();if(!result?.ok)throw Error(result?.message || translate('update.installError'));}
        else throw Error('Unknown update action');
      },
    });
    if (typeof window === 'undefined') return () => {};
    void check();
    timer = window.setInterval(() => { void check(); }, RELEASE_CHECK_INTERVAL_MS);
    return () => {
      disposed = true;
      unregister();
      if (timer !== null) window.clearInterval(timer);
      timer = null;
    };
  };

  /** Small sidebar-footer link: a new build stays visible without opening the prompt. */
  function FooterAction({wide = true}) {
    const current = useSyncExternalStore(subscribe, read, read);
    const release = current.release;
    if (!release) return null;
    const label = translate('update.footer', {version: release.version});
    return (
      <a
        className="eda-footer-action eda-update-action"
        href={release.url}
        target="_blank"
        rel="noreferrer"
        title={label}
        aria-label={label}
        data-eda-update-version={release.version}
      >
        <span className="eda-update-glyph" aria-hidden="true">↑</span>
        {wide && <span className="eda-update-label">{label}</span>}
      </a>
    );
  }

  /** Persistent installed-version label rendered below the sidebar actions. */
  function VersionAction({wide = true}) {
    const [version, setVersion] = useState('');
    useEffect(() => {
      let alive = true;
      void loadBootstrap().then(bootstrap => {
        if (alive && bootstrap && typeof bootstrap.version === 'string') setVersion(bootstrap.version);
      });
      return () => { alive = false; };
    }, []);
    return <EdaVersionLabel version={version} className="eda-sidebar-version" data-eda-sidebar-version data-rail={!wide || undefined}/>;
  }

  /** Shell-level modal mounted in `shell.overlay`; silent until a newer release exists. */
  function Dialog() {
    const current = useSyncExternalStore(subscribe, read, read);
    const release = current.release;
    if (!current.visible || !release) return null;
    const installers = installerRows(release, translate);
    const canInstall = !!preferredInstaller(release);
    return (
      <Modal
        open
        className="eda-update-modal"
        contentClassName="eda-update-modal-content"
        onClose={dismiss}
        title={translate('update.title')}
        closeLabel={translate('update.close')}
        footer={(
          <>
            <Button variant="outline" data-eda-update-dismiss onClick={dismiss} disabled={current.installing}>
              {translate('update.later')}
            </Button>
            {/* One primary per dialog: install when this platform has an
                installer, otherwise the release notes are the next step. */}
            <Button variant={canInstall ? 'outline' : 'primary'} data-eda-update-notes onClick={() => openExternal(release.url)}>
              {translate('update.notes')}
            </Button>
            {canInstall && (
              <Button variant="primary" data-eda-update-install onClick={() => void install()} disabled={current.installing}>
                {current.installing ? translate('update.installing') : translate('update.install')}
              </Button>
            )}
          </>
        )}
      >
        <div className="eda-update-content" data-eda-update-dialog data-eda-update-version={release.version}>
          <div className="eda-update-versions">
            <span className="eda-update-version-current">
              {translate('update.currentLabel', {version: versionLabel(current.current)})}
            </span>
            <IconArrowRight className="eda-update-version-arrow" size={14} />
            <span className="eda-update-version-latest">
              {translate('update.latestLabel', {version: release.version})}
            </span>
          </div>
          <section className="eda-update-section">
            <h3 className="eda-update-section-title">{translate('update.notesTitle')}</h3>
            <p className="eda-update-notes" data-eda-update-notes-text>
              {release.notes || translate('update.notesEmpty')}
            </p>
          </section>
          <section className="eda-update-section">
            <h3 className="eda-update-section-title">{translate(installers.length ? 'update.installersTitle' : 'update.installOptions')}</h3>
            {installers.length > 0 ? (
              <ul className="eda-update-installers">
                {installers.map(row => (
                  <li key={`${row.platform}:${row.name}`}>
                    <a
                      className="eda-update-installer"
                      href={row.url}
                      target="_blank"
                      rel="noreferrer"
                      data-eda-update-download={row.platform}
                      data-eda-update-arch={row.arch}
                    >
                      <span className="eda-update-installer-icon" aria-hidden="true">
                        <IconDownloadOutlineRegular size={16} />
                      </span>
                      <span className="eda-update-installer-text">
                        <strong>{row.label}</strong>
                        <span>{row.name}</span>
                      </span>
                      <span className="eda-update-installer-meta">{row.meta}</span>
                    </a>
                  </li>
                ))}
              </ul>
            ) : (
              <p className="eda-update-hint" data-eda-update-no-assets>{translate('update.noInstallers')}</p>
            )}
          </section>
          {current.error && <p className="eda-update-hint error" role="alert" data-eda-update-error>{current.error}</p>}
        </div>
      </Modal>
    );
  }

  return {start, FooterAction, VersionAction, Dialog};
}

// One controller owns release discovery, installation and the post-restart receipt.
// The receipt comes from the installed application and works even while offline.
import {useEffect, useState, useSyncExternalStore} from 'react';
import {Button, IconDownloadOutlineRegular, Modal} from '@deepseek-ai/dsh-client-ui-primitives';
import {
  acknowledgeUpdate, checkUpdate, getUpdateReceipt, installUpdate, loadBootstrap, onUpdateProgress,
} from './bridge.js';
import {EdaBrandMark, EdaVersionLabel} from './brand.jsx';
import {IconArrowRight, IconCheckCircle, IconChevronDown, IconExternal} from './icons.jsx';
import {registerUpdateController} from './desktop-presentation.js';
import {
  formatAssetSize,
  isNewerVersion,
  localizedNotes,
  readDismissal,
  shouldPrompt,
  versionLabel,
  writeDismissal,
} from './update-core.mjs';

const RELEASE_CHECK_INTERVAL_MS = 30 * 60 * 1000;
const FOREGROUND_CHECK_INTERVAL_MS = 5 * 60 * 1000;

/** Read the prompt storage when the environment provides one. */
function browserStorage() {
  try {
    return typeof window === 'undefined' ? null : window.localStorage;
  } catch {
    return null;
  }
}

// Do not stack a second dialog on top of onboarding, settings or a pending
// confirmation. An invisible sidebar drawer also has role="dialog" on narrow screens.
async function waitForShellQuiet(cancelled) {
  await new Promise(resolve => setTimeout(resolve, 1200));
  while (!cancelled() && [...document.querySelectorAll('[role="dialog"][aria-modal="true"], dialog[open]')]
    .some(node => node.getClientRects().length)) {
    await new Promise(resolve => setTimeout(resolve, 800));
  }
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
  let state = {
    release: null, receipt: null, current: '', visible: false, platform: '', arch: '',
    canInstall: false, installing: false, progress: null, error: '',
  };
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
  let lastCheck = 0;
  let checking = false;

  const dismiss = async () => {
    const {receipt, release, installing} = state;
    if (receipt) {
      publish({visible: false, receipt: null});
      await acknowledgeUpdate(receipt.version);
      void check();
      return;
    }
    // Closing during a download minimizes it to the sidebar. Never turn this
    // into a 24-hour dismissal or interrupt a verified install already in flight.
    if (release && !installing) writeDismissal(browserStorage(), release.version);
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
    if (state.installing) return {ok: true};
    const asset = preferredInstaller(state.release);
    if (!asset || state.receipt) return {ok: false, message: translate('update.installError')};
    publish({
      installing: true, error: '', visible: true,
      progress: {phase: 'downloading', received: 0, total: asset.size},
    });
    const {url, name, sha256, size, version, integrity} = asset;
    const result = await installUpdate({url, name, sha256, size, version, integrity});
    if (!result?.ok) {
      publish({
        installing: false, progress: null, visible: true,
        error: result?.message || translate('update.installError'),
      });
    }
    return result;
  };

  const check = async (interactive = false) => {
    if (disposed || state.installing || state.receipt || (!interactive && (checking || state.visible))) return;
    checking = true;
    lastCheck = Date.now();
    try {
      const bootstrap = await loadBootstrap();
      if (disposed || !bootstrap?.version) return;
      const current = versionLabel(bootstrap.version);
      publish({current, platform: bootstrap.platform, arch: bootstrap.arch, canInstall: bootstrap.canInstallUpdate === true});
      const checked = await checkUpdate();
      if (disposed || !checked?.ok || state.installing || state.receipt || state.visible) return;
      const {release} = checked;
      if (!release || !isNewerVersion(release.tag, current)) {
        publish({release: null});
        return;
      }
      publish({release, error: ''});
      if (!interactive) {
        const cancelled = () => disposed || state.visible || state.release !== release ||
          !shouldPrompt(release.version, readDismissal(browserStorage()), Date.now());
        if (cancelled()) return;
        await waitForShellQuiet(cancelled);
        if (cancelled()) return;
      }
      publish({visible: true});
    } finally {
      checking = false;
    }
  };

  const startup = async () => {
    const bootstrap = await loadBootstrap();
    if (disposed || !bootstrap?.version) return;
    const current = versionLabel(bootstrap.version);
    const {receipt} = await getUpdateReceipt();
    if (disposed) return;
    if (receipt && receipt.version === current && isNewerVersion(current, receipt.previousVersion)) {
      publish({current, receipt});
      await waitForShellQuiet(() => disposed || !state.receipt);
      if (!disposed && state.receipt) publish({visible: true});
    } else {
      await check();
    }
  };

  const start = () => {
    if (started || typeof window === 'undefined') return () => {};
    started = true;
    const unsubscribe = onUpdateProgress(progress => {
      if (disposed || !state.installing || (progress?.version && progress.version !== state.release?.version)) return;
      if (['downloading', 'verifying', 'installing', 'restarting'].includes(progress?.phase)) publish({progress});
    });
    const unregister = registerUpdateController({
      snapshot: () => ({
        currentVersion: state.current || null,
        version: state.receipt?.version || state.release?.version || null,
        visible: state.visible, installing: state.installing, error: state.error,
        installable: !!preferredInstaller(state.release), progress: state.progress, completed: !!state.receipt,
      }),
      action: async action => {
        if (action === 'dismiss') await dismiss();
        else if (action === 'check') await check(true);
        else if (action === 'show') {
          if (!state.release && !state.receipt) await check(true);
          if (!state.release && !state.receipt) throw Error('No newer release is available');
          publish({visible: true});
        } else if (action === 'install') {
          const result = await install();
          if (!result?.ok) throw Error(result?.message || translate('update.installError'));
        } else throw Error('Unknown update action');
      },
    });
    const foreground = () => {
      if (Date.now() - lastCheck >= FOREGROUND_CHECK_INTERVAL_MS) void check();
    };
    void startup();
    const timer = window.setInterval(() => void check(), RELEASE_CHECK_INTERVAL_MS);
    window.addEventListener('focus', foreground);
    window.addEventListener('online', foreground);
    return () => {
      disposed = true;
      unregister();
      unsubscribe?.();
      window.clearInterval(timer);
      window.removeEventListener('focus', foreground);
      window.removeEventListener('online', foreground);
    };
  };

  function progressLabel(progress) {
    const label = translate('update.' + progress.phase);
    return progress.phase === 'downloading' && progress.total > 0
      ? label + ' ' + Math.min(100, Math.floor(progress.received / progress.total * 100)) + '%'
      : label;
  }

  /** Reopen the in-app prompt after dismissal or while downloading. */
  function FooterAction({wide = true}) {
    const current = useSyncExternalStore(subscribe, read, read);
    const {release, progress} = current;
    if (!release) return null;
    const label = progress ? progressLabel(progress) : translate('update.footer', {version: release.version});
    return (
      <button
        type="button"
        className="eda-footer-action eda-update-action"
        onClick={() => publish({visible: true})}
        title={label}
        aria-label={label}
        data-eda-update-version={release.version}
      >
        <IconDownloadOutlineRegular size={16} aria-hidden="true" />
        {wide && <span className="eda-update-label">{label}</span>}
      </button>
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

  function Progress({progress}) {
    const {phase, received, total} = progress;
    const downloading = phase === 'downloading' && total > 0;
    return (
      <div className="eda-update-progress" data-eda-update-phase={phase}>
        <div className="eda-update-progress-label">
          <strong role="status">{progressLabel(progress)}</strong>
          {downloading && <span>{formatAssetSize(received) || '0 B'} / {formatAssetSize(total)}</span>}
        </div>
        <progress aria-label={translate('update.' + phase)} max={downloading ? total : 1}
          value={downloading ? received : undefined} />
        <p className="eda-update-hint">{translate('update.restartHint')}</p>
      </div>
    );
  }

  function Dialog() {
    const current = useSyncExternalStore(subscribe, read, read);
    const {receipt, installing, progress, error} = current;
    const release = receipt || current.release;
    if (!current.visible || !release) return null;
    const installers = receipt ? [] : installerRows(release, translate);
    const preferred = receipt ? null : preferredInstaller(release);
    const notes = localizedNotes(release, translate('__lang'));
    return (
      <Modal
        open
        className="eda-update-modal"
        contentClassName="eda-update-modal-content"
        onClose={dismiss}
        title={translate(receipt ? 'update.complete' : installing ? 'update.inProgress' : 'update.title')}
        closeLabel={translate(installing ? 'update.minimize' : 'update.close')}
        footer={(
          <div className="eda-update-footer">
            {progress && <Progress progress={progress} />}
            {error && <p className="eda-update-hint error" role="alert" data-eda-update-error>{error}</p>}
            <div className="eda-update-actions">
              <button type="button" className="eda-update-link" data-eda-update-notes onClick={() => openExternal(release.url)}>
                {translate('update.notes')} <IconExternal size={14} />
              </button>
              <div className="eda-update-controls">
                <Button variant={receipt ? 'primary' : 'outline'} data-eda-update-dismiss onClick={dismiss}>
                  {translate(receipt ? 'update.done' : installing ? 'update.minimize' : 'update.later')}
                </Button>
                {preferred && !installing && (
                  <Button variant="primary" data-eda-update-install onClick={() => void install()}>
                    {translate(error ? 'update.retry' : 'update.install')}
                  </Button>
                )}
              </div>
            </div>
          </div>
        )}
      >
        <div className="eda-update-content" data-eda-update-dialog data-eda-update-version={release.version}
          data-eda-update-complete={receipt ? 'true' : undefined}>
          <div className="eda-update-versions">
            <EdaBrandMark size={40} className="eda-update-mark" />
            <div className="eda-update-identity">
              <div className="eda-update-version-row">
                <strong>ChipGO</strong>
                <span className="eda-update-version-current">v{receipt?.previousVersion || current.current}</span>
                <IconArrowRight className="eda-update-version-arrow" size={14} />
                <span className="eda-update-version-latest">v{release.version}</span>
              </div>
              {receipt ? (
                <span className="eda-update-success"><IconCheckCircle size={14} />{translate('update.installed')}</span>
              ) : preferred && (
                <span className="eda-update-package">{preferred.label} · {preferred.meta}</span>
              )}
            </div>
          </div>
          <section className="eda-update-section">
            <h3 className="eda-update-section-title">{translate('update.notesTitle')}</h3>
            <div className="eda-update-notes" data-eda-update-notes-text>
              {(notes || translate('update.notesEmpty')).split(/\n+/).map((line, index) =>
                line.startsWith('• ') ? <p key={index} className="eda-update-item">{line.slice(2)}</p> : <p key={index}>{line}</p>)}
            </div>
          </section>
          {!receipt && !installing && (installers.length ? (
            <details className="eda-update-downloads" open={!preferred || !!error}>
              <summary><IconChevronDown size={14} />{translate('update.installersTitle')}</summary>
              <ul className="eda-update-installers">
                {installers.map(row => (
                  <li key={row.name}>
                    <a className="eda-update-installer" href={row.url} target="_blank" rel="noreferrer"
                      title={row.name} data-eda-update-download={row.platform} data-eda-update-arch={row.arch}>
                      <IconDownloadOutlineRegular size={16} />
                      <span className="eda-update-installer-text">{row.label}</span>
                      <span className="eda-update-installer-meta">{row.meta}</span>
                    </a>
                  </li>
                ))}
              </ul>
            </details>
          ) : (
            <p className="eda-update-hint" data-eda-update-no-assets>{translate('update.noInstallers')}</p>
          ))}
        </div>
      </Modal>
    );
  }

  return {start, FooterAction, VersionAction, Dialog};
}

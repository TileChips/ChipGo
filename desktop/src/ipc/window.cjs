'use strict';
const path = require('node:path');
const profile = require('../profile.cjs');
const {isHostUrl} = require('../navigation.cjs');

function registerWindow({
  handle,
  state,
  app,
  appIcon,
  applyBrandIcon,
  bootAppearance,
  createWindow,
  desktopCapturer,
  presentationApi,
  screen,
  secondaryTest,
  showWindow,
  startupOverlay,
  startupStages,
  uiText,
  workbenchTarget,
}) {
  const currentWindow = () => {
    if (!state.win || state.win.isDestroyed())
      throw Object.assign(Error('No application window; launch without --api-only'), {
        code: 'WINDOW_UNAVAILABLE',
      });
    return state.win;
  };
  const showLayoutWindow = require('../layout-window.cjs').createLayoutWindow({
    viewerFile: path.join(profile.componentRoot(app), 'chipgo-workbench/layout-window.html'),
    showWindow,
    getParent: currentWindow,
    appearance: bootAppearance,
    text: uiText,
    resolveEvidence: (path, allowDirectory = false) =>
      workbenchTarget({path}, {allowDirectory}).target,
    icon: appIcon,
  });
  handle('eda-desktop:layout-window', (_event, ...args) => showLayoutWindow(...args));
  const windowState = () => ({
    ok: true,
    contentBounds: currentWindow().getContentBounds(),
    zoomFactor: currentWindow().webContents.getZoomFactor(),
    title: currentWindow().getTitle(),
    maximized: currentWindow().isMaximized(),
    minimized: currentWindow().isMinimized(),
    fullScreen: currentWindow().isFullScreen(),
    visible: currentWindow().isVisible(),
    focused: currentWindow().isFocused(),
  });
  handle('eda-desktop:window-state', windowState);
  handle('eda-desktop:caption-menu', (_event, args = {}) => {
    const {menus, commands} = require('../window-caption-menu.cjs');
    const {action, command, menu} = args;
    if (action === 'run') {
      if (!commands.includes(command)) throw Error('Unknown caption menu command');
      const contents = currentWindow().webContents;
      const edit = {
        undo: 'undo',
        redo: 'redo',
        cut: 'cut',
        copy: 'copy',
        paste: 'paste',
        'select-all': 'selectAll',
      };
      if (Object.hasOwn(edit, command)) {
        contents[edit[command]]();
        return {ok: true};
      }
      if (['zoom-in', 'zoom-out', 'zoom-reset'].includes(command)) {
        const level =
          command === 'zoom-reset' ? 0 : contents.getZoomLevel() + (command === 'zoom-in' ? 1 : -1);
        contents.setZoomFactor(Math.min(2, Math.max(0.5, 1.2 ** level)));
        return {zoomFactor: contents.getZoomFactor()};
      }
    } else if (action === 'open') {
      if (!Object.hasOwn(menus, menu)) throw Error('Unknown caption menu');
    } else if (action !== 'state' && action !== 'close') throw Error('Unknown caption menu action');
    return presentationApi('caption-menu', args);
  });
  handle('eda-desktop:set-window', async (_event, args = {}) => {
    if (!args || typeof args !== 'object' || Array.isArray(args))
      throw Error('Expected an arguments object');
    if (
      args.state !== undefined &&
      !['normal', 'maximized', 'minimized', 'fullscreen'].includes(args.state)
    )
      throw Error('Unknown window state');
    if (args.focus !== undefined && typeof args.focus !== 'boolean')
      throw Error('focus must be a boolean');
    for (const [key, min, max] of [
      ['width', 840, 3840],
      ['height', 640, 2160],
      ['zoomFactor', 0.5, 2],
    ]) {
      if (
        args[key] !== undefined &&
        (!Number.isFinite(args[key]) || args[key] < min || args[key] > max)
      )
        throw Error(`${key} must be between ${min} and ${max}`);
    }
    if (args.focus === true && (!state.win || state.win.isDestroyed()) && state.host?.url)
      await createWindow(state.host.url);
    const window = currentWindow(),
      [width, height] = window.getContentSize();
    if (args.width !== undefined || args.height !== undefined || args.state === 'normal') {
      window.setFullScreen(false);
      if (window.isMinimized()) window.restore();
      if (window.isMaximized()) window.unmaximize();
    }
    if (args.width !== undefined || args.height !== undefined) {
      if (secondaryTest) window.setOpacity(0);
      window.setContentSize(Math.round(args.width ?? width), Math.round(args.height ?? height));
      if (secondaryTest) showWindow(window, false);
    }
    if (args.zoomFactor !== undefined) window.webContents.setZoomFactor(args.zoomFactor);
    if (args.state === 'maximized') window.maximize();
    if (args.state === 'minimized') window.minimize();
    if (args.state === 'fullscreen') window.setFullScreen(true);
    if (args.focus === true) {
      if (window.isMinimized()) window.restore();
      if (!secondaryTest) window.setSkipTaskbar(false);
      showWindow(window, true, true);
    }
    return windowState();
  });
  handle('eda-desktop:refresh-brand-icon', () => applyBrandIcon(currentWindow()));
  handle('eda-desktop:capture-taskbar', async () => {
    if (process.platform !== 'win32') return {ok: false, code: 'unsupported-platform'};
    const display = screen.getDisplayMatching(currentWindow().getBounds());
    const b = display.bounds,
      w = display.workArea;
    const gaps = [
      {x: 0, y: 0, width: b.width, height: w.y - b.y},
      {x: 0, y: w.y + w.height - b.y, width: b.width, height: b.y + b.height - w.y - w.height},
      {x: 0, y: 0, width: w.x - b.x, height: b.height},
      {x: w.x + w.width - b.x, y: 0, width: b.x + b.width - w.x - w.width, height: b.height},
    ]
      .filter((r) => r.width > 0 && r.height > 0)
      .sort((a, b) => b.width * b.height - a.width * a.height);
    if (!gaps.length) return {ok: false, code: 'taskbar-not-visible'};
    const sources = await desktopCapturer.getSources({
      types: ['screen'],
      thumbnailSize: {
        width: Math.round(b.width * display.scaleFactor),
        height: Math.round(b.height * display.scaleFactor),
      },
    });
    const source = sources.find((item) => item.display_id === String(display.id));
    if (!source || source.thumbnail.isEmpty()) return {ok: false, code: 'capture-unavailable'};
    const size = source.thumbnail.getSize(),
      r = gaps[0],
      sx = size.width / b.width,
      sy = size.height / b.height;
    const crop = source.thumbnail.crop({
      x: Math.round(r.x * sx),
      y: Math.round(r.y * sy),
      width: Math.round(r.width * sx),
      height: Math.round(r.height * sy),
    });
    return {
      ok: true,
      mediaType: 'image/png',
      ...crop.getSize(),
      data: crop.toPNG().toString('base64'),
    };
  });
  handle('eda-desktop:capture', async (event, args = {}) => {
    const window = currentWindow();
    if (!isHostUrl(window.webContents.getURL(), state.host?.url))
      throw Error('Host page is not ready');
    if (event.api && args.target === 'layout') return showLayoutWindow('capture');
    const snapshot = await window.webContents.capturePage();
    return {
      ok: true,
      mediaType: 'image/png',
      width: snapshot.getSize().width,
      height: snapshot.getSize().height,
      data: snapshot.toPNG().toString('base64'),
    };
  });
  handle('eda-desktop:loading-preview', async (_event, args = {}) => {
    const window = currentWindow();
    await window.webContents.executeJavaScript(startupOverlay.removeOverlayScript());
    if (args.visible) {
      const stage = args.stage ?? 'images';
      const progress = args.stage ? startupStages[stage].percent : 65;
      await window.webContents.executeJavaScript(
        startupOverlay.bootOverlayScript({...bootAppearance(), stage, progress}),
      );
    }
    return {ok: true, visible: args.visible, preview: true};
  });
  handle('eda-desktop:reload-ui', () => {
    const window = currentWindow();
    if (!isHostUrl(window.webContents.getURL(), state.host?.url))
      throw Error('Host page is not ready');
    setTimeout(() => {
      if (!window.isDestroyed()) window.webContents.reload();
    }, 250);
    return {ok: true, hostRetained: true};
  });
}

module.exports = {registerWindow};

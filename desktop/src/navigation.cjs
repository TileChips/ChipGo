function isHostUrl(target, hostUrl) {
  try {
    const source = new URL(hostUrl);
    const candidate = new URL(target);
    return source.protocol === 'http:' && source.hostname === '127.0.0.1' &&
      candidate.origin === source.origin && !candidate.username && !candidate.password;
  } catch { return false; }
}
function assertDesktopSender(event, window, hostUrl) {
  if (!window || window.isDestroyed() || event.sender !== window.webContents ||
      event.senderFrame !== window.webContents.mainFrame || !isHostUrl(event.senderFrame?.url, hostUrl))
    throw Error('Untrusted desktop IPC sender');
}
const workbenchPermissions = new Set(['clipboard-read', 'clipboard-sanitized-write', 'fullscreen', 'notifications']);
function canUseWorkbenchPermission(contents, window, hostUrl, permission, requestingUrl, isMainFrame) {
  return Boolean(window && !window.isDestroyed() && contents === window.webContents && isMainFrame === true &&
    workbenchPermissions.has(permission) && isHostUrl(requestingUrl, hostUrl) && isHostUrl(contents.getURL(), hostUrl));
}
module.exports = {isHostUrl, assertDesktopSender, canUseWorkbenchPermission};

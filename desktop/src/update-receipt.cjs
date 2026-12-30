'use strict';
const fs = require('node:fs');
const path = require('node:path');
const {readJsonSafe, writeJsonAtomic} = require('./data-dir.cjs');

// Loopback origins change across restarts, so localStorage cannot reliably
// carry the notes. Keep only bounded display fields in the active profile.
// The renderer never supplies the release text or an executable path here.
function updateReceiptStore(userData, repository, appVersion) {
  const file = path.join(userData, 'dsh-home', 'chipgo-update-receipt.json');
  const releaseUrl = (version) => 'https://github.com/' + repository + '/releases/tag/v' + version;

  function receiptFields(version, previousVersion, release) {
    const record = {version, previousVersion, url: releaseUrl(version)};
    for (const field of ['notes', 'notesZh', 'notesEn', 'publishedAt']) {
      if (typeof release?.[field] === 'string')
        record[field] = release[field].slice(0, field === 'publishedAt' ? 64 : 1201);
    }
    return record;
  }

  function save(version, release, windowsDirectory) {
    const fields = receiptFields(
      version,
      appVersion(),
      release?.version === version ? release : null,
    );
    if (windowsDirectory) fields.download = path.basename(windowsDirectory);
    writeJsonAtomic(file, fields, {mode: 0o600, flush: true});
  }

  function current() {
    const stat = fs.lstatSync(file, {throwIfNoEntry: false});
    if (!stat?.isFile() || stat.size > 32 * 1024) return null;
    const item = readJsonSafe(file);
    // A canceled installation, rollback or same-version reinstallation
    // must never announce a successful update.
    if (
      !item ||
      item.version !== appVersion() ||
      item.url !== releaseUrl(item.version) ||
      !/^\d+\.\d+\.\d+$/.test(item.version) ||
      typeof item.previousVersion !== 'string' ||
      item.previousVersion.length > 64 ||
      !/^\d+\.\d+\.\d+(?:-[\w.-]+)?$/.test(item.previousVersion)
    )
      return null;
    return receiptFields(item.version, item.previousVersion, item);
  }

  // NSIS runs after Electron exits, so its temporary EXE can only be
  // removed on the next start. Never recursively delete a path from disk.
  async function removeInstaller(temp, version) {
    if (!current() || version !== appVersion()) return;
    const {download} = readJsonSafe(file) || {};
    if (typeof download !== 'string' || !/^chipgo-update-[A-Za-z0-9]{6}$/.test(download)) return;
    const dir = path.join(temp, download);
    const stat = await fs.promises.lstat(dir).catch(() => null);
    if (!stat?.isDirectory()) return;
    const exe = path.join(dir, 'ChipGO-' + version + '-windows-x64-online.exe');
    await fs.promises.unlink(exe).catch((error) => {
      if (error.code !== 'ENOENT') throw error;
    });
    await fs.promises.rmdir(dir);
  }

  function clear() {
    fs.rmSync(file, {force: true});
  }

  return {save, current, clear, removeInstaller};
}

module.exports = {updateReceiptStore};

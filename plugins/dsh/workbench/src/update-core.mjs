// Pure logic for the in-app update notice.
//
// Everything here is deterministic and side-effect free so `node:test` can cover the
// release parsing, installer selection and prompt-suppression rules without a DOM,
// a network or the official shell. The React surfaces live in update.jsx.

import {NATIVE_SETUP_SCHEMA, isSetupVersion, setupInstallerIdentity} from '../../shared/setup-release-contract.mjs';

/** Official public release endpoint; desktop builds override it through `EDA_RELEASE_API`. */
import repositories from '../../shared/release.json' with {type:'json'};

export const DEFAULT_RELEASE_API = `https://api.github.com/repos/${repositories.publicRelease}/releases/latest`;

/** `localStorage` key holding the last dismissed prompt (`{version, at}`). */
export const UPDATE_DISMISS_KEY = 'eda-client:update-dismissed';

/** A dismissed version is offered again after 24 hours. */
export const REMIND_INTERVAL_MS = 24 * 60 * 60 * 1000;

/** Release notes rendered inside the prompt stay bounded. */
export const NOTES_EXCERPT_LIMIT = 1200;

/**
 * Normalize a release tag/build version to numeric components for safe comparison.
 * @param {unknown} value - a release tag or prerelease build version.
 * @returns {number[]|null} `[major, minor, patch]`, or null when not numeric.
 */
export function versionParts(value) {
  const match = /^v?(\d+)(?:\.(\d+))?(?:\.(\d+))?/.exec(String(value || '').trim());
  return match ? [Number(match[1]), Number(match[2] || 0), Number(match[3] || 0)] : null;
}

/** Return true only when the candidate is a newer stable release. */
export function isNewerVersion(candidate, current) {
  const next = versionParts(candidate);
  const installed = versionParts(current);
  if (!next || !installed) return false;
  for (let index = 0; index < 3; index += 1) {
    if (next[index] !== installed[index]) return next[index] > installed[index];
  }
  return /^v?\d+\.\d+\.\d+$/.test(String(candidate).trim()) &&
    /^v?\d+\.\d+\.\d+-[a-z0-9.-]+$/i.test(String(current).trim());
}

/** Remove a leading v when displaying a version tag. */
export function versionLabel(value) {
  const text = String(value || '').trim();
  return /^v\d/i.test(text) ? text.slice(1) : text;
}

/**
 * Validate the Release API override coming from the native bootstrap.
 * Mirrors and local fixtures may use plain HTTP; anything unusable falls back to the
 * official endpoint so a bad environment variable can never break the check.
 */
export function normalizeReleaseApi(value) {
  const text = typeof value === 'string' ? value.trim() : '';
  return /^https?:\/\/\S+$/i.test(text) ? text : DEFAULT_RELEASE_API;
}

// Split before truncating. The public release lists English first and can easily
// fill an entire excerpt before the Chinese section starts. Keep plain text only.
function releaseSections(body) {
  const text = String(body || '').replace(/<!--[\s\S]*?(?:-->|$)/g, '').replace(/\r\n?/g, '\n');
  const sections = {common: [], en: [], zh: []};
  let language = 'common';
  let fence = '';
  for (const line of text.split('\n')) {
    const marker = /^\s*(```|~~~)/.exec(line)?.[1];
    if (marker) {
      if (!fence || fence === marker) fence = fence ? '' : marker;
      continue;
    }
    if (fence) continue;
    const heading = line.trim().replace(/^#{1,6}\s+/, '').replace(/\*\*/g, '').trim();
    if (/^(?:English|En|Changelog\s*\(English\)|Release notes\s*\(English\))$/i.test(heading)) {
      language = 'en';
    } else if (/^(?:简体中文|中文|zh(?:[-_]CN)?|(?:更新日志|发布说明)[（(]中文[）)])$/i.test(heading)) {
      language = 'zh';
    } else if (/^#{1,6}\s+/.test(line) && /^(?:Downloads?(?:\s*\/\s*安装包)?|安装包(?:\s*\/\s*Downloads?)?)$/i.test(heading)) {
      break;
    } else {
      sections[language].push(line);
    }
  }
  return sections;
}

/** Bound and normalize release notes for the in-app summary. */
export function releaseNotesExcerpt(body, limit = NOTES_EXCERPT_LIMIT) {
  const plain = String(body || '')
    .replace(/<!--[\s\S]*?(?:-->|$)/g, '')
    .replace(/\r\n?/g, '\n')
    .replace(/^[ \t]{0,3}#{1,6}[ \t]*/gm, '')
    .replace(/^[ \t]*(?:[-*+]|\d+\.)[ \t]+/gm, '• ')
    .replace(/^[ \t]*(?:---+|___+|\|.*\|)[ \t]*$/gm, '')
    .replace(/!\[[^\]\n]*\]\([^\n)]*\)/g, '')
    .replace(/\[([^\]\n]+)\]\([^\n)]*\)/g, '$1')
    .replace(/<\/?[a-z][^<>\n]*>/gi, '')
    .replace(/\*\*|__|`/g, '')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
    .replace(/^(?:ChipGO|EDA-Agent)[ \t]+v?\d[^\n]*\n+/i, '')
    .trim();
  const max = Number.isFinite(limit) && limit > 0 ? Math.floor(limit) : NOTES_EXCERPT_LIMIT;
  return plain.length <= max ? plain : `${plain.slice(0, max).trimEnd()}…`;
}

function releaseNotes(body) {
  const {common, en, zh} = releaseSections(body);
  const notesEn = releaseNotesExcerpt(en.join('\n'));
  const notesZh = releaseNotesExcerpt(zh.join('\n'));
  return {
    notes: notesEn || notesZh || releaseNotesExcerpt(common.join('\n')),
    ...(notesEn && {notesEn}),
    ...(notesZh && {notesZh}),
  };
}

export function localizedNotes(release, locale) {
  return (locale === 'zh' ? release.notesZh : release.notesEn) || release.notes || '';
}

/** Human-readable installer size for the download rows. */
export function formatAssetSize(bytes) {
  const value = Number(bytes);
  if (!Number.isFinite(value) || value <= 0) return '';
  if (value >= 1024 ** 3) return `${(value / 1024 ** 3).toFixed(1)} GB`;
  if (value >= 1024 ** 2) return `${(value / 1024 ** 2).toFixed(1)} MB`;
  if (value >= 1024) return `${Math.round(value / 1024)} KB`;
  return `${Math.round(value)} B`;
}

const ARCH_ORDER = ['universal', 'arm64', 'x64', 'unknown'];

/** Infer the CPU architecture an installer asset is built for, from its file name. */
export function assetArch(name) {
  const base = String(name || '').toLowerCase();
  if (/universal/.test(base)) return 'universal';
  if (/(?:arm64|aarch64|apple[-_.]?silicon)/.test(base)) return 'arm64';
  if (/(?:x64|x86_64|amd64|intel)/.test(base)) return 'x64';
  return 'unknown';
}

/** Normalize one GitHub Release asset entry; unusable entries are dropped. */
function normalizeAsset(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const name = String(raw.name || '').trim();
  // GitHub returns the display casing of the repository even for a canonical download URL.
  const url = String(raw.browser_download_url || raw.url || '').trim()
    .replace('https://github.com/TileChips/ChipGo/releases/download/', 'https://github.com/TileChips/ChipGO/releases/download/');
  if (!name || !/^https?:\/\/\S+$/i.test(url)) return null;
  const size = Number(raw.size);
  const digest = String(raw.digest || raw.sha256 || '').trim().replace(/^sha256:/i, '').toLowerCase();
  return {
    name,
    url,
    size: Number.isFinite(size) && size >= 0 ? size : 0,
    sha256: /^[a-f0-9]{64}$/.test(digest) ? digest : '',
    arch: assetArch(name),
  };
}

/**
 * Pick the downloadable installers offered by the prompt.
 *
 * Windows uses the `.exe` assets. macOS prefers one `.dmg` per architecture and only
 * falls back to `.zip` when that architecture has no `.dmg`; Apple Silicon/Intel
 * builds are therefore both listed instead of being collapsed into one link.
 * Portable archives with unknown architecture are kept only when no macOS installer
 * was published at all (see `hasInstallers`).
 *
 * @param {unknown} rawAssets - `release.assets` array from the GitHub JSON.
 * @param {string} version - normalized release version.
 * @returns {{windows: object[], linux: object[], macos: object[], hasInstallers: boolean}}
 */
export function pickReleaseAssets(rawAssets, version = '', schemaVersion) {
  const entries = (Array.isArray(rawAssets) ? rawAssets : []).map(normalizeAsset).filter(Boolean);
  const windows = [];
  const linux = [];
  if (schemaVersion === NATIVE_SETUP_SCHEMA || isSetupVersion(version)) {
    const macos = [];
    const groups = {windows, linux, macos};
    for (const entry of entries) {
      const identity = setupInstallerIdentity(entry.name, version, schemaVersion);
      if (identity?.mode === 'online') groups[identity.platform].push({...entry, ...identity});
    }
    return {...groups, hasInstallers: windows.length + linux.length + macos.length > 0};
  }
  const macGroups = new Map();
  for (const entry of entries) {
    if (!entry.name.startsWith('ChipGO-')) continue;
    if (/\.exe$/i.test(entry.name)) {
      windows.push({...entry, platform: 'windows', kind: 'exe'});
      continue;
    }
    if (!/\.(?:dmg|zip)$/i.test(entry.name)) continue;
    const kind = /\.dmg$/i.test(entry.name) ? 'dmg' : 'zip';
    const current = macGroups.get(entry.arch);
    // Prefer the .dmg installer; a .zip is only the fallback for the same architecture.
    if (current === undefined || (current.kind !== 'dmg' && kind === 'dmg')) {
      macGroups.set(entry.arch, {...entry, platform: 'macos', kind});
    }
  }
  // Unknown architecture last: an unlabelled build must not displace arm64/x64 rows.
  const byArch = (left, right) => ARCH_ORDER.indexOf(left.arch) - ARCH_ORDER.indexOf(right.arch);
  windows.sort(byArch);
  const macos = [...macGroups.values()].sort(byArch);
  return {windows, linux, macos, hasInstallers: windows.length > 0 || macos.length > 0};
}

/**
 * Parse a GitHub `releases/latest` payload into the small shape the prompt renders.
 * Drafts, pre-releases and unusable payloads return null so the UI stays silent.
 *
 * @param {unknown} value - decoded JSON body.
 * @returns {{tag: string, version: string, url: string, notes: string, assets: object, publishedAt: string}|null}
 */
export function parseRelease(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  if (value.draft === true || value.prerelease === true) return null;
  const tag = String(value.tag_name || '').trim();
  const version = versionLabel(tag);
  if (!/^\d+\.\d+\.\d+$/.test(version)) return null;
  const url = String(value.html_url || '').trim();
  // Mirrors and local fixtures may expose plain HTTP pages; anything else is unusable.
  if (!/^https?:\/\/\S+$/i.test(url)) return null;
  const schemaVersion = /<!-- chipgo-release-schema:(\d+) -->/.exec(value.body || '')?.[1];
  const setupSchema = Number(schemaVersion) === NATIVE_SETUP_SCHEMA ? NATIVE_SETUP_SCHEMA : undefined;
  return {
    tag: tag || version,
    ...(setupSchema === undefined ? {} : {setupSchema}),
    version,
    url,
    ...releaseNotes(value.body),
    assets: pickReleaseAssets(value.assets, version, setupSchema),
    publishedAt: typeof value.published_at === 'string' ? value.published_at : '',
  };
}

/** Read the last dismissed prompt; corrupt or unavailable storage reads as "none". */
export function readDismissal(storage) {
  try {
    const raw = storage && typeof storage.getItem === 'function' ? storage.getItem(UPDATE_DISMISS_KEY) : null;
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    const version = typeof parsed?.version === 'string' ? parsed.version.trim() : '';
    const at = Number(parsed?.at);
    if (!version || !Number.isFinite(at) || at <= 0) return null;
    return {version, at};
  } catch {
    return null;
  }
}

/** Persist one "remind me later" decision; storage failures stay silent. */
export function writeDismissal(storage, version, at = Date.now()) {
  const normalized = typeof version === 'string' ? version.trim() : '';
  if (!normalized) return null;
  const timestamp = Number(at);
  const record = {version: normalized, at: Number.isFinite(timestamp) && timestamp > 0 ? timestamp : Date.now()};
  try {
    if (storage && typeof storage.setItem === 'function') {
      storage.setItem(UPDATE_DISMISS_KEY, JSON.stringify(record));
    }
  } catch {
    // Private mode / disabled storage: the prompt simply behaves as never dismissed.
  }
  return record;
}

/** Whether two version strings identify the same release (`1.4.0` == `v1.4.0`). */
function sameVersion(left, right) {
  const first = String(left || '').trim();
  const second = String(right || '').trim();
  if (!first || !second) return false;
  if (first === second) return true;
  const a = versionParts(first);
  const b = versionParts(second);
  return a !== null && b !== null && a[0] === b[0] && a[1] === b[1] && a[2] === b[2];
}

/**
 * Decide whether a newly detected version should open the prompt.
 *
 * A different (newer) version always prompts. The same version stays quiet for
 * `REMIND_INTERVAL_MS` after the user dismissed it, then prompts again. Version
 * identities are compared numerically, so `v1.4.0` and `1.4.0` are the same release.
 *
 * @param {string} version - detected release tag/version.
 * @param {{version: string, at: number}|null} dismissal - last stored dismissal.
 * @param {number} [now] - current epoch milliseconds.
 */
export function shouldPrompt(version, dismissal, now = Date.now()) {
  const target = typeof version === 'string' ? version.trim() : '';
  if (!target) return false;
  if (!dismissal || typeof dismissal !== 'object') return true;
  if (!sameVersion(dismissal.version, target)) return true;
  const at = Number(dismissal.at);
  if (!Number.isFinite(at) || at <= 0) return true;
  const current = Number(now);
  if (!Number.isFinite(current)) return true;
  return current - at >= REMIND_INTERVAL_MS;
}

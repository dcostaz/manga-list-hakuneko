'use strict';

/**
 * L4: reach. HakuNeko Desktop's two JSON files, the download folder and its connector cache, at the paths each call's
 * grant names (`view.paths`, contract A19: `bookmarksPath`, `chaptermarksPath`, `downloadBaseDir`,
 * `connectorCachePath`), never a setting.
 *
 * - `hakuneko.bookmarks`:    [{ title: { connector, manga }, key: { connector, manga } }] — the one list.
 * - `hakuneko.chaptermarks`: [{ mangaID, connectorID, chapterID, chapterTitle }] — the last chapter read per entry.
 * - `<cache>/mjs/connectors/*.mjs`: one site per file, `super.id`, `super.label` and `this.url` — each site's address.
 *
 * A file that is missing, a folder, unreadable, not JSON or not an array is `source_error` (A25), never an empty list.
 * The connector cache only adds to them: a cache that is missing or unreadable gives no addresses, never an error.
 * A write is atomic (a temporary file, then a rename) and made once: nothing here retries it (A26).
 */

const path = require('path');
const fs = require('fs').promises;
const { PluginError, resultCapOf } = require('@manga-list/plugin-sdk');

/**
 * @param {string} filePath
 * @returns {Promise<any[]>}
 */
async function readArray(filePath) {
  let raw;
  try {
    raw = await fs.readFile(filePath, 'utf8');
  } catch (error) {
    const code = error && typeof error === 'object' ? /** @type {any} */ (error).code : '';
    if (code === 'EISDIR') {
      throw new PluginError('source_error', `${filePath} is a folder, not a file. Point this setting at the hakuneko.bookmarks/hakuneko.chaptermarks JSON file inside it.`);
    }
    throw new PluginError('source_error', `Failed to read ${filePath}: ${error instanceof Error ? error.message : String(error)}`);
  }
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    throw new PluginError('source_error', `Failed to parse ${filePath}: ${error instanceof Error ? error.message : String(error)}`);
  }
  if (!Array.isArray(parsed)) {
    throw new PluginError('source_error', `${filePath} is not a JSON array`);
  }
  return parsed;
}

/**
 * Atomic JSON write: a temporary file, then a rename. A failure is `source_error`.
 * @param {string} filePath
 * @param {unknown} data
 * @returns {Promise<void>}
 */
async function writeArray(filePath, data) {
  const tmpPath = `${filePath}.tmp`;
  try {
    await fs.writeFile(tmpPath, JSON.stringify(data, null, 2), 'utf8');
    await fs.rename(tmpPath, filePath);
  } catch (error) {
    throw new PluginError('source_error', `Failed to write ${filePath}: ${error instanceof Error ? error.message : String(error)}`);
  }
}

/** How long a folder check waits for the download folder's share before answering it as not checked. */
const FOLDER_CHECK_BUDGET_MS = 3000;

/** @typedef {'present' | 'missing' | 'unchecked'} FolderState */

/**
 * The folder check (Manga List Plan-2026Q4-read-now-follow-ups, Decisions 6 and 7): asynchronous, so it never blocks the
 * app, and one at a time, since until the share answers a check holds one of the threads the whole app's file reads
 * share. A folder is `present` (a directory), `missing` (anything else, any stat failure included), or `unchecked`: the
 * check took longer than its budget, or another check was still unanswered when it was asked, so none was started.
 * @param {{ stat: (folderPath: string) => Promise<{ isDirectory(): boolean }>, budgetMs?: number }} deps
 * @returns {(folderPath: string | null | undefined) => Promise<FolderState>}
 */
function createFolderCheck({ stat, budgetMs = FOLDER_CHECK_BUDGET_MS }) {
  let unanswered = false;
  return (folderPath) => {
    if (!folderPath) return Promise.resolve(/** @type {FolderState} */ ('missing'));
    if (unanswered) return Promise.resolve(/** @type {FolderState} */ ('unchecked'));
    unanswered = true;
    /** @type {Promise<FolderState>} */
    const checked = Promise.resolve()
      .then(() => stat(folderPath))
      .then(
        (st) => /** @type {FolderState} */ (st.isDirectory() ? 'present' : 'missing'),
        () => /** @type {FolderState} */ ('missing'),
      )
      .finally(() => { unanswered = false; });
    /** @type {ReturnType<typeof setTimeout> | undefined} */
    let timer;
    /** @type {Promise<FolderState>} */
    const budget = new Promise((resolve) => { timer = setTimeout(() => resolve('unchecked'), budgetMs); });
    return Promise.race([checked, budget]).finally(() => clearTimeout(timer));
  };
}

/** The one folder check this plugin runs at a time, across every instance and call (Decision 7). */
const checkFolder = createFolderCheck({ stat: (folderPath) => fs.stat(folderPath) });

/** @typedef {import('./hakuneko-mapping.cjs').ConnectorSite} ConnectorSite */

/** A connector's id, name and literal address, as its file declares them (`super.id = 'x'`, `this.url = 'https://…'`). */
const CONNECTOR_ID = /\bsuper\.id\s*=\s*(['"])([^'"]+)\1/;
const CONNECTOR_LABEL = /\bsuper\.label\s*=\s*(['"])([^'"]+)\1/;
const CONNECTOR_URL = /\bthis\.url\s*=\s*(['"])(https?:\/\/[^'"\s]+)\1/;

/**
 * The sites HakuNeko's connector cache declares, by connector id: a site whose file sets its address at run time has
 * its name and no address. A folder that cannot be read gives none; a file that cannot be read or declares no id is
 * passed over.
 * @param {string} cachePath
 * @returns {Promise<Map<string, ConnectorSite>>}
 */
async function readConnectorSites(cachePath) {
  /** @type {Map<string, ConnectorSite>} */
  const sites = new Map();
  const dir = path.join(cachePath, 'mjs', 'connectors');
  /** @type {string[]} */
  let names = [];
  try {
    names = (await fs.readdir(dir)).filter((name) => name.toLowerCase().endsWith('.mjs'));
  } catch {
    return sites;
  }
  for (const name of names) {
    let text = '';
    try {
      text = await fs.readFile(path.join(dir, name), 'utf8');
    } catch {
      continue;
    }
    const id = CONNECTOR_ID.exec(text);
    if (!id) continue;
    const label = CONNECTOR_LABEL.exec(text);
    const url = CONNECTOR_URL.exec(text);
    sites.set(id[2], {
      ...(label ? { label: label[2] } : {}),
      ...(url ? { address: url[2].replace(/\/+$/, '') } : {}),
    });
  }
  return sites;
}

/**
 * The client factory: each call's client reads and writes the files its grant names.
 * @param {{ settings: Record<string, unknown>, utils: Record<string, any> }} deps
 */
function createClient({ settings, utils }) {
  /** @param {string} text */
  const sanitize = (text) => (utils && typeof utils.sanitizeForSearch === 'function'
    ? utils.sanitizeForSearch(text)
    : (typeof text === 'string' ? text.normalize('NFKD').toLowerCase().replace(/[^a-z0-9]+/g, '') : ''));
  const resultCap = resultCapOf(settings);
  /**
   * The connector cache's sites, the plugin's own state keyed by the path (contract §2, `file-path`): read once, and
   * again when the cache's `version` file changes (HakuNeko updated its connectors).
   * @type {Map<string, { version: string, sites: Promise<Map<string, ConnectorSite>> }>}
   */
  const connectorCache = new Map();
  /** @param {string | undefined} cachePath @returns {Promise<Map<string, ConnectorSite>>} */
  const connectorSites = async (cachePath) => {
    if (!cachePath) return new Map();
    let version = '';
    try {
      version = (await fs.readFile(path.join(cachePath, 'version'), 'utf8')).trim();
    } catch {
      version = '';
    }
    const held = connectorCache.get(cachePath);
    if (held && held.version === version) return held.sites;
    const sites = readConnectorSites(cachePath);
    connectorCache.set(cachePath, { version, sites });
    return sites;
  };

  return (/** @type {{ paths: Record<string, string> | null }} */ view) => {
    const paths = view.paths || {};
    return {
      downloadBaseDir: paths.downloadBaseDir,
      sanitize,
      /** A36: the most hits an `allHits` search answers. */
      resultCap,
      bookmarks: () => readArray(paths.bookmarksPath),
      chaptermarks: () => readArray(paths.chaptermarksPath),
      /** Each site's name and address, by connector id, from the connector cache. */
      sites: () => connectorSites(paths.connectorCachePath),
      writeBookmarks: (/** @type {unknown[]} */ data) => writeArray(paths.bookmarksPath, data),
      writeChaptermarks: (/** @type {unknown[]} */ data) => writeArray(paths.chaptermarksPath, data),
      /** The title's download folder: present, missing, or not checked (`createFolderCheck`). */
      folderState: checkFolder,
    };
  };
}

/** @typedef {ReturnType<ReturnType<typeof createClient>>} HakunekoClient */

module.exports = { createClient, createFolderCheck, FOLDER_CHECK_BUDGET_MS, readArray, writeArray, readConnectorSites };

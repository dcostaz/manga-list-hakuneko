'use strict';

/**
 * HakuNeko adapter: L3a, the definition (Plan-2026Q4-adapter-plugin-standardization Phase 4).
 *
 * HakuNeko Desktop keeps its one reading list in `hakuneko.bookmarks` and the last chapter read per entry in
 * `hakuneko.chaptermarks`. No remote API and no credential: the files' paths are the access grant, arriving with each
 * call (`view.paths`, contract A19), never read from settings.
 *
 * Offers (manifest): `file-path`, `search.query`, `enrich`, `sync.pull`, `sync.push` (the chapter axis only),
 * `sync.list` and `watch.list` (one method, `getReadingList`; the bookmarks file is the source's whole holding, A28),
 * `subscribe.add` and `subscribe.remove` (a bookmark row's presence is membership; the manifest pushes every host status
 * to the one `bookmarks` list and pulls it as no status, A16), `watch.summary`, `retrieve.chapterList` and
 * `retrieve.chapterPages` (the title's downloaded chapters, hakuneko-downloads.cjs; contract 4.9.0, A43); and the
 * workspace surface's own-data reads, `listEntries` and `getEntry` (§5.4). The files are hakuneko-source.cjs's, the
 * shapes hakuneko-mapping.cjs's.
 *
 * Contract 4.4.0: each search candidate carries its record (A32) — the bookmark's site, last chapter read and folder;
 * and `allHits` answers every matching bookmark up to `search.resultCap` (A35, A36). The candidates are the bookmarks
 * (A38). HakuNeko is its four granted paths and nothing else: the connector cache gives each site's address, so a
 * candidate on a known site carries the series' address as its `canonicalUrl` and its link. `search.lookup` answers one
 * bookmark opened, with its cover read from the series' page on its site: the one thing HakuNeko has for a title beyond
 * its search answer (contract §2).
 */

const path = require('path');
const { definePlugin, notFoundEntry, PluginError } = require('@manga-list/plugin-sdk');
const manifest = require(path.join(__dirname, 'plugin-package.json'));
const settings = require(path.join(__dirname, 'hakuneko-plugin-settings.json'));
const { createClient } = require(path.join(__dirname, 'hakuneko-source.cjs'));
const map = require(path.join(__dirname, 'hakuneko-mapping.cjs'));
const { createDownloads } = require(path.join(__dirname, 'hakuneko-downloads.cjs'));

/** The downloaded chapters this instance reads, its archives' directories kept while unchanged. */
const downloads = createDownloads();

/** @typedef {import('./hakuneko-source.cjs').HakunekoClient} HakunekoClient */
/** @typedef {import('./hakuneko-mapping.cjs').Bookmark} Bookmark */
/** @typedef {import('@manga-list/plugin-sdk').PluginMatchCandidate} PluginMatchCandidate */
/** @typedef {import('@manga-list/plugin-sdk').PluginSearchOptions} PluginSearchOptions */

/**
 * `search`'s options: the contract's (`allHits`, A35) and HakuNeko's own matching knobs, which a caller may pass.
 * @typedef {PluginSearchOptions & { limit?: number, enableFuzzy?: boolean, maxEditDistance?: number, minSimilarity?: number }} HakunekoSearchOptions
 */

/** @param {{ client: HakunekoClient }} view @returns {HakunekoClient} */
const clientOf = (view) => view.client;

/**
 * The bookmark an id names, by its decoded key; undefined when the id does not decode or the file has no such row.
 * @param {Map<string, Bookmark>} byId
 * @param {unknown} pluginEntryId
 */
function bookmarkFor(byId, pluginEntryId) {
  const decoded = map.decodeEntryId(pluginEntryId);
  return decoded ? byId.get(map.encodeEntryId(decoded.connector, decoded.mangaKey)) : undefined;
}

/**
 * A bookmark's download folder (`{downloadBaseDir}/{title}/`), the folder its chapters are read from; an id with no
 * bookmark is `not_found`.
 * @param {{ client: HakunekoClient }} view
 * @param {unknown} pluginEntryId
 * @returns {Promise<string | null>}
 */
async function seriesFolder(view, pluginEntryId) {
  const client = clientOf(view);
  const bookmark = bookmarkFor(map.bookmarksById(await client.bookmarks()), pluginEntryId);
  if (!bookmark) throw new PluginError('not_found', `No Hakuneko bookmark for '${String(pluginEntryId)}'`);
  return client.downloadBaseDir ? path.join(client.downloadBaseDir, bookmark.title.manga) : null;
}

/**
 * The series' cover: the `og:image` of its page, one request, a relative address made absolute, taken only when the
 * page names the series (Decision 7: a site's domain taken over by another site names something else). Null when the
 * page names no image or not the series; a refused or failed request throws (the caller keeps the lookup's answer
 * without a cover).
 * @param {{ get: (url: string, config?: Record<string, unknown>) => Promise<{ data?: unknown }> }} http
 * @param {string} pageUrl
 * @param {string[]} titles the series' titles
 * @returns {Promise<string | null>}
 */
async function pageCover(http, pageUrl, titles) {
  const response = await http.get(pageUrl, { headers: { 'User-Agent': 'manga-list-hakuneko' }, responseType: 'text' });
  const html = response && response.data;
  const image = map.ogImage(html);
  return image && map.pageNamesSeries(html, titles) ? new URL(image, pageUrl).href : null;
}

/**
 * The search options as given, narrowed: a field of the wrong type is ignored.
 * @param {unknown} options
 * @returns {HakunekoSearchOptions}
 */
function searchOptionsOf(options) {
  if (!options || typeof options !== 'object') return {};
  const o = /** @type {Record<string, unknown>} */ (options); // an object, checked on the line above
  /** @type {HakunekoSearchOptions} */
  const out = {};
  if (o.allHits === true) out.allHits = true;
  if (o.refresh === true) out.refresh = true;
  if (typeof o.limit === 'number' && Number.isInteger(o.limit) && o.limit > 0) out.limit = o.limit;
  if (typeof o.enableFuzzy === 'boolean') out.enableFuzzy = o.enableFuzzy;
  if (typeof o.maxEditDistance === 'number' && Number.isFinite(o.maxEditDistance)) out.maxEditDistance = o.maxEditDistance;
  if (typeof o.minSimilarity === 'number' && Number.isFinite(o.minSimilarity)) out.minSimilarity = o.minSimilarity;
  return out;
}

module.exports = definePlugin({
  manifest,
  settings,
  createClient,
  methods: {
    /**
     * `search.query`: candidates over the bookmarks, best first. Each term is matched on sanitized titles (exact,
     * containment, fuzzy); a bookmark matched by several terms keeps its best confidence. Without `allHits`, up to
     * `options.limit` (10); with it (A35), every matching bookmark up to the result cap (A36). Each candidate carries
     * its record (A32): the bookmark, its chaptermark and its folder.
     * @returns {Promise<PluginMatchCandidate[]>}
     */
    async search(view, query, options) {
      const opts = searchOptionsOf(options);
      const limit = opts.allHits ? clientOf(view).resultCap : (opts.limit || 10);
      const scoring = {
        enableFuzzy: opts.enableFuzzy !== false,
        maxEditDistance: opts.maxEditDistance ?? 12,
        minSimilarity: opts.minSimilarity ?? 0.85,
      };
      const client = clientOf(view);
      const terms = (Array.isArray(query) ? query : [query])
        .filter((value) => typeof value === 'string' && value.trim())
        .map((term) => client.sanitize(term));
      if (!terms.length) return [];
      const bookmarks = await client.bookmarks();
      /** @type {Array<{ pluginEntryId: string, bookmark: Bookmark, confidence: number }>} */
      const hits = [];
      for (const [pluginEntryId, bookmark] of map.bookmarksById(bookmarks)) {
        const sTitle = client.sanitize(bookmark.title.manga);
        const confidence = Math.max(0, ...terms.map((term) => map.matchScore(term, sTitle, scoring)));
        if (confidence > 0) hits.push({ pluginEntryId, bookmark, confidence });
      }
      const answered = hits.sort((a, b) => b.confidence - a.confidence).slice(0, limit);
      if (!answered.length) return [];
      const chapterByKey = map.indexChaptermarks(await client.chaptermarks());
      const sites = await client.sites();
      /** @type {PluginMatchCandidate[]} */
      const candidates = [];
      // One folder at a time (Decision 7): a share that does not answer costs one budget, the rest not checked at once.
      for (const { pluginEntryId, bookmark, confidence } of answered) {
        const folderPath = map.deriveFolder(client.downloadBaseDir, bookmark.title.manga);
        const folder = map.displayFolder(folderPath, await client.folderState(folderPath));
        candidates.push({
          pluginEntryId,
          title: bookmark.title.manga,
          confidence,
          canonicalUrl: map.seriesAddress(bookmark, sites.get(bookmark.key.connector)),
          detail: map.entryRecord(bookmark, { chapterByKey, folder, sites }),
        });
      }
      return candidates;
    },

    /**
     * `search.lookup` (A33): the bookmark opened, in full — its contribution, its series' address as `canonicalUrl`, its
     * record's display part, and its cover: the `og:image` of the series' page, read once, only here, never on search.
     * A bookmark whose site has no address is never read; a page that refuses, fails or names none leaves no cover, the
     * lookup still answering. An id with no bookmark is `not_found`.
     * @param {string} pluginEntryId
     */
    async lookup(view, pluginEntryId) {
      const client = clientOf(view);
      const bookmark = bookmarkFor(map.bookmarksById(await client.bookmarks()), pluginEntryId);
      if (!bookmark) throw new PluginError('not_found', `No Hakuneko bookmark for '${String(pluginEntryId)}'`);
      const chapterByKey = map.indexChaptermarks(await client.chaptermarks());
      const sites = await client.sites();
      const folderPath = map.deriveFolder(client.downloadBaseDir, bookmark.title.manga);
      const folder = map.displayFolder(folderPath, await client.folderState(folderPath));
      const record = map.entryRecord(bookmark, { chapterByKey, folder, sites });
      const address = map.seriesAddress(bookmark, sites.get(bookmark.key.connector));
      const cover = address ? await pageCover(view.http, address, [bookmark.title.manga]).catch(() => null) : null;
      return {
        ...map.contribution(String(pluginEntryId), bookmark, chapterByKey, client.downloadBaseDir),
        canonicalUrl: address,
        display: { ...record.display, ...(cover ? { cover: { sizes: [{ url: cover }] } } : {}) },
      };
    },

    /** `enrich`: per entry; an id with no bookmark is its entry's `not_found`. */
    async enrich(view, pluginEntryIds) {
      const client = clientOf(view);
      const byId = map.bookmarksById(await client.bookmarks());
      const chapterByKey = map.indexChaptermarks(await client.chaptermarks());
      return (Array.isArray(pluginEntryIds) ? pluginEntryIds : []).map((id) => {
        const bookmark = bookmarkFor(byId, id);
        return bookmark
          ? { pluginEntryId: id, success: true, contribution: map.contribution(id, bookmark, chapterByKey, client.downloadBaseDir) }
          : notFoundEntry(id, `No Hakuneko bookmark for '${id}'`);
      });
    },

    /**
     * `sync.pull` (A1): on the list, the list's token and the chaptermark's chapter; not on it, every field null.
     * Whether to apply it is the host's decision.
     */
    async pullProgress(view, pluginEntryId) {
      const empty = { pluginEntryId: String(pluginEntryId), status: null, chapter: null, rating: null, lastUpdated: null };
      const client = clientOf(view);
      const bookmark = bookmarkFor(map.bookmarksById(await client.bookmarks()), pluginEntryId);
      if (!bookmark) return empty;
      const chapterTitle = map.chapterTitleOf(bookmark, map.indexChaptermarks(await client.chaptermarks()));
      return { ...empty, status: 'bookmarks', chapter: map.parseChapterTitle(chapterTitle) };
    },

    /**
     * `sync.push` (§2.1, A26): one read and one atomic write of the chaptermarks for the batch, made once. The chapter is
     * the only axis. A push never creates a bookmark: membership is `subscribe`'s (no-append mode, V3).
     */
    async pushProgress(view, entries) {
      const list = Array.isArray(entries) ? entries : [];
      if (!list.length) return [];
      const client = clientOf(view);
      const chaptermarks = await client.chaptermarks();
      /** @type {Array<{ pluginEntryId: string, success: boolean, applied: { chapter: number } | null, error?: { code: string, message: string } }>} */
      const results = [];
      let dirty = false;
      for (const entry of list) {
        const pluginEntryId = String(entry && entry.pluginEntryId);
        const decoded = map.decodeEntryId(pluginEntryId);
        if (!decoded) {
          results.push({ pluginEntryId, success: false, applied: null, error: { code: 'not_found', message: `Invalid pluginEntryId: ${pluginEntryId}` } });
          continue;
        }
        const chapterTitle = map.formatChapterTitle(entry ? entry.chapter : null);
        if (chapterTitle === null) {
          results.push({ pluginEntryId, success: false, applied: null, error: { code: 'source_error', message: 'Hakuneko only supports chapter progress; no chapter value was provided.' } });
          continue;
        }
        const mangaPath = decoded.mangaKey.endsWith('/') ? decoded.mangaKey : `${decoded.mangaKey}/`;
        const chapterID = `${mangaPath}${chapterTitle}/`;
        const existing = chaptermarks.find((cm) => cm && cm.mangaID === decoded.mangaKey && cm.connectorID === decoded.connector);
        if (existing) {
          existing.chapterID = chapterID;
          existing.chapterTitle = chapterTitle;
        } else {
          chaptermarks.push({ mangaID: decoded.mangaKey, connectorID: decoded.connector, chapterID, chapterTitle });
        }
        dirty = true;
        const applied = map.parseChapterTitle(chapterTitle);
        results.push({ pluginEntryId, success: true, applied: applied === null ? null : { chapter: applied } });
      }
      if (dirty) {
        try {
          await client.writeChaptermarks(chaptermarks);
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          return results.map((r) => (r.success ? { pluginEntryId: r.pluginEntryId, success: false, applied: null, error: { code: 'source_error', message } } : r));
        }
      }
      return results;
    },

    /** `sync.list` and `watch.list`: every bookmark, one read of both files. */
    async getReadingList(view) {
      const client = clientOf(view);
      const bookmarks = await client.bookmarks();
      const chapterByKey = map.indexChaptermarks(await client.chaptermarks());
      return bookmarks.filter(map.isValidBookmark).map((bookmark) => map.readingListEntry(bookmark, chapterByKey));
    },

    /**
     * `subscribe.add` (§2.1): Join List for a file source — a bookmark row's presence is membership. Each row is
     * ensured once (one read, one atomic write); a row already there is confirmed. `status` is the one list's token.
     */
    async subscribe(view, entries) {
      const list = Array.isArray(entries) ? entries : [];
      if (!list.length) return [];
      const client = clientOf(view);
      const bookmarks = await client.bookmarks();
      /** @type {Array<{ pluginEntryId: string, success: boolean, listId: null, status: string | null, error?: { code: string, message: string }, created?: boolean }>} */
      const results = [];
      let dirty = false;
      for (const entry of list) {
        const pluginEntryId = String(entry && entry.pluginEntryId);
        const decoded = map.decodeEntryId(pluginEntryId);
        if (!decoded) {
          results.push({ pluginEntryId, success: false, listId: null, status: null, error: { code: 'not_found', message: `Invalid pluginEntryId: ${pluginEntryId}` } });
          continue;
        }
        const present = bookmarks.some((b) => map.isValidBookmark(b) && b.key.connector === decoded.connector && b.key.manga === decoded.mangaKey);
        if (!present) {
          bookmarks.push({
            title: { connector: map.connectorLabel(decoded.connector), manga: decoded.mangaKey },
            key: { connector: decoded.connector, manga: decoded.mangaKey },
          });
          dirty = true;
        }
        results.push({ pluginEntryId, success: true, listId: null, status: 'bookmarks', created: !present });
      }
      if (dirty) {
        try {
          await client.writeBookmarks(bookmarks);
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          return results.map(({ created, ...r }) => (created ? { ...r, success: false, status: null, error: { code: 'source_error', message } } : r));
        }
      }
      return results.map(({ created, ...r }) => r);
    },

    /**
     * `subscribe.remove` (§2.1, A29): Leave List, `subscribe`'s inverse — every bookmark row with the entry's key is
     * dropped (one read, one atomic write, made once), so the list read no longer returns it. Idempotent: an entry the
     * file does not have, or an id naming no bookmark, is already removed. A failed write fails the entries it removed.
     */
    async unsubscribe(view, pluginEntryIds) {
      const ids = Array.isArray(pluginEntryIds) ? pluginEntryIds.map(String) : [];
      if (!ids.length) return [];
      const client = clientOf(view);
      const bookmarks = await client.bookmarks();
      /** @type {Set<string>} */
      const removing = new Set();
      for (const id of ids) {
        const decoded = map.decodeEntryId(id);
        if (decoded) removing.add(map.encodeEntryId(decoded.connector, decoded.mangaKey));
      }
      /** @type {Set<string>} */
      const removed = new Set();
      const kept = bookmarks.filter((b) => {
        if (!map.isValidBookmark(b)) return true;
        const id = map.encodeEntryId(b.key.connector, b.key.manga);
        if (!removing.has(id)) return true;
        removed.add(id);
        return false;
      });
      if (removed.size) {
        try {
          await client.writeBookmarks(kept);
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          return ids.map((pluginEntryId) => {
            const decoded = map.decodeEntryId(pluginEntryId);
            return decoded && removed.has(map.encodeEntryId(decoded.connector, decoded.mangaKey))
              ? { pluginEntryId, success: false, error: { code: 'source_error', message } }
              : { pluginEntryId, success: true };
          });
        }
      }
      return ids.map((pluginEntryId) => ({ pluginEntryId, success: true }));
    },

    /** `watch.summary`: one read; a bookmark's label, or `not_found` for an entry missing from the file. */
    async summarizeEntries(view, pluginEntryIds) {
      const byId = map.bookmarksById(await clientOf(view).bookmarks());
      return (Array.isArray(pluginEntryIds) ? pluginEntryIds : []).map((id) => {
        const bookmark = bookmarkFor(byId, id);
        return bookmark ? { pluginEntryId: id, success: true, summary: map.cardSummary(bookmark) } : notFoundEntry(id, 'Missing from Hakuneko bookmarks');
      });
    },

    /**
     * §5.4 `own-list`: every bookmark, `search` on the title and `includeIds`/`excludeIds` before pagination, sorted by
     * title or connector. List rows carry no folder stat (kept cheap for the whole list).
     */
    async listEntries(view, filters, pagination) {
      const f = filters && typeof filters === 'object' ? filters : {};
      const p = pagination && typeof pagination === 'object' ? pagination : {};
      const page = Number.isInteger(p.page) && p.page > 0 ? p.page : 1;
      const pageSize = Number.isInteger(p.pageSize) && p.pageSize > 0 ? p.pageSize : 50;
      const { sortBy, sortDesc } = map.resolveSort(p.sort);
      const client = clientOf(view);
      const bookmarks = await client.bookmarks();
      const chapterByKey = map.indexChaptermarks(await client.chaptermarks());

      let entries = bookmarks.filter(map.isValidBookmark).map((bookmark) => map.workspaceEntry(bookmark, chapterByKey));
      if (typeof f.search === 'string' && f.search.trim()) {
        const needle = client.sanitize(f.search);
        if (needle) entries = entries.filter((e) => client.sanitize(String(e.fields.mangaTitle.value || '')).includes(needle));
      }
      if (Array.isArray(f.includeIds)) {
        const allow = new Set(f.includeIds);
        entries = entries.filter((e) => allow.has(e.pluginEntryId));
      }
      if (Array.isArray(f.excludeIds)) {
        const deny = new Set(f.excludeIds);
        entries = entries.filter((e) => !deny.has(e.pluginEntryId));
      }
      entries.sort((a, b) => {
        const av = String(a.fields[sortBy].value ?? '');
        const bv = String(b.fields[sortBy].value ?? '');
        return sortDesc ? bv.localeCompare(av) : av.localeCompare(bv);
      });
      const start = (page - 1) * pageSize;
      return { entries: entries.slice(start, start + pageSize), totalCount: entries.length, page, pageSize };
    },

    /**
     * `retrieve.chapterList` (A43): the bookmark's downloaded chapters, each `.cbz` or image folder in its download folder,
     * numbered where the name gives one (A39); none when the folder is not there. No language concept.
     * @param {string} pluginEntryId
     */
    async listChapters(view, pluginEntryId) {
      return { chapters: await downloads.chapters(await seriesFolder(view, pluginEntryId)), availableLanguages: [] };
    },

    /** `retrieve.chapterPages`: a downloaded chapter's pages, in natural order. */
    async listPages(view, pluginEntryId, chapterId) {
      return downloads.pages(await seriesFolder(view, pluginEntryId), chapterId);
    },

    /** `retrieve.chapterPages`: one page's bytes, read from the chapter's archive or folder. */
    async downloadPage(view, pluginEntryId, chapterId, pageKey) {
      return downloads.page(await seriesFolder(view, pluginEntryId), chapterId, pageKey);
    },

    /**
     * §5.4 `own-entry`: one bookmark with its derived folder and whether it exists (present, missing, or not checked:
     * the share did not answer in time; Decision 6); an unknown id is `null`.
     */
    async getEntry(view, pluginEntryId) {
      const client = clientOf(view);
      const bookmark = bookmarkFor(map.bookmarksById(await client.bookmarks()), pluginEntryId);
      if (!bookmark) throw new PluginError('not_found', `No Hakuneko bookmark for '${pluginEntryId}'`);
      const chapterByKey = map.indexChaptermarks(await client.chaptermarks());
      const folderPath = map.deriveFolder(client.downloadBaseDir, bookmark.title.manga);
      const sites = await client.sites();
      const seriesUrl = map.seriesAddress(bookmark, sites.get(bookmark.key.connector));
      return map.workspaceEntry(bookmark, chapterByKey, { folderPath, folder: await client.folderState(folderPath), seriesUrl });
    },
  },
});

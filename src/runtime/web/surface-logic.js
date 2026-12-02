/*
 * HakuNeko workspace surface — pure logic, no DOM.
 *
 * UMD so the same file loads as a classic <script> in the plugin iframe (attaching
 * window.HakunekoSurfaceLogic) AND as a CommonJS module in node --test.
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory();
  } else {
    root.HakunekoSurfaceLogic = factory();
  }
}(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  var SORT_FIELDS = ['mangaTitle', 'connectorLabel'];
  var PAGE_SIZE = 50;
  var FOLDER_STATES = ['present', 'missing', 'unchecked'];
  var FOLDER_WORDS = { present: 'Present', missing: 'Not found on disk', unchecked: 'Not checked: the share did not answer' };

  /** Flatten a PluginWorkspaceEntry ({ pluginEntryId, fields: { name: { value } } }). */
  function flattenEntry(entry) {
    var fields = (entry && entry.fields) || {};
    function v(name) {
      return fields[name] && Object.prototype.hasOwnProperty.call(fields[name], 'value')
        ? fields[name].value
        : null;
    }
    return {
      pluginEntryId: entry && entry.pluginEntryId ? String(entry.pluginEntryId) : '',
      mangaTitle: v('mangaTitle') || '(untitled)',
      connectorLabel: v('connectorLabel') || '',
      chapterTitle: v('chapterTitle') || null,
      // detail-only (getEntry) — absent on list rows
      folderPath: typeof v('folderPath') === 'string' ? v('folderPath') : null,
      // 'present', 'missing', or 'unchecked' when the share did not answer in time (contract 4.10.0); null when absent
      folderMatch: FOLDER_STATES.indexOf(v('folderMatch')) !== -1 ? v('folderMatch') : null,
      // the series' page on its site (detail-only): a web address, or null
      seriesUrl: typeof v('seriesUrl') === 'string' && /^https?:\/\//i.test(v('seriesUrl')) ? v('seriesUrl') : null
    };
  }

  /**
   * Build the { filters, pagination } payload for mangalist.getOwnEntries(). HakuNeko's
   * listEntries understands a `search` filter and sorts by mangaTitle / connectorLabel (a
   * leading '-' means descending).
   *
   * @param {{ search?: string, sort?: string, sortDesc?: boolean, page?: number }} ui
   */
  function buildListRequest(ui) {
    ui = ui || {};
    var filters = {};
    if (typeof ui.search === 'string' && ui.search.trim()) filters.search = ui.search.trim();

    var sort = SORT_FIELDS.indexOf(ui.sort) !== -1 ? ui.sort : 'mangaTitle';
    var page = Number.isInteger(ui.page) && ui.page > 0 ? ui.page : 1;

    return {
      filters: filters,
      pagination: {
        page: page,
        pageSize: PAGE_SIZE,
        sort: ui.sortDesc ? '-' + sort : sort
      }
    };
  }

  /**
   * Given a get-info result row, decide what the surface may offer. `success: true` = linked.
   * @param {{ success?: boolean } | null | undefined} infoRow
   */
  function linkActionsFor(infoRow) {
    var linked = !!(infoRow && infoRow.success === true);
    return { linked: linked, canBookmark: !linked, canFind: linked };
  }

  /**
   * Whether the signed-in user may use an act (contract §4.4, A45): the acts the host says, every act while it has said
   * none (a host before 4.9.0).
   * @param {string[] | null} acts
   * @param {string} act
   */
  function canUse(acts, act) {
    return !Array.isArray(acts) || acts.indexOf(act) !== -1;
  }

  /**
   * The detail panel's actions, in order, each only when the user may use the act it asks for (contract §4.4): Read
   * first (Manga List Plan-2026Q4-plugin-workspace-read-now, Question 3), Add to mangalist while not known to be linked,
   * Find in mangalist on every row (it searches by title, linked or not; Decision 7), then the site and the folder: the
   * folder while it is present, and while it is not checked (the share did not answer; Manga List
   * Plan-2026Q4-read-now-follow-ups, Decision 6).
   * @param {{ seriesUrl?: string | null, connectorLabel?: string, folderMatch?: string | null, folderPath?: string | null } | null} d
   * @param {boolean | undefined} linked undefined while not known
   * @param {string[] | null} acts
   * @returns {Array<{ act: string, label: string, primary?: boolean, title?: string }>}
   */
  function detailActions(d, linked, acts) {
    var out = [];
    if (canUse(acts, 'read-now')) out.push({ act: 'read', label: 'Read', primary: true });
    if (linked !== true && canUse(acts, 'bookmark')) out.push({ act: 'bookmark', label: 'Add to mangalist' });
    if (canUse(acts, 'find-in-mangalist')) out.push({ act: 'find', label: 'Find in mangalist' });
    if (d && d.seriesUrl && canUse(acts, 'open-url')) {
      out.push({ act: 'site', label: 'Open on ' + (d.connectorLabel || 'its site') + ' \u2197', title: d.seriesUrl });
    }
    var folderOpen = d && (d.folderMatch === 'present' || d.folderMatch === 'unchecked');
    if (folderOpen && folderUrl(d.folderPath) && canUse(acts, 'open-url')) out.push({ act: 'folder', label: 'Open folder \u2197' });
    return out;
  }

  /** The panel's words for the folder check, or null when the entry carries none. @param {string | null | undefined} state */
  function folderWords(state) {
    return Object.prototype.hasOwnProperty.call(FOLDER_WORDS, String(state)) ? FOLDER_WORDS[/** @type {string} */ (state)] : null;
  }

  /**
   * `bookmark`'s answer for one entry (contract \u00a75.1, A46): added; a question first, when the title's match in mangalist
   * is already linked to another of this plugin's entries; or failed, with the words to show.
   * @param {unknown} results
   * @returns {{ kind: 'added' } | { kind: 'ask', uuid: string, title: string, message: string } | { kind: 'failed', error: string }}
   */
  function bookmarkOutcome(results) {
    var row = Array.isArray(results) ? /** @type {any} */ (results[0]) : null;
    if (row && row.success === true) return { kind: 'added' };
    var ask = row && row.ask;
    if (ask && ask.reason === 'linked_elsewhere' && ask.entry && typeof ask.entry.uuid === 'string' && ask.entry.uuid) {
      return { kind: 'ask', uuid: ask.entry.uuid, title: String(ask.entry.title || ''), message: String(ask.message || row.error || '') };
    }
    return { kind: 'failed', error: String((row && row.error) || 'unknown') };
  }

  /**
   * `read-now`'s answer (contract §5.3, A43): the reader opened, or a question first, when the title matches a mangalist
   * title already linked to another of this plugin's entries.
   * @param {unknown} data
   * @returns {{ kind: 'opened' } | { kind: 'ask', uuid: string, title: string, message: string } | { kind: 'unknown' }}
   */
  function readOutcome(data) {
    var d = /** @type {any} */ (data);
    if (d && d.opened === false && d.ask && d.ask.entry && typeof d.ask.entry.uuid === 'string' && d.ask.entry.uuid) {
      return { kind: 'ask', uuid: d.ask.entry.uuid, title: String(d.ask.entry.title || ''), message: String(d.ask.message || '') };
    }
    return d && d.opened === true ? { kind: 'opened' } : { kind: 'unknown' };
  }

  /** Build a file:// URL for the local series folder, or null. */
  function folderUrl(folderPath) {
    if (typeof folderPath !== 'string' || !folderPath) return null;
    var p = folderPath.replace(/\\/g, '/');
    if (!/\/$/.test(p)) p += '/';
    return 'file:///' + p.replace(/^\/+/, '');
  }

  /** Total page count from a PluginEntryPage-shaped result. */
  function pageCount(page) {
    var total = page && Number.isFinite(page.totalCount) ? page.totalCount : 0;
    var size = page && Number.isFinite(page.pageSize) && page.pageSize > 0 ? page.pageSize : PAGE_SIZE;
    return Math.max(1, Math.ceil(total / size));
  }

  return {
    PAGE_SIZE: PAGE_SIZE,
    SORT_FIELDS: SORT_FIELDS.slice(),
    flattenEntry: flattenEntry,
    buildListRequest: buildListRequest,
    linkActionsFor: linkActionsFor,
    folderUrl: folderUrl,
    canUse: canUse,
    detailActions: detailActions,
    readOutcome: readOutcome,
    bookmarkOutcome: bookmarkOutcome,
    folderWords: folderWords,
    pageCount: pageCount
  };
}));

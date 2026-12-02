/* HakuNeko workspace surface — DOM app. Runs in the isolated plugin iframe. */
(function () {
  'use strict';

  var L = window.HakunekoSurfaceLogic;
  var bridge = window.mangalist;

  var el = {
    q: document.getElementById('q'),
    sort: document.getElementById('sort'),
    count: document.getElementById('count'),
    list: document.getElementById('list'),
    listState: document.getElementById('listState'),
    detail: document.getElementById('detail'),
    toast: document.getElementById('toast')
  };

  var state = {
    ui: { search: '', sort: 'mangaTitle', sortDesc: false, page: 1 },
    rows: [],
    linkByEntryId: {},
    selectedId: null,
    detailEntry: null,
    totalPages: 1,
    loading: false,
    // The acts the signed-in user may use (contract §4.4); null until the host says, every act then shown.
    acts: null,
    // The question for the selected entry, read-now's or Add to mangalist's: { kind: 'read' | 'bookmark', id, uuid,
    // message }, or null.
    ask: null
  };

  function toast(msg) {
    el.toast.textContent = msg;
    el.toast.classList.add('show');
    clearTimeout(toast._t);
    toast._t = setTimeout(function () { el.toast.classList.remove('show'); }, 2600);
  }

  function req(action, payload) {
    return bridge.request(action, payload).catch(function (err) {
      toast((err && err.message) || ('bridge request "' + action + '" failed'));
      throw err;
    });
  }

  // ── list ────────────────────────────────────────────────
  function loadList() {
    if (state.loading) return;
    state.loading = true;
    el.listState.className = 'state';
    el.listState.textContent = 'Loading…';
    el.list.innerHTML = '';
    el.list.appendChild(el.listState);

    var params = L.buildListRequest(state.ui);
    bridge.getOwnEntries(params.filters, params.pagination).then(function (page) {
      state.loading = false;
      var entries = (page && Array.isArray(page.entries)) ? page.entries : [];
      state.rows = entries.map(L.flattenEntry);
      state.totalPages = L.pageCount(page);
      el.count.textContent = (page && Number.isFinite(page.totalCount))
        ? page.totalCount + (page.totalCount === 1 ? ' bookmark' : ' bookmarks')
        : '';
      renderList();
      refreshLinkStates(state.rows.map(function (r) { return r.pluginEntryId; }));
    }).catch(function (err) {
      state.loading = false;
      el.listState.className = 'state error';
      el.listState.textContent = 'Could not load HakuNeko bookmarks: ' + ((err && err.message) || 'unknown error');
      el.list.innerHTML = '';
      el.list.appendChild(el.listState);
    });
  }

  function renderList() {
    el.list.innerHTML = '';
    if (state.rows.length === 0) {
      el.listState.className = 'state';
      el.listState.textContent = 'No HakuNeko bookmarks match the current filter.';
      el.list.appendChild(el.listState);
      return;
    }

    state.rows.forEach(function (r) {
      var row = document.createElement('div');
      row.className = 'row' + (r.pluginEntryId === state.selectedId ? ' selected' : '');

      var title = document.createElement('span');
      title.className = 'title';
      title.textContent = r.mangaTitle;

      var badge = document.createElement('span');
      var linked = state.linkByEntryId[r.pluginEntryId];
      badge.className = 'badge ' + (linked ? 'linked' : 'unlinked');
      badge.textContent = linked === undefined ? '…' : (linked ? 'In mangalist' : 'Not linked');

      var meta = document.createElement('span');
      meta.className = 'meta';
      meta.appendChild(chip(r.connectorLabel || 'unknown connector'));
      if (r.chapterTitle) meta.appendChild(chip('last read: ' + r.chapterTitle));

      row.appendChild(title);
      row.appendChild(badge);
      row.appendChild(meta);
      row.addEventListener('click', function () { select(r.pluginEntryId); });
      el.list.appendChild(row);
    });

    if (state.totalPages > 1) {
      var pager = document.createElement('div');
      pager.className = 'pager';
      pager.appendChild(pagerBtn('‹ Prev', state.ui.page > 1, function () { state.ui.page--; loadList(); }));
      var label = document.createElement('span');
      label.textContent = 'Page ' + state.ui.page + ' / ' + state.totalPages;
      pager.appendChild(label);
      pager.appendChild(pagerBtn('Next ›', state.ui.page < state.totalPages, function () { state.ui.page++; loadList(); }));
      el.list.appendChild(pager);
    }
  }

  function chip(text) {
    var s = document.createElement('span');
    s.textContent = text;
    return s;
  }
  function pagerBtn(text, enabled, onClick) {
    var b = document.createElement('button');
    b.textContent = text;
    b.disabled = !enabled;
    if (enabled) b.addEventListener('click', onClick);
    return b;
  }

  // ── link-state badges (get-info, array) ─────────────────
  function refreshLinkStates(ids) {
    if (!ids || ids.length === 0) return;
    req('get-info', { entries: ids.map(function (id) { return { pluginEntryId: id }; }) })
      .then(function (results) {
        (results || []).forEach(function (row) {
          state.linkByEntryId[row.pluginEntryId] = L.linkActionsFor(row).linked;
        });
        renderList();
        if (state.selectedId) renderDetail();
      })
      .catch(function () { /* toast already fired */ });
  }

  // ── detail panel ────────────────────────────────────────
  function select(id) {
    if (state.selectedId !== id) state.ask = null;
    state.selectedId = id;
    renderList();
    el.detail.hidden = false;
    el.detail.innerHTML = '<div class="state">Loading…</div>';
    bridge.getOwnEntry(id).then(function (entry) {
      if (state.selectedId !== id) return;
      state.detailEntry = entry ? L.flattenEntry(entry) : null;
      renderDetail();
    }).catch(function (err) {
      if (state.selectedId !== id) return;
      el.detail.innerHTML = '<div class="state error">' + esc((err && err.message) || 'Could not load entry') + '</div>';
    });
  }

  function renderDetail() {
    var d = state.detailEntry;
    if (!d || d.pluginEntryId !== state.selectedId) return;
    var linked = state.linkByEntryId[d.pluginEntryId];

    var html = '';
    html += '<h2>' + esc(d.mangaTitle) + '</h2>';
    html += '<div class="sub">' + esc(d.connectorLabel || 'unknown connector') + '</div>';
    html += '<dl>';
    html += '<dt>Last read</dt><dd>' + esc(d.chapterTitle || '—') + '</dd>';
    html += '<dt>In mangalist</dt><dd>' + (linked === undefined ? '…' : (linked ? 'Yes' : 'No')) + '</dd>';
    var folder = L.folderWords(d.folderMatch);
    if (folder) html += '<dt>Local folder</dt><dd>' + esc(folder) + '</dd>';
    html += '</dl>';

    html += '<div class="actions">';
    L.detailActions(d, linked, state.acts).forEach(function (a) {
      html += '<button' + (a.primary ? ' class="primary"' : '') + ' data-act="' + a.act + '"' +
        (a.title ? ' title="' + esc(a.title) + '"' : '') + '>' + esc(a.label) + '</button>';
    });
    html += '</div>';

    // The question, in one box: read-now's (Manga List Plan-2026Q4-plugin-workspace-read-now, Decision 10), open it or
    // not; Add to mangalist's (Plan-2026Q4-read-now-follow-ups, Decision 1), bookmark it or not.
    if (state.ask && state.ask.id === d.pluginEntryId) {
      var reading = state.ask.kind === 'read';
      html += '<div class="ask" role="alertdialog" aria-label="' + (reading ? 'Open this title?' : 'Bookmark this title?') + '">';
      html += '<p>' + esc(state.ask.message) + '</p>';
      html += '<div class="actions"><button class="primary" data-act="' + (reading ? 'read-confirm">Open it' : 'bookmark-confirm">Bookmark it') +
        '</button><button data-act="ask-cancel">Cancel</button></div></div>';
    }

    el.detail.innerHTML = html;
    el.detail.querySelectorAll('button[data-act]').forEach(function (b) {
      b.addEventListener('click', function () { runAction(b.dataset.act, d); });
    });
  }

  /** A read-now answer: the reader opened, or the question asked (contract §5.3, A43). */
  function onReadAnswer(id, data) {
    var outcome = L.readOutcome(data);
    state.ask = outcome.kind === 'ask' ? { kind: 'read', id: id, uuid: outcome.uuid, message: outcome.message } : null;
    renderDetail();
  }

  /**
   * A bookmark answer (contract §5.1, A46): added, the question asked, or failed. `confirmed` is the answer to Bookmark
   * it, which bookmarks the mangalist title without linking this entry, so the entry's link state is read again.
   */
  function onBookmarkAnswer(id, results, confirmed) {
    var outcome = L.bookmarkOutcome(results);
    state.ask = outcome.kind === 'ask' ? { kind: 'bookmark', id: id, uuid: outcome.uuid, message: outcome.message } : null;
    if (outcome.kind === 'added') {
      toast(confirmed ? 'Bookmarked in mangalist' : 'Added to mangalist');
      if (confirmed) refreshLinkStates([id]);
      else { state.linkByEntryId[id] = true; renderList(); }
    } else if (outcome.kind === 'failed') {
      toast('Add failed: ' + outcome.error);
    }
    renderDetail();
  }

  function runAction(act, d) {
    var id = d.pluginEntryId;
    var uuid;
    if (act === 'read') {
      req('read-now', { pluginEntryId: id }).then(function (data) { onReadAnswer(id, data); }).catch(function () {});
    } else if (act === 'read-confirm' && state.ask && state.ask.kind === 'read' && state.ask.id === id) {
      uuid = state.ask.uuid;
      state.ask = null;
      renderDetail();
      req('read-now', { pluginEntryId: id, openEntry: uuid }).then(function (data) { onReadAnswer(id, data); }).catch(function () {});
    } else if (act === 'ask-cancel') {
      state.ask = null;
      renderDetail();
    } else if (act === 'bookmark') {
      state.ask = null;
      req('bookmark', { entries: [{ pluginEntryId: id, pluginType: 'adapter' }] })
        .then(function (results) { onBookmarkAnswer(id, results, false); }).catch(function () {});
    } else if (act === 'bookmark-confirm' && state.ask && state.ask.kind === 'bookmark' && state.ask.id === id) {
      uuid = state.ask.uuid;
      state.ask = null;
      renderDetail();
      req('bookmark', { entries: [{ pluginEntryId: id, pluginType: 'adapter', bookmarkEntry: uuid }] })
        .then(function (results) { onBookmarkAnswer(id, results, true); }).catch(function () {});
    } else if (act === 'find') {
      req('find-in-mangalist', { pluginEntryId: id }).catch(function () {});
    } else if (act === 'folder') {
      req('open-url', { url: L.folderUrl(d.folderPath) }).catch(function () {});
    } else if (act === 'site') {
      req('open-url', { url: d.seriesUrl }).catch(function () {});
    }
  }

  function esc(s) {
    return String(s == null ? '' : s).replace(/[&<>"']/g, function (c) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
    });
  }

  // ── events ──────────────────────────────────────────────
  var searchTimer = null;
  el.q.addEventListener('input', function () {
    clearTimeout(searchTimer);
    searchTimer = setTimeout(function () {
      state.ui.search = el.q.value;
      state.ui.page = 1;
      loadList();
    }, 250);
  });
  el.sort.addEventListener('change', function () {
    state.ui.sort = el.sort.value;
    state.ui.page = 1;
    loadList();
  });

  if (bridge && typeof bridge.onDataChanged === 'function') {
    bridge.onDataChanged(function (ev) {
      if (!ev || !ev.pluginEntryId) return;
      refreshLinkStates([ev.pluginEntryId]);
      if (ev.pluginEntryId === state.selectedId) select(state.selectedId);
    });
  }

  // The acts the signed-in user may use (contract §4.4): read once, and again whenever the host says they changed.
  function setActs(acts) {
    state.acts = Array.isArray(acts) ? acts : null;
    if (state.selectedId) renderDetail();
  }
  if (bridge && typeof bridge.getUserActs === 'function') {
    bridge.getUserActs().then(setActs).catch(function () { setActs(null); });
  }
  if (bridge && typeof bridge.onUserActsChanged === 'function') {
    bridge.onUserActsChanged(function (ev) { setActs(ev && ev.acts); });
  }

  // ── boot ────────────────────────────────────────────────
  if (!bridge) {
    el.listState.className = 'state error';
    el.listState.textContent = 'Workspace bridge unavailable — reload the plugin workspace.';
  } else {
    loadList();
  }
})();

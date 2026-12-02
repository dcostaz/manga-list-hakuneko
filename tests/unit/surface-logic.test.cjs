'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const path = require('path');

const L = require(path.join(
  __dirname, '..', '..', 'src', 'runtime', 'web', 'surface-logic.js',
));

test('flattenEntry - unwraps list-row fields', () => {
  const flat = L.flattenEntry({
    pluginEntryId: 'manhuaus::%2Fmanga%2Fx%2F',
    fields: {
      mangaTitle: { type: 'text', value: 'Legend of Star General' },
      connectorLabel: { type: 'text', value: 'ManhuaUS' },
      chapterTitle: { type: 'text', value: 'Chapter 400' },
    },
  });
  assert.equal(flat.mangaTitle, 'Legend of Star General');
  assert.equal(flat.connectorLabel, 'ManhuaUS');
  assert.equal(flat.chapterTitle, 'Chapter 400');
  assert.equal(flat.folderPath, null, 'detail-only fields are absent on list rows');
  assert.equal(flat.folderMatch, null);
});

test('flattenEntry - detail row exposes folderPath + folderMatch: present, missing or unchecked', () => {
  const present = L.flattenEntry({
    pluginEntryId: 'a', fields: {
      mangaTitle: { value: 'X' },
      folderPath: { type: 'text', value: '/manga/X/' },
      folderMatch: { type: 'status', value: 'present' },
    },
  });
  assert.equal(present.folderPath, '/manga/X/');
  assert.equal(present.folderMatch, 'present');

  const missing = L.flattenEntry({ pluginEntryId: 'a', fields: { folderMatch: { value: 'missing' } } });
  assert.equal(missing.folderMatch, 'missing');
  assert.equal(L.flattenEntry({ pluginEntryId: 'a', fields: { folderMatch: { value: 'unchecked' } } }).folderMatch, 'unchecked');
  assert.equal(L.flattenEntry({ pluginEntryId: 'a', fields: { folderMatch: { value: 'odd' } } }).folderMatch, null);
});

test('flattenEntry - safe defaults for a bare entry', () => {
  const flat = L.flattenEntry({ pluginEntryId: 'a', fields: {} });
  assert.equal(flat.mangaTitle, '(untitled)');
  assert.equal(flat.connectorLabel, '');
  assert.equal(flat.chapterTitle, null);
});

test('buildListRequest - search + sort (leading - for descending), default page 1', () => {
  const req = L.buildListRequest({ search: '  luffy ', sort: 'connectorLabel', sortDesc: true });
  assert.deepEqual(req.filters, { search: 'luffy' });
  assert.equal(req.pagination.page, 1);
  assert.equal(req.pagination.pageSize, L.PAGE_SIZE);
  assert.equal(req.pagination.sort, '-connectorLabel');
});

test('buildListRequest - drops empty search / unknown sort', () => {
  const req = L.buildListRequest({ search: '   ', sort: 'nope', page: 4 });
  assert.deepEqual(req.filters, {});
  assert.equal(req.pagination.page, 4);
  assert.equal(req.pagination.sort, 'mangaTitle');
});

test('linkActionsFor - success:true = linked (find, no bookmark); else not linked (bookmark)', () => {
  assert.deepEqual(L.linkActionsFor({ success: true }), { linked: true, canBookmark: false, canFind: true });
  assert.deepEqual(L.linkActionsFor({ success: false }), { linked: false, canBookmark: true, canFind: false });
  assert.deepEqual(L.linkActionsFor(null), { linked: false, canBookmark: true, canFind: false });
});

test('folderUrl - builds a file:/// URL, normalises separators + trailing slash', () => {
  assert.equal(L.folderUrl('C:\\manga\\One Piece'), 'file:///C:/manga/One Piece/');
  assert.equal(L.folderUrl('/mnt/manga/One Piece/'), 'file:///mnt/manga/One Piece/');
  assert.equal(L.folderUrl(''), null);
  assert.equal(L.folderUrl(null), null);
});

test('pageCount - ceil(total / pageSize), never below 1', () => {
  assert.equal(L.pageCount({ totalCount: 0 }), 1);
  assert.equal(L.pageCount({ totalCount: 50, pageSize: 50 }), 1);
  assert.equal(L.pageCount({ totalCount: 51, pageSize: 50 }), 2);
});

test('flattenEntry - the series\' page for Open on {site}: a web address only, else null', () => {
  assert.equal(L.flattenEntry({ pluginEntryId: 'a', fields: { seriesUrl: { value: 'https://manhuaus.com/manga/x/' } } }).seriesUrl, 'https://manhuaus.com/manga/x/');
  assert.equal(L.flattenEntry({ pluginEntryId: 'a', fields: { seriesUrl: { value: 'javascript:alert(1)' } } }).seriesUrl, null);
  assert.equal(L.flattenEntry({ pluginEntryId: 'a', fields: {} }).seriesUrl, null);
});


// ── contract 4.9.0 (Manga List Plan-2026Q4-plugin-workspace-read-now) ──

test('canUse - the acts the host says; every act while it says none (a host before 4.9.0)', () => {
  assert.equal(L.canUse(['read-now'], 'read-now'), true);
  assert.equal(L.canUse(['get-info'], 'read-now'), false);
  assert.equal(L.canUse(null, 'read-now'), true);
});

test('detailActions - Read first, Add while not linked, Find on every row, the site and folder by open-url', () => {
  const d = { seriesUrl: 'https://site.example/x', connectorLabel: 'Site', folderMatch: 'present', folderPath: '/m/X' };
  const labels = (/** @type {any[]} */ acts) => acts.map((a) => a.act);
  assert.deepEqual(labels(L.detailActions(d, false, null)), ['read', 'bookmark', 'find', 'site', 'folder']);
  assert.deepEqual(labels(L.detailActions(d, true, null)), ['read', 'find', 'site', 'folder'], 'no Add once linked');
  assert.deepEqual(labels(L.detailActions(d, undefined, null)), ['read', 'bookmark', 'find', 'site', 'folder'], 'Add while not known');
  assert.equal(L.detailActions(d, false, null)[0].primary, true, 'Read the primary action');
  assert.equal(L.detailActions(d, false, null)[3].title, 'https://site.example/x');
});

test('detailActions - only the acts the user may use', () => {
  const d = { seriesUrl: 'https://site.example/x', connectorLabel: 'Site', folderMatch: 'present', folderPath: '/m/X' };
  assert.deepEqual(L.detailActions(d, false, ['get-info', 'find-in-mangalist']).map((/** @type {any} */ a) => a.act), ['find']);
  assert.deepEqual(L.detailActions(d, false, []), []);
  assert.deepEqual(L.detailActions(d, false, ['read-now', 'open-url']).map((/** @type {any} */ a) => a.act), ['read', 'site', 'folder']);
});

test("readOutcome - opened, the question with its entry, or neither", () => {
  assert.deepEqual(L.readOutcome({ opened: true, content: 'plugin', keepsPlace: false }), { kind: 'opened' });
  assert.deepEqual(L.readOutcome({ opened: false, ask: { reason: 'linked_elsewhere', entry: { uuid: 'lt-7', title: 'Soul Land' }, message: 'Open it anyway?' } }),
    { kind: 'ask', uuid: 'lt-7', title: 'Soul Land', message: 'Open it anyway?' });
  assert.deepEqual(L.readOutcome({ opened: false }), { kind: 'unknown' });
  assert.deepEqual(L.readOutcome(null), { kind: 'unknown' });
});

// ── contract 4.10.0 (Manga List Plan-2026Q4-read-now-follow-ups) ──

test('bookmarkOutcome - added, the question with its entry, or failed with the words to show', () => {
  assert.deepEqual(L.bookmarkOutcome([{ pluginEntryId: 'a', success: true }]), { kind: 'added' });
  const message = '"Soul Land" in your Library is linked to another title here. This title stays unlinked. Bookmark it anyway?';
  assert.deepEqual(
    L.bookmarkOutcome([{ pluginEntryId: 'a', success: false, error: message, ask: { reason: 'linked_elsewhere', entry: { uuid: 'lt-7', title: 'Soul Land' }, message } }]),
    { kind: 'ask', uuid: 'lt-7', title: 'Soul Land', message });
  assert.deepEqual(L.bookmarkOutcome([{ pluginEntryId: 'a', success: false, error: 'No access' }]), { kind: 'failed', error: 'No access' });
  assert.deepEqual(L.bookmarkOutcome([{ pluginEntryId: 'a', success: false, ask: { reason: 'other', entry: { uuid: 'x' } }, error: 'e' }]),
    { kind: 'failed', error: 'e' }, 'only the question it knows');
  assert.deepEqual(L.bookmarkOutcome([]), { kind: 'failed', error: 'unknown' });
  assert.deepEqual(L.bookmarkOutcome(null), { kind: 'failed', error: 'unknown' });
});

test('folderWords - present, missing, not checked; none for an entry without the check', () => {
  assert.equal(L.folderWords('present'), 'Present');
  assert.equal(L.folderWords('missing'), 'Not found on disk');
  assert.equal(L.folderWords('unchecked'), 'Not checked: the share did not answer');
  assert.equal(L.folderWords(null), null);
  assert.equal(L.folderWords('toString'), null);
});

test('detailActions - Open folder while present or not checked, never while missing', () => {
  const d = (/** @type {string} */ folderMatch) => ({ seriesUrl: null, folderMatch, folderPath: '/m/X' });
  const acts = (/** @type {any} */ e) => L.detailActions(e, true, ['open-url']).map((/** @type {any} */ a) => a.act);
  assert.deepEqual(acts(d('present')), ['folder']);
  assert.deepEqual(acts(d('unchecked')), ['folder']);
  assert.deepEqual(acts(d('missing')), []);
});

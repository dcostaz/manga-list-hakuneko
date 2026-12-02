'use strict';

/**
 * The HakuNeko adapter on @manga-list/plugin-sdk (Plan-2026Q4-adapter-plugin-standardization Phase 4): the contract
 * suite with the adapter cases, each offer and own-data read against fixture files, the F13 reproductions, and the
 * byte-identity of a push and a Join List against the 4.0 adapter's output. The files' paths are each call's path
 * grant (contract A19), never settings.
 */

const { test } = require('node:test');
const assert = require('node:assert/strict');
const path = require('path');
const fs = require('fs').promises;
const fsSync = require('fs');
const os = require('os');
const { runConformance, callContext, createStubContext, createStubAxios } = require('@manga-list/plugin-sdk/testing');
const { isPluginError, validateResult } = require('@manga-list/plugin-sdk');

const REG = path.join(__dirname, '..', '..', 'src', 'runtime', 'apiwrappers', 'reg-hakuneko');
const descriptor = require(path.join(REG, 'hakuneko-plugin.cjs'));
const manifest = require(path.join(REG, 'plugin-package.json'));
const map = require(path.join(REG, 'hakuneko-mapping.cjs'));
const golden = require(path.join(__dirname, '..', 'fixtures', 'golden-input.cjs'));

const BOOKMARKS = [
  { title: { connector: 'ManhuaUS', manga: 'Legend of Star General' }, key: { connector: 'manhuaus', manga: '/manga/legend-of-star-general/' } },
  { title: { connector: 'MangaDex', manga: 'One Piece' }, key: { connector: 'mangadex', manga: 'https://mangadex.org/title/one-piece' } },
  { title: { connector: 'Manga List', manga: 'Solo Leveling' }, key: { connector: 'mangalist', manga: '/manga/solo-leveling' } },
  { title: { connector: 'ManhuaUS', manga: 'Naruto' }, key: { connector: 'manhuaus', manga: '/manga/naruto' } },
  { title: { connector: 'MangaDex', manga: 'Bleach' }, key: { connector: 'mangadex', manga: '/manga/bleach' } },
];

const CHAPTERMARKS = [
  { mangaID: '/manga/legend-of-star-general/', connectorID: 'manhuaus', chapterID: '/manga/legend-of-star-general/Chapter 372/', chapterTitle: 'Chapter 372' },
  { mangaID: 'https://mangadex.org/title/one-piece', connectorID: 'mangadex', chapterID: 'https://mangadex.org/title/one-piece/Chapter 1100/', chapterTitle: 'Chapter 1100' },
];

/**
 * A connector cache: `mjs/connectors/<name>` per file, and `version`.
 * @param {string} cachePath @param {Record<string, string>} files @param {string} version
 */
async function writeConnectors(cachePath, files, version) {
  const dir = path.join(cachePath, 'mjs', 'connectors');
  await fs.mkdir(dir, { recursive: true });
  for (const [name, source] of Object.entries(files)) await fs.writeFile(path.join(dir, name), source, 'utf8');
  await fs.writeFile(path.join(cachePath, 'version'), version, 'utf8');
}

/** HakuNeko's connector files, as its cache holds them: a literal address, one set at run time, one with no id. */
const CONNECTORS = {
  'ManhuaUS.mjs': `import WordPressMadara from './templates/WordPressMadara.mjs';

export default class ManhuaUS extends WordPressMadara {
    constructor() {
        super();
        super.id = 'manhuaus';
        super.label = 'ManhuaUS';
        this.tags = [ 'manga', 'english' ];
        this.url = 'https://manhuaus.com/';
    }
}
`,
  'MangaDex.mjs': `export default class MangaDex extends Connector {
    constructor() {
        super();
        super.id = "mangadex";
        super.label = "MangaDex";
        this.url = "https://mangadex.org";
    }
}
`,
  'AsuraScans.mjs': `export default class AsuraScans extends Connector {
    constructor() {
        super();
        super.id = 'asurascans';
        super.label = 'Asura Scans';
    }
    async _initializeConnector() {
        this.url = await Engine.Request.fetchUI(request, 'window.location.origin');
    }
}
`,
  'Template.mjs': 'export default class Template extends Connector {}\n',
  'notes.txt': "super.id = 'ignored'; this.url = 'https://ignored.example';\n",
};

const LEGEND = map.encodeEntryId('manhuaus', '/manga/legend-of-star-general/');
const ONE_PIECE = map.encodeEntryId('mangadex', 'https://mangadex.org/title/one-piece');
const SOLO = map.encodeEntryId('mangalist', '/manga/solo-leveling');
const BLEACH = map.encodeEntryId('mangadex', '/manga/bleach');

/**
 * One Piece's downloads, as HakuNeko leaves them in its download folder (`{downloadBaseDir}/{title}/`): a `.cbz` whose
 * pages are one deflated and one stored, a chapter folder of images, a stray file and a folder with no image.
 * @param {string} baseDir
 */
async function writeDownloads(baseDir) {
  const JSZip = require('jszip');
  const folder = path.join(baseDir, 'One Piece');
  await fs.mkdir(path.join(folder, 'Chapter 1101'), { recursive: true });
  await fs.mkdir(path.join(folder, 'Extras'), { recursive: true });
  const zip = new JSZip();
  zip.file('002.jpg', Buffer.from('page-two'), { compression: 'STORE' });
  zip.file('001.jpg', Buffer.from('page-one '.repeat(40)), { compression: 'DEFLATE' });
  zip.file('ComicInfo.xml', '<ComicInfo/>');
  await fs.writeFile(path.join(folder, 'Chapter 1100.cbz'), await zip.generateAsync({ type: 'nodebuffer' }));
  await fs.writeFile(path.join(folder, 'Chapter 1101', '001.png'), Buffer.from('folder-page'));
  await fs.writeFile(path.join(folder, 'notes.txt'), 'not a chapter');
  await fs.writeFile(path.join(folder, 'Extras', 'readme.txt'), 'no image');
}

/**
 * Fixture files in a temp folder and an instance; `ctx()` is a call carrying their grant; `settings` are the instance's.
 * The connector cache is empty unless `connectors` names its files (`{ 'Name.mjs': source }`), with `version`.
 * `pages` answers the web: `(url) => { status, data }`, an empty page by default; `axios.calls` holds every request.
 * `downloads` writes One Piece's downloaded chapters (`writeDownloads`).
 * @param {{ bookmarks?: object[], chaptermarks?: object[], settings?: Record<string, unknown>, connectors?: Record<string, string>, version?: string, pages?: (url: string) => { status: number, data: unknown }, downloads?: boolean }} [opts]
 */
async function setup(opts = {}) {
  const baseDir = await fs.mkdtemp(path.join(os.tmpdir(), 'hakuneko-test-'));
  const grant = {
    downloadBaseDir: baseDir,
    bookmarksPath: path.join(baseDir, 'hakuneko.bookmarks'),
    chaptermarksPath: path.join(baseDir, 'hakuneko.chaptermarks'),
    connectorCachePath: path.join(baseDir, 'cache'),
  };
  await fs.writeFile(grant.bookmarksPath, JSON.stringify(opts.bookmarks || BOOKMARKS, null, 2), 'utf8');
  await fs.writeFile(grant.chaptermarksPath, JSON.stringify(opts.chaptermarks || CHAPTERMARKS, null, 2), 'utf8');
  if (opts.connectors) await writeConnectors(grant.connectorCachePath, opts.connectors, opts.version || '1');
  if (opts.downloads) await writeDownloads(baseDir);
  const serviceSettings = { bookmarksPath: '/never/read/from/settings', ...(opts.settings || {}) };
  const pages = opts.pages || (() => ({ status: 200, data: '<html></html>' }));
  const axios = createStubAxios((/** @type {Record<string, any>} */ config) => pages(String(config.url || '')));
  const instance = await descriptor.WrapperClass.init({ context: createStubContext({ axios }), serviceSettings });
  const ctx = (/** @type {Record<string, any>} */ overrides = {}) => callContext({ credential: grant, identity: 'user-slot', scope: 'user-label', ...overrides });
  return { baseDir, grant, instance, ctx, axios, cleanup: () => fs.rm(baseDir, { recursive: true, force: true }) };
}

test('the contract suite, the adapter cases among them, passes with 0 failures', async () => {
  const env = await setup({ downloads: true });
  try {
    const report = await runConformance({
      WrapperClass: descriptor.WrapperClass,
      descriptor,
      manifest,
      credentials: [env.grant, env.grant],
      inputs: {
        search: ['One Piece', undefined],
        enrich: [[LEGEND, 'manhuaus::%2Fno-such']],
        pullProgress: [ONE_PIECE],
        pushProgress: [[{ pluginEntryId: LEGEND, chapter: 373 }]],
        subscribe: [[{ pluginEntryId: ONE_PIECE, status: 'bookmarks' }]],
        unsubscribe: [[BLEACH]],
        summarizeEntries: [[LEGEND, ONE_PIECE]],
        getEntry: [ONE_PIECE],
        lookup: [ONE_PIECE],
        listChapters: [ONE_PIECE, undefined],
        listPages: [ONE_PIECE, 'Chapter 1100.cbz'],
        downloadPage: [ONE_PIECE, 'Chapter 1100.cbz', '001.jpg'],
      },
    });
    assert.deepEqual(report.failed, []);
    for (const id of [
      'A19.search-refuses-a-call-without-its-path-grant',
      'A25.getReadingList-never-answers-an-unreadable-source-empty',
      'A25.pullProgress-never-answers-an-unreadable-source-empty',
      'A25.listEntries-never-answers-an-unreadable-source-empty',
      'A4.summarizeEntries-unknown-entry-is-not_found',
      'own.getEntry-unknown-id-is-null',
      'status.subscribe-refuses-a-host-status',
      'unsubscribe.is-idempotent',
      'perEntry.unsubscribe-never-throws-for-the-batch',
      'IV.no-public-method-outside-the-contract',
      'A35.allHits-answers-at-least-the-filtered-hits-and-at-most-the-cap',
    ]) {
      assert.ok(report.passed.includes(id), `ran and passed ${id}`);
    }
    assert.deepEqual(report.skipped, [], 'A38 needs search.lookup, which HakuNeko does not declare; nothing else is skipped');
  } finally {
    await env.cleanup();
  }
});

test('the descriptor and manifest: contract 4.10.0, file-path declared by its four path settings, the whole holding', () => {
  assert.equal(descriptor.pluginName, 'hakuneko');
  assert.equal(descriptor.displayName, 'HakuNeko');
  assert.equal(manifest.pluginContractVersion, '4.10.0');
  assert.deepEqual(manifest.filePathOptions.fields.map((/** @type {any} */ f) => f.key), ['downloadBaseDir', 'bookmarksPath', 'chaptermarksPath', 'connectorCachePath']);
  assert.deepEqual(manifest.watchOptions, { wholeHolding: true }, 'every bookmark is on the list read (A28)');
  assert.ok(manifest.capabilities.includes('subscribe.add') && manifest.capabilities.includes('subscribe.remove'), 'add declares remove (A29)');
  assert.equal(descriptor.WrapperClass.prototype.pullProgressBatch, undefined, 'the transitional read is gone (A27)');
});

test('the paths come from the grant, never settings: a call without it is refused', async () => {
  const env = await setup();
  try {
    await assert.rejects(env.instance.getReadingList(env.ctx({ credential: null })), (e) => isPluginError(e) && e.code === 'host_contract_violation');
    assert.equal((await env.instance.getReadingList(env.ctx())).length, 5);
  } finally {
    await env.cleanup();
  }
});

test('pluginEntryId - encode/decode round-trip, a full-URL key, connectors that do not collide', () => {
  const id = map.encodeEntryId('mangadex', 'https://mangadex.org/title/one-piece');
  assert.deepEqual(map.decodeEntryId(id), { connector: 'mangadex', mangaKey: 'https://mangadex.org/title/one-piece' });
  assert.notEqual(map.encodeEntryId('a', '/x'), map.encodeEntryId('b', '/x'));
  assert.equal(map.decodeEntryId('no-separator'), null);
});

test('search - candidates best first: an exact title 1.0, containment and fuzzy below, canonicalUrl for a URL key', async () => {
  const env = await setup();
  try {
    const exact = await env.instance.search('One Piece', undefined, env.ctx());
    const { detail, ...candidate } = exact[0];
    assert.deepEqual(candidate, { pluginEntryId: ONE_PIECE, title: 'One Piece', confidence: 1.0, canonicalUrl: 'https://mangadex.org/title/one-piece' });
    assert.equal(detail.displayTitle, 'One Piece');
    const partial = await env.instance.search('Legend of Star', undefined, env.ctx());
    assert.equal(partial[0].pluginEntryId, LEGEND);
    assert.ok(partial[0].confidence > 0.7 && partial[0].confidence < 1);
    assert.equal(partial[0].canonicalUrl, null);
    assert.deepEqual(await env.instance.search('', undefined, env.ctx()), []);
    assert.equal((await env.instance.search(['One Piece', 'Naruto'], { limit: 1 }, env.ctx())).length, 1);
  } finally {
    await env.cleanup();
  }
});

test('enrich - the contribution with the derived folder; a missing id fails alone with not_found', async () => {
  const env = await setup();
  try {
    const [found, missing] = await env.instance.enrich([ONE_PIECE, 'manhuaus::%2Fno-such'], env.ctx());
    assert.equal(found.success, true);
    assert.equal(found.contribution.displayTitle, 'One Piece');
    assert.equal(found.contribution.connectorLabel, 'MangaDex');
    assert.equal(found.contribution.folderPath, `${env.baseDir}/One Piece/`);
    assert.equal(found.contribution.currentChapter, 'Chapter 1100');
    assert.equal(missing.success, false);
    assert.equal(missing.error.code, 'not_found');
  } finally {
    await env.cleanup();
  }
});

test('F13-HakuNeko - pullProgress answers a PluginPullResult: the list token and the chaptermark\'s chapter as a number', async () => {
  const env = await setup();
  try {
    const out = await env.instance.pullProgress(ONE_PIECE, env.ctx());
    assert.deepEqual(out, { pluginEntryId: ONE_PIECE, status: 'bookmarks', chapter: 1100, rating: null, lastUpdated: null });
    assert.deepEqual(validateResult('pullProgress', out, { manifest }), []);
  } finally {
    await env.cleanup();
  }
});

test('F13-HakuNeko - the call context arriving after the id is never read as a current value (the 2026-11-08 Check defect)', async () => {
  const env = await setup();
  try {
    const out = await env.instance.pullProgress(LEGEND, env.ctx());
    assert.equal(out.chapter, 372);
  } finally {
    await env.cleanup();
  }
});

test('F13-HakuNeko - an entry not on the list answers every field null; a bookmark with no chaptermark a null chapter', async () => {
  const env = await setup();
  try {
    assert.deepEqual(await env.instance.pullProgress('manhuaus::%2Fno-such', env.ctx()), { pluginEntryId: 'manhuaus::%2Fno-such', status: null, chapter: null, rating: null, lastUpdated: null });
    assert.equal((await env.instance.pullProgress(SOLO, env.ctx())).chapter, null);
    assert.equal((await env.instance.pullProgress(SOLO, env.ctx())).status, 'bookmarks');
  } finally {
    await env.cleanup();
  }
});

test('getReadingList - every bookmark, status "bookmarks", the chapter parsed here, canonicalUrl only for a URL key, no comparison', async () => {
  const env = await setup();
  try {
    const list = await env.instance.getReadingList(env.ctx());
    assert.equal(list.length, 5);
    const byId = new Map(list.map((/** @type {any} */ e) => [e.pluginEntryId, e]));
    assert.equal(byId.get(LEGEND).chapter, 372);
    assert.equal(byId.get(SOLO).chapter, null);
    assert.equal(byId.get(ONE_PIECE).canonicalUrl, 'https://mangadex.org/title/one-piece');
    assert.equal(byId.get(LEGEND).canonicalUrl, null);
    assert.ok(list.every((/** @type {any} */ e) => e.status === 'bookmarks' && !('comparison' in e)));
    assert.ok(list.every((/** @type {any} */ e) => e.altTitles === null), 'a bookmark carries one title: altTitles null (A30)');
    assert.deepEqual(validateResult('getReadingList', list, { manifest }), []);
  } finally {
    await env.cleanup();
  }
});

test('an unreadable source is source_error, never an empty answer (A25): missing, a folder, not JSON', async () => {
  const env = await setup();
  try {
    const missing = env.ctx({ credential: { ...env.grant, bookmarksPath: path.join(env.baseDir, 'no-such.bookmarks') } });
    await assert.rejects(env.instance.getReadingList(missing), (e) => isPluginError(e) && e.code === 'source_error');
    const folder = env.ctx({ credential: { ...env.grant, bookmarksPath: env.baseDir } });
    await assert.rejects(env.instance.listEntries({}, {}, folder), (e) => isPluginError(e) && /is a folder, not a file/.test(e.message));
    await fs.writeFile(env.grant.bookmarksPath, '{ not valid json', 'utf8');
    await assert.rejects(env.instance.getReadingList(env.ctx()), (e) => isPluginError(e) && e.code === 'source_error');
    const summary = await env.instance.summarizeEntries([LEGEND], env.ctx());
    assert.equal(summary[0].error.code, 'source_error');
  } finally {
    await env.cleanup();
  }
});

test('summarizeEntries - a bookmark\'s label, in request order; a missing one not_found with its reason; no link state', async () => {
  const env = await setup();
  try {
    const out = await env.instance.summarizeEntries([ONE_PIECE, 'manhuaus::%2Fgone'], env.ctx());
    assert.deepEqual(out[0], { pluginEntryId: ONE_PIECE, success: true, summary: { label: 'MangaDex: One Piece', status: null, latestChapter: null, lastUpdated: null } });
    assert.deepEqual(out[1], { pluginEntryId: 'manhuaus::%2Fgone', success: false, error: { code: 'not_found', message: 'Missing from Hakuneko bookmarks' } });
    assert.deepEqual(await env.instance.summarizeEntries([], env.ctx()), []);
  } finally {
    await env.cleanup();
  }
});

test('listEntries - every bookmark with its chapter title; pagination, sort, search, include/exclude ids before pagination', async () => {
  const env = await setup();
  try {
    const all = await env.instance.listEntries({}, { page: 1, pageSize: 50 }, env.ctx());
    assert.equal(all.totalCount, 5);
    const byTitle = new Map(all.entries.map((/** @type {any} */ e) => [e.title, e]));
    assert.equal(byTitle.get('Legend of Star General').fields.chapterTitle.value, 'Chapter 372');
    assert.equal(byTitle.get('Naruto').fields.chapterTitle.value, null);
    assert.ok(all.entries.every((/** @type {any} */ e) => e.fields.folderPath === undefined), 'list rows carry no folder stat');
    const page1 = await env.instance.listEntries({}, { page: 1, pageSize: 2, sort: 'mangaTitle' }, env.ctx());
    assert.deepEqual(page1.entries.map((/** @type {any} */ e) => e.title), ['Bleach', 'Legend of Star General']);
    assert.equal((await env.instance.listEntries({ search: 'solo' }, {}, env.ctx())).totalCount, 1);
    assert.equal((await env.instance.listEntries({ includeIds: [LEGEND] }, {}, env.ctx())).totalCount, 1);
    assert.equal((await env.instance.listEntries({ excludeIds: [LEGEND] }, {}, env.ctx())).totalCount, 4);
  } finally {
    await env.cleanup();
  }
});

test('getEntry - the detail row with the derived folder and whether it exists; unknown is null', async () => {
  const env = await setup();
  try {
    const entry = await env.instance.getEntry(ONE_PIECE, env.ctx());
    assert.equal(entry.title, 'One Piece');
    assert.equal(entry.fields.folderPath.value, `${env.baseDir}/One Piece/`);
    assert.equal(entry.fields.folderMatch.value, 'missing');
    await fs.mkdir(path.join(env.baseDir, 'One Piece'));
    assert.equal((await env.instance.getEntry(ONE_PIECE, env.ctx())).fields.folderMatch.value, 'present');
    assert.equal(await env.instance.getEntry('manhuaus::%2Fno-such', env.ctx()), null);
  } finally {
    await env.cleanup();
  }
});

test('pushProgress - applied is the chapter written; a bad entry fails alone; the good ones are written once', async () => {
  const env = await setup();
  try {
    const out = await env.instance.pushProgress([
      { pluginEntryId: LEGEND, chapter: 12 },
      { pluginEntryId: map.encodeEntryId('manhuaus', '/manga/another/') },
      { pluginEntryId: 'not-a-valid-id', chapter: 3 },
    ], env.ctx());
    assert.deepEqual(out[0], { pluginEntryId: LEGEND, success: true, applied: { chapter: 12 } });
    assert.equal(out[1].success, false);
    assert.match(out[1].error.message, /only supports chapter progress/);
    assert.equal(out[2].error.code, 'not_found');
    const raw = JSON.parse(await fs.readFile(env.grant.chaptermarksPath, 'utf8'));
    assert.equal(raw.filter((/** @type {any} */ cm) => cm.mangaID === '/manga/legend-of-star-general/').length, 1);
    assert.equal(raw.find((/** @type {any} */ cm) => cm.mangaID === '/manga/legend-of-star-general/').chapterTitle, 'Chapter 12');
    assert.equal(fsSync.existsSync(`${env.grant.chaptermarksPath}.tmp`), false, 'the write is atomic');
  } finally {
    await env.cleanup();
  }
});

test('pushProgress - never appends a bookmark (no-append mode, V3); an empty batch is a no-op', async () => {
  const env = await setup();
  try {
    assert.deepEqual(await env.instance.pushProgress([], env.ctx()), []);
    await env.instance.pushProgress([{ pluginEntryId: map.encodeEntryId('mangalist', '/manga/new-series'), chapter: 5 }], env.ctx());
    const raw = JSON.parse(await fs.readFile(env.grant.bookmarksPath, 'utf8'));
    assert.equal(raw.filter((/** @type {any} */ b) => b.key.manga === '/manga/new-series').length, 0);
  } finally {
    await env.cleanup();
  }
});

test('subscribe - PluginSubscribeResult: a present bookmark confirmed, a missing one created, idempotent', async () => {
  const env = await setup();
  try {
    const NEW = map.encodeEntryId('mangalist', '/manga/new-series');
    const out = await env.instance.subscribe([{ pluginEntryId: ONE_PIECE, status: 'bookmarks' }, { pluginEntryId: NEW, status: 'bookmarks' }], env.ctx());
    assert.deepEqual(out, [
      { pluginEntryId: ONE_PIECE, success: true, listId: null, status: 'bookmarks' },
      { pluginEntryId: NEW, success: true, listId: null, status: 'bookmarks' },
    ]);
    const before = await fs.readFile(env.grant.bookmarksPath, 'utf8');
    await env.instance.subscribe([{ pluginEntryId: NEW, status: 'bookmarks' }], env.ctx());
    assert.equal(await fs.readFile(env.grant.bookmarksPath, 'utf8'), before, 'confirming writes nothing');
  } finally {
    await env.cleanup();
  }
});

test('unsubscribe - PluginUnsubscribeResult: every row of the entry removed in one atomic write; the rest untouched', async () => {
  const env = await setup({ bookmarks: [...BOOKMARKS, BOOKMARKS[1]] });
  try {
    const out = await env.instance.unsubscribe([ONE_PIECE, LEGEND], env.ctx());
    assert.deepEqual(out, [{ pluginEntryId: ONE_PIECE, success: true }, { pluginEntryId: LEGEND, success: true }]);
    assert.deepEqual(validateResult('unsubscribe', out, { manifest, inputIds: [ONE_PIECE, LEGEND] }), []);
    const ids = (await env.instance.getReadingList(env.ctx())).map((/** @type {any} */ e) => e.pluginEntryId);
    assert.deepEqual(ids.sort(), [SOLO, BLEACH, map.encodeEntryId('manhuaus', '/manga/naruto')].sort(), 'on no list afterwards, the duplicate row too');
    assert.equal(fsSync.existsSync(`${env.grant.bookmarksPath}.tmp`), false, 'the write is atomic');
    const chaptermarks = JSON.parse(await fs.readFile(env.grant.chaptermarksPath, 'utf8'));
    assert.equal(chaptermarks.length, CHAPTERMARKS.length, 'the chaptermarks stay: subscribe never wrote them');
  } finally {
    await env.cleanup();
  }
});

test('unsubscribe - idempotent: an entry the file does not have, or an id naming no bookmark, is success and writes nothing', async () => {
  const env = await setup();
  try {
    const before = await fs.readFile(env.grant.bookmarksPath, 'utf8');
    const out = await env.instance.unsubscribe(['manhuaus::%2Fgone', 'no-separator'], env.ctx());
    assert.deepEqual(out, [{ pluginEntryId: 'manhuaus::%2Fgone', success: true }, { pluginEntryId: 'no-separator', success: true }]);
    assert.equal(await fs.readFile(env.grant.bookmarksPath, 'utf8'), before, 'nothing to remove writes nothing');
    await env.instance.unsubscribe([SOLO], env.ctx());
    assert.deepEqual(await env.instance.unsubscribe([SOLO], env.ctx()), [{ pluginEntryId: SOLO, success: true }], 'removing twice');
    assert.deepEqual(await env.instance.unsubscribe([], env.ctx()), []);
  } finally {
    await env.cleanup();
  }
});

test('unsubscribe - per-entry failure: an unreadable file fails every entry, a failed write the entries it removed', async () => {
  const env = await setup();
  try {
    const missing = env.ctx({ credential: { ...env.grant, bookmarksPath: path.join(env.baseDir, 'no-such.bookmarks') } });
    const unread = await env.instance.unsubscribe([ONE_PIECE, 'manhuaus::%2Fgone'], missing);
    assert.deepEqual(unread.map((/** @type {any} */ r) => [r.pluginEntryId, r.success, r.error && r.error.code]), [
      [ONE_PIECE, false, 'source_error'], ['manhuaus::%2Fgone', false, 'source_error'],
    ]);
    // The temporary file's path is a folder: the write fails, the read before it does not.
    await fs.mkdir(`${env.grant.bookmarksPath}.tmp`);
    const before = await fs.readFile(env.grant.bookmarksPath, 'utf8');
    const out = await env.instance.unsubscribe([ONE_PIECE, 'manhuaus::%2Fgone'], env.ctx());
    assert.equal(out[0].success, false);
    assert.equal(out[0].error.code, 'source_error');
    assert.deepEqual(out[1], { pluginEntryId: 'manhuaus::%2Fgone', success: true }, 'an absent entry stays removed');
    assert.deepEqual(validateResult('unsubscribe', out, { manifest, inputIds: [ONE_PIECE, 'manhuaus::%2Fgone'] }), []);
    assert.equal(await fs.readFile(env.grant.bookmarksPath, 'utf8'), before, 'the file is unchanged');
  } finally {
    await env.cleanup();
  }
});

test('byte-identity - a push and a Join List write exactly what the adapter-4.0-final adapter wrote for the same input', async () => {
  const env = await setup({ bookmarks: golden.BOOKMARKS, chaptermarks: golden.CHAPTERMARKS });
  try {
    await env.instance.pushProgress(golden.PUSH, env.ctx());
    await env.instance.subscribe(golden.SUBSCRIBE, env.ctx());
    const fixtures = path.join(__dirname, '..', 'fixtures');
    assert.ok((await fs.readFile(env.grant.chaptermarksPath)).equals(await fs.readFile(path.join(fixtures, 'golden-4.0.chaptermarks'))), 'chaptermarks');
    assert.ok((await fs.readFile(env.grant.bookmarksPath)).equals(await fs.readFile(path.join(fixtures, 'golden-4.0.bookmarks'))), 'bookmarks');
  } finally {
    await env.cleanup();
  }
});

test('the mapping\'s chapter parse mirrors the host\'s: "Chapter N", "Ch.N", none', () => {
  assert.equal(map.parseChapterTitle('Chapter 1100'), 1100);
  assert.equal(map.parseChapterTitle('Ch.15.5'), 15.5);
  assert.equal(map.parseChapterTitle('Prologue'), null);
  assert.equal(map.parseChapterTitle(null), null);
});

// ── contract 4.4.0: the record on each candidate (A32), every hit (A35, A36) ──

test('search - each candidate carries its record (A32): title, site with its path, last chapter read, folder; nothing HakuNeko does not hold', async () => {
  const env = await setup();
  try {
    const [legend] = await env.instance.search('Legend of Star General', undefined, env.ctx());
    assert.equal(legend.pluginEntryId, LEGEND);
    assert.deepEqual(legend.detail, {
      displayTitle: 'Legend of Star General',
      display: {
        titles: [{ title: 'Legend of Star General', kind: 'main' }],
        site: { id: 'manhuaus', label: 'ManhuaUS', path: '/manga/legend-of-star-general/' },
        progress: { chapter: 372 },
        folder: { path: `${env.baseDir}/Legend of Star General/`, exists: false },
      },
    }, 'a site path names the site and gives no link');
    await fs.mkdir(path.join(env.baseDir, 'Solo Leveling'));
    const [solo] = await env.instance.search('Solo Leveling', undefined, env.ctx());
    assert.deepEqual(solo.detail.display.folder, { path: `${env.baseDir}/Solo Leveling/`, exists: true });
    assert.equal(solo.detail.display.progress, undefined, 'no chaptermark: no progress, never a null chapter');
    const [onePiece] = await env.instance.search('One Piece', undefined, env.ctx());
    assert.deepEqual(onePiece.detail.display.site, { id: 'mangadex', label: 'MangaDex' }, 'a full-URL key is a link, not a path');
    assert.deepEqual(onePiece.detail.display.links, [{ label: 'MangaDex', url: 'https://mangadex.org/title/one-piece', type: 'site' }]);
    assert.deepEqual(validateResult('search', [legend, solo, onePiece], { manifest }), []);
  } finally {
    await env.cleanup();
  }
});

test('search - allHits answers every matching bookmark up to search.resultCap (A35, A36); without it, the limit of 10 as before', async () => {
  const many = Array.from({ length: 30 }, (_, i) => ({ title: { connector: 'ManhuaUS', manga: `Series ${i + 1}` }, key: { connector: 'manhuaus', manga: `/manga/series-${i + 1}` } }));
  const env = await setup({ bookmarks: many });
  const capped = await setup({ bookmarks: many, settings: { 'search.resultCap': 3 } });
  try {
    assert.equal((await env.instance.search('Series', undefined, env.ctx())).length, 10);
    assert.equal((await env.instance.search('Series', { limit: 4 }, env.ctx())).length, 4);
    const every = await env.instance.search('Series', { allHits: true }, env.ctx());
    assert.equal(every.length, 25, 'the default cap');
    assert.deepEqual(validateResult('search', every, { manifest }), []);
    assert.equal((await capped.instance.search('Series', { allHits: true }, capped.ctx())).length, 3, 'the configured cap');
    assert.equal((await capped.instance.search('Series', undefined, capped.ctx())).length, 10, 'the cap governs allHits only');
    assert.equal((await env.instance.search('Series 7', { allHits: true }, env.ctx()))[0].title, 'Series 7', 'best first');
  } finally {
    await env.cleanup();
    await capped.cleanup();
  }
});

test('the settings declare search.resultCap as agreed: number, default 25, 1-25, basic, performance; the connector cache the one new path field', () => {
  const settingsDoc = require(path.join(REG, 'hakuneko-plugin-settings.json'));
  const cap = settingsDoc.schema['search.resultCap'];
  assert.equal(cap.type, 'number');
  assert.equal(cap.default, 25);
  assert.deepEqual(cap.validation, { min: 1, max: 25 });
  assert.equal(cap.isBasic, true);
  assert.equal(cap.readOnly, false);
  assert.equal(cap.category, 'performance');
  assert.equal(settingsDoc.settings['search.resultCap'], 25);
  assert.deepEqual(manifest.filePathOptions.fields.map((/** @type {any} */ f) => f.key), ['downloadBaseDir', 'bookmarksPath', 'chaptermarksPath', 'connectorCachePath']);
  const cache = settingsDoc.schema.connectorCachePath;
  assert.equal(cache.type, 'path');
  assert.equal(cache.uiHints.pathType, 'directory');
  assert.equal(cache.default, '%USER_HOME%\\AppData\\Local\\hakuneko-desktop\\cache', 'HakuNeko\'s standard cache: a call is never refused for it (a path grant has no optional field)');
  assert.equal(settingsDoc.settings.connectorCachePath, cache.default);
  assert.ok(manifest.capabilities.includes('search.lookup'), 'HakuNeko declares its lookup: the cover read when a result is opened');
});

test('the mapping - entryRecord is pure and holds only what HakuNeko holds', () => {
  const bare = { title: { connector: '', manga: 'Bare' }, key: { connector: 'mangalist', manga: '' } };
  const record = map.entryRecord(bare, { chapterByKey: new Map(), folder: { path: '/d/Bare/', exists: false } });
  assert.deepEqual(record, {
    displayTitle: 'Bare',
    display: { titles: [{ title: 'Bare', kind: 'main' }], site: { id: 'mangalist', label: 'Manga List' }, folder: { path: '/d/Bare/', exists: false } },
  }, "an empty label falls back to the connector's; an empty key is no path, no link");
  const url = { title: { connector: 'MangaDex', manga: 'One Piece' }, key: { connector: 'mangadex', manga: 'https://mangadex.org/title/one-piece' } };
  const linked = map.entryRecord(url, { chapterByKey: new Map(), folder: { path: '/d/One Piece/', exists: true } });
  assert.deepEqual(linked.display && linked.display.links, [{ label: 'MangaDex', url: 'https://mangadex.org/title/one-piece', type: 'site' }], 'a full-URL key is its one link');
});

// Plan-2026Q4-hakuneko-site-addresses-and-covers, Phase 1: each site's address from HakuNeko's connector cache.

test('the connector cache - each file\'s id, name and literal address; one set at run time has none; no id or not .mjs is passed over; a missing folder is none', async () => {
  const { readConnectorSites } = require(path.join(REG, 'hakuneko-source.cjs'));
  const env = await setup({ connectors: CONNECTORS });
  try {
    const sites = await readConnectorSites(env.grant.connectorCachePath);
    assert.deepEqual([...sites.entries()].sort(), [
      ['asurascans', { label: 'Asura Scans' }],
      ['mangadex', { label: 'MangaDex', address: 'https://mangadex.org' }],
      ['manhuaus', { label: 'ManhuaUS', address: 'https://manhuaus.com' }],
    ]);
    assert.equal((await readConnectorSites(path.join(env.baseDir, 'no-such-cache'))).size, 0);
  } finally {
    await env.cleanup();
  }
});

test('search - a known site\'s address: a path key joined with it, a full-URL key as it is, an id key no link; no connector, no address', async () => {
  const ZERO = { title: { connector: 'ManhuaUS', manga: 'Quiet Game' }, key: { connector: 'manhuaus', manga: '89_quiet-game' } };
  const env = await setup({ connectors: CONNECTORS, bookmarks: [...BOOKMARKS, ZERO] });
  try {
    const all = await env.instance.search(['Legend of Star General', 'One Piece', 'Solo Leveling', 'Bleach', 'Quiet Game'], { allHits: true }, env.ctx());
    assert.deepEqual(validateResult('search', all, { manifest }), []);
    const byId = new Map(all.map((/** @type {any} */ c) => [c.pluginEntryId, c]));
    const legend = byId.get(LEGEND);
    assert.equal(legend.canonicalUrl, 'https://manhuaus.com/manga/legend-of-star-general/');
    assert.deepEqual(legend.detail.display.site, { id: 'manhuaus', label: 'ManhuaUS', address: 'https://manhuaus.com', path: '/manga/legend-of-star-general/' });
    assert.deepEqual(legend.detail.display.links, [{ label: 'ManhuaUS', url: 'https://manhuaus.com/manga/legend-of-star-general/', type: 'site' }]);
    const onePiece = byId.get(ONE_PIECE);
    assert.equal(onePiece.canonicalUrl, 'https://mangadex.org/title/one-piece', 'a full-URL key is the address, as HakuNeko opens it');
    assert.deepEqual(onePiece.detail.display.site, { id: 'mangadex', label: 'MangaDex', address: 'https://mangadex.org' });
    assert.equal(byId.get(BLEACH).canonicalUrl, 'https://mangadex.org/manga/bleach');
    const solo = byId.get(SOLO);
    assert.equal(solo.canonicalUrl, null, 'a site with no connector has no address');
    assert.deepEqual(solo.detail.display.site, { id: 'mangalist', label: 'Manga List', path: '/manga/solo-leveling' });
    assert.equal(solo.detail.display.links, undefined);
    const zero = byId.get(map.encodeEntryId('manhuaus', '89_quiet-game'));
    assert.equal(zero.canonicalUrl, null, 'a key that is an id, not a path, is never joined');
    assert.deepEqual(zero.detail.display.site, { id: 'manhuaus', label: 'ManhuaUS', address: 'https://manhuaus.com', path: '89_quiet-game' });
  } finally {
    await env.cleanup();
  }
});

test('the addresses stay out of what is stored: the reading list and the contribution as before', async () => {
  const env = await setup({ connectors: CONNECTORS });
  try {
    const list = await env.instance.getReadingList(env.ctx());
    const legend = list.find((/** @type {any} */ e) => e.pluginEntryId === LEGEND);
    assert.equal(legend.canonicalUrl, null);
    const [entry] = await env.instance.enrich([LEGEND], env.ctx());
    assert.equal(entry.contribution.sourceLinks, undefined);
    assert.equal(entry.contribution.canonicalUrl, undefined);
  } finally {
    await env.cleanup();
  }
});

test('the connector cache is read again when its version changes, and only then', async () => {
  const env = await setup({ connectors: CONNECTORS, version: 'A1' });
  try {
    const first = await env.instance.search('Legend of Star General', undefined, env.ctx());
    assert.equal(first[0].canonicalUrl, 'https://manhuaus.com/manga/legend-of-star-general/');
    const moved = CONNECTORS['ManhuaUS.mjs'].replace('https://manhuaus.com/', 'https://manhuaus.org');
    await writeConnectors(env.grant.connectorCachePath, { 'ManhuaUS.mjs': moved }, 'A1');
    const same = await env.instance.search('Legend of Star General', undefined, env.ctx());
    assert.equal(same[0].canonicalUrl, 'https://manhuaus.com/manga/legend-of-star-general/', 'the same version: the sites kept');
    await writeConnectors(env.grant.connectorCachePath, {}, 'A2');
    const again = await env.instance.search('Legend of Star General', undefined, env.ctx());
    assert.equal(again[0].canonicalUrl, 'https://manhuaus.org/manga/legend-of-star-general/', 'a new version: read again');
  } finally {
    await env.cleanup();
  }
});

// Plan-2026Q4-hakuneko-site-addresses-and-covers, Phase 2: search.lookup and the cover from the series' page.

test('lookup - the bookmark opened: its contribution, address and display, and its cover from the series\' page, read once', async () => {
  const pages = (/** @type {string} */ url) => (url === 'https://manhuaus.com/manga/legend-of-star-general/'
    ? { status: 200, data: '<html><head><title>Legend of Star General &#8211; Manhua Us</title><meta property="og:image" content="https://manhuaus.com/covers/legend.jpg"></head></html>' }
    : { status: 404, data: '' });
  const env = await setup({ connectors: CONNECTORS, pages });
  try {
    await env.instance.search('Legend of Star General', { allHits: true }, env.ctx());
    assert.equal(env.axios.calls.length, 0, 'a search never reads a page');
    const detail = await env.instance.lookup(LEGEND, env.ctx());
    assert.deepEqual(validateResult('lookup', detail, { manifest }), []);
    assert.equal(detail.pluginEntryId, LEGEND);
    assert.equal(detail.canonicalUrl, 'https://manhuaus.com/manga/legend-of-star-general/');
    assert.deepEqual(detail.display.cover, { sizes: [{ url: 'https://manhuaus.com/covers/legend.jpg' }] });
    assert.deepEqual(detail.display.site, { id: 'manhuaus', label: 'ManhuaUS', address: 'https://manhuaus.com', path: '/manga/legend-of-star-general/' });
    assert.equal(detail.displayTitle, 'Legend of Star General');
    assert.deepEqual(env.axios.calls.map((/** @type {any} */ c) => c.url), ['https://manhuaus.com/manga/legend-of-star-general/']);
  } finally {
    await env.cleanup();
  }
});

test('lookup - a relative og:image made absolute; a refused page or one naming none leaves no cover, the lookup answering', async () => {
  const pages = (/** @type {string} */ url) => {
    if (url.endsWith('/one-piece')) return { status: 200, data: "<html><meta content='One Piece' property='og:title'><meta content='/covers/op.webp' property='og:image'></html>" };
    if (url.endsWith('/manga/bleach')) return { status: 403, data: 'Just a moment...' };
    return { status: 200, data: '<html><title>no cover</title></html>' };
  };
  const env = await setup({ connectors: CONNECTORS, pages });
  try {
    const onePiece = await env.instance.lookup(ONE_PIECE, env.ctx());
    assert.deepEqual(onePiece.display.cover, { sizes: [{ url: 'https://mangadex.org/covers/op.webp' }] });
    const bleach = await env.instance.lookup(BLEACH, env.ctx());
    assert.equal(bleach.display.cover, undefined, 'refused (a protected site)');
    assert.equal(bleach.canonicalUrl, 'https://mangadex.org/manga/bleach');
    const legend = await env.instance.lookup(LEGEND, env.ctx());
    assert.equal(legend.display.cover, undefined, 'the page names none');
    assert.equal(env.axios.calls.length, 3, 'one request per lookup');
  } finally {
    await env.cleanup();
  }
});

test('lookup - a site with no address is never read; an unknown id is not_found; an unreadable bookmarks file is source_error (A25)', async () => {
  const env = await setup({ connectors: CONNECTORS });
  try {
    const solo = await env.instance.lookup(SOLO, env.ctx());
    assert.equal(solo.canonicalUrl, null);
    assert.equal(solo.display.cover, undefined);
    assert.deepEqual(solo.display.site, { id: 'mangalist', label: 'Manga List', path: '/manga/solo-leveling' });
    assert.equal(env.axios.calls.length, 0, 'no address, no request');
    await assert.rejects(env.instance.lookup(map.encodeEntryId('manhuaus', '/no-such'), env.ctx()), (e) => isPluginError(e) && e.code === 'not_found');
    await fs.writeFile(env.grant.bookmarksPath, 'not json', 'utf8');
    await assert.rejects(env.instance.lookup(LEGEND, env.ctx()), (e) => isPluginError(e) && e.code === 'source_error');
  } finally {
    await env.cleanup();
  }
});

test('lookup - with no connector cache, the bookmark still answers: a full-URL key is read, a path key is not', async () => {
  const env = await setup();
  try {
    const legend = await env.instance.lookup(LEGEND, env.ctx());
    assert.equal(legend.canonicalUrl, null);
    assert.equal(env.axios.calls.length, 0);
    await env.instance.lookup(ONE_PIECE, env.ctx());
    assert.deepEqual(env.axios.calls.map((/** @type {any} */ c) => c.url), ['https://mangadex.org/title/one-piece']);
  } finally {
    await env.cleanup();
  }
});

test('getEntry - the series\' address for the panel\'s Open on {site}, where there is one; a list row carries none', async () => {
  const env = await setup({ connectors: CONNECTORS });
  try {
    const legend = await env.instance.getEntry(LEGEND, env.ctx());
    assert.deepEqual(legend.fields.seriesUrl, { type: 'text', value: 'https://manhuaus.com/manga/legend-of-star-general/' });
    assert.equal((await env.instance.getEntry(ONE_PIECE, env.ctx())).fields.seriesUrl.value, 'https://mangadex.org/title/one-piece');
    assert.equal((await env.instance.getEntry(SOLO, env.ctx())).fields.seriesUrl, undefined, 'no connector, no address');
    const page = await env.instance.listEntries({}, { page: 1, pageSize: 10 }, env.ctx());
    assert.ok(page.entries.every((/** @type {any} */ e) => e.fields.seriesUrl === undefined));
    assert.equal(env.axios.calls.length, 0, 'no page read');
  } finally {
    await env.cleanup();
  }
});

// Decision 7: a cover only from a page naming the series.

test('lookup - a page not naming the series gives no cover: a taken-over domain\'s banner is never a cover', async () => {
  const pages = (/** @type {string} */ url) => (url === 'https://manhuaus.com/manga/legend-of-star-general/'
    ? { status: 200, data: '<html><head><title>DEPOBOS: Link Resmi Bandar Togel &amp; Situs Slot</title><meta property="og:image" content="https://cdn.example/banner.png"></head></html>' }
    : { status: 404, data: '' });
  const env = await setup({ connectors: CONNECTORS, pages });
  try {
    const legend = await env.instance.lookup(LEGEND, env.ctx());
    assert.equal(legend.display.cover, undefined);
    assert.equal(legend.canonicalUrl, 'https://manhuaus.com/manga/legend-of-star-general/', 'the address stays: it is HakuNeko\'s');
  } finally {
    await env.cleanup();
  }
});

test('the page names the series - its title or og:title, any case, entities decoded; a shorter site name held by the title', () => {
  const page = (/** @type {string} */ title, og = '') => `<html><head><title>${title}</title>${og ? `<meta property="og:title" content="${og}">` : ''}</head></html>`;
  assert.equal(map.pageNamesSeries(page('Read Tales of Demons and Gods &#8211; Night Comic'), ['Tales of Demons and Gods']), true);
  assert.equal(map.pageNamesSeries(page('Home', 'TALES OF DEMONS &amp; GODS'), ['Tales of Demons & Gods']), true);
  assert.equal(map.pageNamesSeries(page('Tales of Demons and Gods'), ['Tales of Demons and Gods – Original English Version']), true, 'the site\'s shorter name');
  assert.equal(map.pageNamesSeries(page('Gods'), ['Tales of Demons and Gods']), false, 'too short to stand for it');
  assert.equal(map.pageNamesSeries(page('DEPOBOS: Link Resmi Bandar Togel & Situs Slot'), ['A Boy Raised by the Ultimate Dragon']), false);
  assert.equal(map.pageNamesSeries('<html></html>', ['One Piece']), false, 'no title, no cover');
  assert.equal(map.pageNamesSeries(page("Hero's Return", "Hero's Return - Site"), ["Hero's Return"]), true, 'an apostrophe in a quoted attribute');
  assert.equal(map.pageNamesSeries(page('나 혼자만 레벨업'), ['나 혼자만 레벨업']), true, 'any script');
});


// ── contract 4.10.0: the folder check never blocks (Manga List Plan-2026Q4-read-now-follow-ups, Decisions 6 and 7) ──

const { createFolderCheck, FOLDER_CHECK_BUDGET_MS } = require(path.join(REG, 'hakuneko-source.cjs'));

/** A stat that answers when told to: `release(isDirectory)` or `fail()`. */
function heldStat() {
  /** @type {Array<{ resolve: (v: any) => void, reject: (e: any) => void }>} */
  const pending = [];
  let calls = 0;
  return {
    get calls() { return calls; },
    stat: () => { calls += 1; return new Promise((resolve, reject) => { pending.push({ resolve, reject }); }); },
    release: (/** @type {boolean} */ dir) => { const p = pending.shift(); if (p) p.resolve({ isDirectory: () => dir }); },
    fail: () => { const p = pending.shift(); if (p) p.reject(Object.assign(new Error('ENOENT'), { code: 'ENOENT' })); },
  };
}

test('folder check - a 3-second budget', () => {
  assert.equal(FOLDER_CHECK_BUDGET_MS, 3000);
});

test('folder check - present, missing, any stat failure missing, no path missing', async () => {
  const held = heldStat();
  const check = createFolderCheck({ stat: held.stat, budgetMs: 1000 });
  const a = check('/m/A'); await Promise.resolve(); held.release(true);
  assert.equal(await a, 'present');
  const b = check('/m/B'); await Promise.resolve(); held.release(false);
  assert.equal(await b, 'missing', 'a file, not a folder');
  const c = check('/m/C'); await Promise.resolve(); held.fail();
  assert.equal(await c, 'missing');
  assert.equal(await check(''), 'missing');
  assert.equal(held.calls, 3, 'no stat for no path');
});

test('folder check - past the budget not checked; while unanswered every check not checked at once, no second stat', async () => {
  const held = heldStat();
  const check = createFolderCheck({ stat: held.stat, budgetMs: 20 });
  const started = Date.now();
  assert.equal(await check('/m/A'), 'unchecked', 'the share did not answer within the budget');
  assert.ok(Date.now() - started < 1000);
  const t = Date.now();
  assert.equal(await check('/m/B'), 'unchecked', 'the first is still unanswered');
  assert.ok(Date.now() - t < 15, 'answered at once, not after a budget');
  assert.equal(held.calls, 1, 'one check of the share at a time');
  held.release(true);
  await new Promise((resolve) => setImmediate(resolve));
  const next = check('/m/C'); await Promise.resolve(); held.release(true);
  assert.equal(await next, 'present', 'checked again once the first answered');
  assert.equal(held.calls, 2);
});

test('displayFolder - whether it exists, or absent when not checked', () => {
  assert.deepEqual(map.displayFolder('/m/A/', 'present'), { path: '/m/A/', exists: true });
  assert.deepEqual(map.displayFolder('/m/A/', 'missing'), { path: '/m/A/', exists: false });
  assert.equal(map.displayFolder('/m/A/', 'unchecked'), undefined);
  const record = map.entryRecord({ title: { connector: 'X', manga: 'A' }, key: { connector: 'x', manga: '/a' } }, { chapterByKey: new Map(), folder: undefined });
  assert.equal('folder' in record.display, false, 'not checked: no folder, never a false one');
});

test('workspaceEntry - folderMatch carries the check: present, missing or unchecked', () => {
  const bm = { title: { connector: 'X', manga: 'A' }, key: { connector: 'x', manga: '/a' } };
  for (const folder of /** @type {const} */ (['present', 'missing', 'unchecked'])) {
    assert.equal(map.workspaceEntry(bm, new Map(), { folderPath: '/m/A/', folder }).fields.folderMatch.value, folder);
  }
});

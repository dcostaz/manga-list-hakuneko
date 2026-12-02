'use strict';

/**
 * `retrieve.chapterList` and `retrieve.chapterPages` over HakuNeko's downloads (hakuneko-downloads.cjs; contract 4.9.0,
 * A43; Manga List Plan-2026Q4-plugin-workspace-read-now, Decision 9): a title's chapters in its download folder, an
 * archive's pages read by its directory and one entry at a time, a chapter folder's images, nothing outside the folder.
 */

const { test } = require('node:test');
const assert = require('node:assert/strict');
const path = require('path');
const fs = require('fs/promises');
const os = require('os');
const JSZip = require('jszip');

const { isPluginError } = require('@manga-list/plugin-sdk');
const { createDownloads, chapterNumberOf } = require(path.join(__dirname, '..', '..', 'src', 'runtime', 'apiwrappers', 'reg-hakuneko', 'hakuneko-downloads.cjs'));

/** A title folder with an archive chapter, a folder chapter, a chapter with no number and things that are no chapter. */
async function titleFolder() {
  const folder = await fs.mkdtemp(path.join(os.tmpdir(), 'hakuneko-downloads-'));
  const zip = new JSZip();
  zip.file('p10.jpg', Buffer.from('ten'), { compression: 'STORE' });
  zip.file('p2.jpg', Buffer.from('two '.repeat(50)), { compression: 'DEFLATE' });
  zip.file('__MACOSX/._p2.jpg', Buffer.from('fork'));
  zip.file('.hidden.jpg', Buffer.from('hidden'));
  zip.file('info.txt', 'text');
  await fs.writeFile(path.join(folder, 'Chapter 10.cbz'), await zip.generateAsync({ type: 'nodebuffer' }));
  await fs.mkdir(path.join(folder, 'Chapter 2.5'));
  await fs.writeFile(path.join(folder, 'Chapter 2.5', '10.png'), 'b');
  await fs.writeFile(path.join(folder, 'Chapter 2.5', '9.png'), 'a');
  await fs.writeFile(path.join(folder, 'Oneshot.zip'), await new JSZip().file('1.jpg', 'x').generateAsync({ type: 'nodebuffer' }));
  await fs.mkdir(path.join(folder, 'Empty'));
  await fs.writeFile(path.join(folder, 'cover.jpg'), 'not a chapter');
  return folder;
}

test('a chapter\'s number from its name, the clearest mark first; none when it gives none', () => {
  assert.equal(chapterNumberOf('Chapter 10.cbz'), 10);
  assert.equal(chapterNumberOf('Chapter 10.5'), 10.5);
  assert.equal(chapterNumberOf('Vol.2 Ch.15 - The End.cbz'), 15);
  assert.equal(chapterNumberOf('Arc 2 Chapter 5.cbz'), 5, 'the chapter mark, never an earlier number');
  assert.equal(chapterNumberOf('v02 Title c010.5.cbz'), 10.5);
  assert.equal(chapterNumberOf('Episode 7'), 7);
  assert.equal(chapterNumberOf('Season 3 - 12'), 12, 'else the last number');
  assert.equal(chapterNumberOf('Oneshot.zip'), null);
});

test('lists the archives and image folders, by number then name, the number left out where the name has none', async () => {
  const folder = await titleFolder();
  try {
    const chapters = await createDownloads().chapters(folder);
    assert.deepEqual(chapters, [
      { id: 'Chapter 2.5', label: 'Chapter 2.5', ordering: 0, language: '', chapterNumber: 2.5 },
      { id: 'Chapter 10.cbz', label: 'Chapter 10', ordering: 1, language: '', chapterNumber: 10 },
      { id: 'Oneshot.zip', label: 'Oneshot', ordering: 2, language: '' },
    ]);
  } finally {
    await fs.rm(folder, { recursive: true, force: true });
  }
});

test('a folder that is not there, or none, lists no chapters', async () => {
  const downloads = createDownloads();
  assert.deepEqual(await downloads.chapters(path.join(os.tmpdir(), 'no-such-hakuneko-folder')), []);
  assert.deepEqual(await downloads.chapters(null), []);
});

test("an archive's pages: its images in natural order, stored and deflated, none hidden or macOS's", async () => {
  const folder = await titleFolder();
  try {
    const downloads = createDownloads();
    const pages = await downloads.pages(folder, 'Chapter 10.cbz');
    assert.deepEqual(pages.map((p) => [p.pageKey, p.pageNumber]), [['p2.jpg', 1], ['p10.jpg', 2]]);
    assert.equal((await downloads.page(folder, 'Chapter 10.cbz', 'p2.jpg')).toString(), 'two '.repeat(50));
    assert.equal((await downloads.page(folder, 'Chapter 10.cbz', 'p10.jpg')).toString(), 'ten');
  } finally {
    await fs.rm(folder, { recursive: true, force: true });
  }
});

test("a chapter folder's pages, in natural order, read by name", async () => {
  const folder = await titleFolder();
  try {
    const downloads = createDownloads();
    assert.deepEqual((await downloads.pages(folder, 'Chapter 2.5')).map((p) => p.pageKey), ['9.png', '10.png']);
    assert.equal((await downloads.page(folder, 'Chapter 2.5', '10.png')).toString(), 'b');
  } finally {
    await fs.rm(folder, { recursive: true, force: true });
  }
});

test('an archive changed on disk is read again', async () => {
  const folder = await titleFolder();
  try {
    const downloads = createDownloads();
    assert.equal((await downloads.pages(folder, 'Oneshot.zip')).length, 1);
    const zip = new JSZip().file('1.jpg', 'x').file('2.jpg', 'y');
    const file = path.join(folder, 'Oneshot.zip');
    await fs.writeFile(file, await zip.generateAsync({ type: 'nodebuffer' }));
    await fs.utimes(file, new Date(), new Date(Date.now() + 5000));
    assert.equal((await downloads.pages(folder, 'Oneshot.zip')).length, 2);
  } finally {
    await fs.rm(folder, { recursive: true, force: true });
  }
});

test('nothing outside the folder, and no chapter or page it does not have: not_found', async () => {
  const folder = await titleFolder();
  try {
    const downloads = createDownloads();
    const notFound = (/** @type {any} */ error) => { assert.ok(isPluginError(error)); assert.equal(error.code, 'not_found'); return true; };
    for (const id of ['..', '../x.cbz', 'a/b.cbz', '', 'Missing.cbz', 'cover.jpg']) {
      await assert.rejects(downloads.pages(folder, id), notFound, String(id));
    }
    await assert.rejects(downloads.page(folder, 'Chapter 10.cbz', 'nope.jpg'), notFound);
    await assert.rejects(downloads.page(folder, 'Chapter 2.5', '../Chapter 10.cbz'), notFound);
    await assert.rejects(downloads.page(folder, 'Chapter 2.5', 'missing.png'), notFound);
    await assert.rejects(downloads.pages(null, 'Chapter 10.cbz'), notFound);
  } finally {
    await fs.rm(folder, { recursive: true, force: true });
  }
});

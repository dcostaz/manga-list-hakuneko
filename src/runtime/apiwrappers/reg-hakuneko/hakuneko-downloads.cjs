'use strict';

/**
 * L4: reach. A title's downloaded chapters on disk, served to the host's reader through `retrieve.chapterList` and
 * `retrieve.chapterPages` (contract §2, A43; Manga List Plan-2026Q4-plugin-workspace-read-now, Decision 9). The title's
 * folder is HakuNeko's download folder for it (`{downloadBaseDir}/{title}/`); a chapter is a `.cbz` or `.zip` file in
 * it, or a folder of images in it; its pages are its images in natural order.
 *
 * Read-only. An archive is read by its central directory and one entry at a time, never whole, since the folder is often
 * a network share; Node's own zlib inflates an entry, since a plugin package carries no library of its own (the host
 * stages the SDK alone). A ZIP64 archive is not read. Each archive's directory is kept while the file is unchanged.
 */

const fs = require('fs');
const path = require('path');
const zlib = require('zlib');
const { PluginError } = require('@manga-list/plugin-sdk');

const IMAGE = /\.(jpe?g|png|webp|gif|avif|bmp)$/i;
const ARCHIVE = /\.(cbz|zip)$/i;
const collator = new Intl.Collator(undefined, { numeric: true, sensitivity: 'base' });

/** ZIP record signatures. */
const END_OF_DIRECTORY = 0x06054b50;
const DIRECTORY_ENTRY = 0x02014b50;
const LOCAL_ENTRY = 0x04034b50;

/** A chapter's number in its name, the clearest mark first; null when it names none (A39: left out then). */
const NUMBER_MARKS = [
  /\b(?:chapter|chap|ch|episode|ep)\b\.?\s*(\d+(?:\.\d+)?)/i,
  /\bc(\d+(?:\.\d+)?)\b/i,
  /(\d+(?:\.\d+)?)(?!.*\d)/,
];

/**
 * @param {string} name a chapter's file or folder name
 * @returns {number | null}
 */
function chapterNumberOf(name) {
  const base = String(name).replace(ARCHIVE, '');
  for (const mark of NUMBER_MARKS) {
    const m = base.match(mark);
    if (!m) continue;
    const n = Number(m[1]);
    return Number.isFinite(n) && n >= 0 ? n : null;
  }
  return null;
}

/**
 * A name that stays inside the folder it is asked in: no separator, not `.` or `..`.
 * @param {unknown} name
 * @returns {name is string}
 */
function isPlainName(name) {
  return typeof name === 'string' && name.length > 0 && name !== '.' && name !== '..' && !/[\\/]/.test(name);
}

/**
 * @param {fs.promises.FileHandle} handle @param {number} position @param {number} length
 * @returns {Promise<Buffer>}
 */
async function readAt(handle, position, length) {
  const buffer = Buffer.alloc(length);
  let read = 0;
  while (read < length) {
    const { bytesRead } = await handle.read(buffer, read, length - read, position + read);
    if (!bytesRead) break;
    read += bytesRead;
  }
  return read === length ? buffer : buffer.subarray(0, read);
}

/** @typedef {{ name: string, method: number, compressedSize: number, size: number, offset: number }} ArchiveEntry */

/**
 * An archive's entries, from its central directory.
 * @param {string} file
 * @returns {Promise<ArchiveEntry[]>}
 */
async function readDirectory(file) {
  const handle = await fs.promises.open(file, 'r');
  try {
    const { size } = await handle.stat();
    const tailLength = Math.min(size, 0xffff + 22);
    const tail = await readAt(handle, size - tailLength, tailLength);
    let end = -1;
    for (let i = tail.length - 22; i >= 0; i--) {
      if (tail.readUInt32LE(i) === END_OF_DIRECTORY) { end = i; break; }
    }
    if (end < 0) throw new Error('not a zip archive');
    const count = tail.readUInt16LE(end + 10);
    const directorySize = tail.readUInt32LE(end + 12);
    const directoryOffset = tail.readUInt32LE(end + 16);
    if (count === 0xffff || directoryOffset === 0xffffffff) throw new Error('a ZIP64 archive is not read');
    const directory = await readAt(handle, directoryOffset, directorySize);
    /** @type {ArchiveEntry[]} */
    const entries = [];
    let at = 0;
    for (let n = 0; n < count && at + 46 <= directory.length; n++) {
      if (directory.readUInt32LE(at) !== DIRECTORY_ENTRY) break;
      const nameLength = directory.readUInt16LE(at + 28);
      const extraLength = directory.readUInt16LE(at + 30);
      const commentLength = directory.readUInt16LE(at + 32);
      entries.push({
        name: directory.toString('utf8', at + 46, at + 46 + nameLength),
        method: directory.readUInt16LE(at + 10),
        compressedSize: directory.readUInt32LE(at + 20),
        size: directory.readUInt32LE(at + 24),
        offset: directory.readUInt32LE(at + 42),
      });
      at += 46 + nameLength + extraLength + commentLength;
    }
    return entries;
  } finally {
    await handle.close();
  }
}

/**
 * One entry's bytes: stored, or deflated and inflated here.
 * @param {string} file
 * @param {ArchiveEntry} entry
 * @returns {Promise<Buffer>}
 */
async function readEntry(file, entry) {
  const handle = await fs.promises.open(file, 'r');
  try {
    const local = await readAt(handle, entry.offset, 30);
    if (local.length < 30 || local.readUInt32LE(0) !== LOCAL_ENTRY) throw new Error(`a broken entry: ${entry.name}`);
    const start = entry.offset + 30 + local.readUInt16LE(26) + local.readUInt16LE(28);
    const data = await readAt(handle, start, entry.compressedSize);
    if (entry.method === 0) return data;
    if (entry.method === 8) return zlib.inflateRawSync(data);
    throw new Error(`an entry compressed by method ${entry.method} is not read: ${entry.name}`);
  } finally {
    await handle.close();
  }
}

/** An archive's page entries: its images, none in a hidden or macOS folder, in natural order. @param {ArchiveEntry[]} entries */
function pageEntries(entries) {
  return entries
    .filter((e) => !e.name.endsWith('/') && IMAGE.test(e.name) && !e.name.split('/').some((part) => part.startsWith('.') || part === '__MACOSX'))
    .sort((a, b) => collator.compare(a.name, b.name));
}

/**
 * The downloads of one plugin instance: its archives' directories kept by path while the file is unchanged.
 * @param {{ keep?: number }} [options] how many archives' directories are kept
 */
function createDownloads({ keep = 16 } = {}) {
  /** @type {Map<string, { stamp: string, entries: ArchiveEntry[] }>} */
  const directories = new Map();

  /** @param {string} file @returns {Promise<ArchiveEntry[]>} */
  async function directoryOf(file) {
    const stat = await fs.promises.stat(file);
    const stamp = `${stat.size}:${stat.mtimeMs}`;
    const held = directories.get(file);
    if (held && held.stamp === stamp) return held.entries;
    const entries = pageEntries(await readDirectory(file));
    directories.delete(file);
    directories.set(file, { stamp, entries });
    while (directories.size > keep) directories.delete(/** @type {string} */ (directories.keys().next().value));
    return entries;
  }

  /**
   * A chapter of the folder, checked: its path and whether it is an archive.
   * @param {string} folder @param {unknown} chapterId
   * @returns {Promise<{ where: string, archive: boolean }>}
   */
  async function chapterAt(folder, chapterId) {
    if (!isPlainName(chapterId)) throw new PluginError('not_found', `No chapter '${String(chapterId)}'`);
    const where = path.join(folder, chapterId);
    const stat = await fs.promises.stat(where).catch(() => null);
    if (stat && stat.isFile() && ARCHIVE.test(chapterId)) return { where, archive: true };
    if (stat && stat.isDirectory()) return { where, archive: false };
    throw new PluginError('not_found', `No chapter '${chapterId}'`);
  }

  /** A chapter folder's images, in natural order. @param {string} where @returns {Promise<string[]>} */
  async function folderImages(where) {
    const names = await fs.promises.readdir(where, { withFileTypes: true });
    return names.filter((d) => d.isFile() && IMAGE.test(d.name) && !d.name.startsWith('.')).map((d) => d.name).sort(collator.compare);
  }

  return {
    /**
     * `retrieve.chapterList`: the folder's chapters, by number where the name gives one, then by name; none for a folder
     * that is not there.
     * @param {string | null} folder
     */
    async chapters(folder) {
      if (!folder) return [];
      const dirents = await fs.promises.readdir(folder, { withFileTypes: true }).catch(() => null);
      if (!dirents) return [];
      /** @type {string[]} */
      const names = [];
      for (const d of dirents) {
        if (d.name.startsWith('.')) continue;
        if (d.isFile() && ARCHIVE.test(d.name)) names.push(d.name);
        else if (d.isDirectory() && (await folderImages(path.join(folder, d.name)).catch(() => [])).length) names.push(d.name);
      }
      const rows = names.map((name) => ({ name, number: chapterNumberOf(name) }));
      rows.sort((a, b) => (a.number ?? Infinity) - (b.number ?? Infinity) || collator.compare(a.name, b.name));
      return rows.map(({ name, number }, index) => ({
        id: name,
        label: name.replace(ARCHIVE, ''),
        ordering: index,
        language: '',
        ...(number === null ? {} : { chapterNumber: number }),
      }));
    },

    /**
     * `retrieve.chapterPages`' list: a chapter's pages, numbered in natural order; the key is the image's name.
     * @param {string | null} folder @param {unknown} chapterId
     */
    async pages(folder, chapterId) {
      if (!folder) throw new PluginError('not_found', 'This title has no download folder');
      const { where, archive } = await chapterAt(folder, chapterId);
      if (archive) {
        return (await directoryOf(where)).map((e, index) => ({ pageKey: e.name, pageNumber: index + 1, sizeHint: e.size }));
      }
      return (await folderImages(where)).map((name, index) => ({ pageKey: name, pageNumber: index + 1 }));
    },

    /**
     * `retrieve.chapterPages`' bytes: one page.
     * @param {string | null} folder @param {unknown} chapterId @param {unknown} pageKey
     * @returns {Promise<Buffer>}
     */
    async page(folder, chapterId, pageKey) {
      if (!folder) throw new PluginError('not_found', 'This title has no download folder');
      const { where, archive } = await chapterAt(folder, chapterId);
      if (archive) {
        const entry = (await directoryOf(where)).find((e) => e.name === pageKey);
        if (!entry) throw new PluginError('not_found', `No page '${String(pageKey)}'`);
        return readEntry(where, entry);
      }
      if (!isPlainName(pageKey) || !IMAGE.test(pageKey)) throw new PluginError('not_found', `No page '${String(pageKey)}'`);
      return fs.promises.readFile(path.join(where, pageKey)).catch(() => { throw new PluginError('not_found', `No page '${pageKey}'`); });
    },
  };
}

module.exports = { createDownloads, chapterNumberOf, readDirectory, readEntry };

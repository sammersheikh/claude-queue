'use strict';
// Fetches the picture for a row with {"imageFileId": "..."}. The row is the only
// thing that names the file, so only a file a client deliberately named for this
// is read: nothing else in the worker's Drive can be reached through the queue.
const fs = require('fs');
const os = require('os');
const path = require('path');
const { runGws } = require('./gws');

const NAME_PREFIX = 'claude-queue-image-';
// The first bytes of each accepted type. claude drops a picture it cannot decode
// and answers from the text alone, so the content has to be what it claims.
const SIGNATURES = {
  'image/jpeg': (b) => b.subarray(0, 3).equals(Buffer.from([0xff, 0xd8, 0xff])),
  'image/png': (b) => b.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])),
  'image/webp': (b) => b.toString('latin1', 0, 4) === 'RIFF' && b.toString('latin1', 8, 12) === 'WEBP',
  'image/gif': (b) => b.toString('latin1', 0, 4) === 'GIF8',
};
const MAX_BYTES = 5 * 1024 * 1024;
const ID_RE = /^[A-Za-z0-9_-]{10,200}$/;
const DOWNLOAD_TIMEOUT_MS = 30000;

// These messages land in the sheet, so they never carry a path or an id.
const refuse = (reason) => new Error(`image not used: ${reason}`);

// The gws error (which can quote the id) is kept as the cause, for the log.
const failed = (step, cause) => Object.assign(new Error(`the image could not be ${step} Drive`), { cause });

// Returns { mediaType, data (base64) }. children is the row's set of killable
// processes; shutdown kills it, which also removes the temp file.
async function fetchImage(fileId, { children, run = runGws, tmpRoot = os.tmpdir() } = {}) {
  if (typeof fileId !== 'string' || !ID_RE.test(fileId)) throw refuse('imageFileId is not a valid file id');
  const get = (params, extra, opts) =>
    run(['drive', 'files', 'get', '--params', JSON.stringify({ fileId, ...params }), ...extra], opts);

  let meta;
  try {
    meta = await get({ fields: 'name,mimeType,size' }, [], { children });
  } catch (err) {
    throw failed('looked up in', err);
  }
  if (!String(meta.name || '').startsWith(NAME_PREFIX)) {
    throw refuse(`the file name does not start with ${NAME_PREFIX}`);
  }
  if (!Object.hasOwn(SIGNATURES, meta.mimeType)) throw refuse('the file is not a jpeg, png, webp or gif');
  if (!(Number(meta.size) <= MAX_BYTES)) throw refuse('the file is larger than 5 MB');

  // Private to this user. gws only writes inside its working folder.
  const dir = fs.mkdtempSync(path.join(tmpRoot, NAME_PREFIX));
  const remove = () => fs.rmSync(dir, { recursive: true, force: true });
  const cleanup = { kill: remove };
  try {
    const download = get({ alt: 'media' }, ['-o', 'image'], { cwd: dir, timeoutMs: DOWNLOAD_TIMEOUT_MS, children });
    // Added after the download's own handle, so a kill stops gws first.
    if (children) children.add(cleanup);
    try {
      await download;
    } catch (err) {
      throw failed('downloaded from', err);
    }
    const bytes = fs.readFileSync(path.join(dir, 'image'));
    if (!bytes.length) throw refuse('the file is empty');
    if (bytes.length > MAX_BYTES) throw refuse('the file is larger than 5 MB');
    if (!SIGNATURES[meta.mimeType](bytes)) throw refuse('the file content does not match its type');
    return { mediaType: meta.mimeType, data: bytes.toString('base64') };
  } finally {
    if (children) children.delete(cleanup);
    remove();
  }
}

module.exports = { fetchImage, MAX_BYTES, NAME_PREFIX };

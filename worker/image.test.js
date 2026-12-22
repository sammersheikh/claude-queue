'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { fetchImage, MAX_BYTES } = require('./image');

const ID = 'fileid_0123456789-abcdef';
const META = { name: 'claude-queue-image-1', mimeType: 'image/png', size: '9' };
const BYTES = {
  'image/png': Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00]),
  'image/jpeg': Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00]),
  'image/webp': Buffer.from('RIFF0000WEBPVP8 '),
  'image/gif': Buffer.from('GIF89a'),
};
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'image-test-'));
const leftovers = () => fs.readdirSync(root);

// Stands in for gws: answers the metadata call, then "downloads" into cwd.
function fakeGws({ meta = META, bytes = BYTES[meta.mimeType], metaError, downloadError } = {}) {
  const calls = [];
  const run = async (args, opts) => {
    const params = JSON.parse(args[args.indexOf('--params') + 1]);
    calls.push({ args, params, opts });
    if (params.alt !== 'media') {
      if (metaError) throw metaError;
      return meta;
    }
    fs.writeFileSync(path.join(opts.cwd, args[args.indexOf('-o') + 1]), bytes);
    if (downloadError) throw downloadError;
    return { status: 'success' };
  };
  return { run, calls };
}

const load = (gws, id = ID, extra = {}) => fetchImage(id, { run: gws.run, tmpRoot: root, ...extra });

test('returns the picture as base64 and removes the temp file', async () => {
  const gws = fakeGws();
  assert.deepEqual(await load(gws), { mediaType: 'image/png', data: BYTES['image/png'].toString('base64') });
  assert.equal(gws.calls[0].params.fileId, ID);
  assert.equal(gws.calls[0].params.fields, 'name,mimeType,size');
  const out = gws.calls[1].args[gws.calls[1].args.indexOf('-o') + 1];
  assert.ok(!path.isAbsolute(out), 'gws refuses an output path outside its working folder');
  assert.deepEqual(leftovers(), []);
});

test('an id of the wrong shape never reaches gws', async () => {
  const gws = fakeGws();
  for (const id of [null, '', 7, true, {}, 'short', '../../etc/passwd', 'a b'.repeat(10), 'x'.repeat(300)]) {
    await assert.rejects(load(gws, id), /not a valid file id/, String(id));
  }
  assert.equal(gws.calls.length, 0);
});

test('only a file named for this, of an image type and small enough, is downloaded', async () => {
  for (const [meta, why] of [
    [{ ...META, name: 'payroll.png' }, /name does not start with claude-queue-image-/],
    [{ ...META, name: undefined }, /name does not start/],
    [{ ...META, mimeType: 'application/pdf' }, /not a jpeg, png, webp or gif/],
    [{ ...META, mimeType: 'image/heic' }, /not a jpeg/],
    [{ ...META, size: String(MAX_BYTES + 1) }, /larger than 5 MB/],
    [{ ...META, size: undefined }, /larger than 5 MB/],
  ]) {
    const gws = fakeGws({ meta });
    await assert.rejects(load(gws), why);
    assert.equal(gws.calls.length, 1, 'no download');
  }
  await load(fakeGws({ meta: { ...META, size: String(MAX_BYTES) } }));
  for (const mimeType of ['image/jpeg', 'image/webp', 'image/gif']) {
    assert.equal((await load(fakeGws({ meta: { ...META, mimeType } }))).mediaType, mimeType);
  }
});

test('a download that is empty or too big is refused and removed', async () => {
  await assert.rejects(load(fakeGws({ bytes: Buffer.alloc(0) })), /empty/);
  await assert.rejects(load(fakeGws({ bytes: Buffer.alloc(MAX_BYTES + 1) })), /larger than 5 MB/);
  assert.deepEqual(leftovers(), []);
});

test('content that is not the claimed type is refused', async () => {
  for (const mimeType of Object.keys(BYTES)) {
    const gws = fakeGws({ meta: { ...META, mimeType }, bytes: Buffer.from('<html>not a picture</html>') });
    await assert.rejects(load(gws), /content does not match its type/);
  }
  await assert.rejects(load(fakeGws({ bytes: BYTES['image/jpeg'] })), /content does not match/);
  assert.deepEqual(leftovers(), []);
});

test('gws failures name no path or id, keep the cause, and leave nothing behind', async () => {
  const cause = new Error(`File not found: ${ID}. (/private/x)`);
  for (const gws of [fakeGws({ metaError: cause }), fakeGws({ downloadError: cause })]) {
    await assert.rejects(load(gws), (err) => {
      assert.match(err.message, /^the image could not be (looked up|downloaded)/);
      assert.ok(!err.message.includes(ID) && !err.message.includes('/'));
      assert.equal(err.cause, cause);
      return true;
    });
  }
  assert.deepEqual(leftovers(), []);
});

test('killing the row children removes the temp file at once', async () => {
  const children = new Set();
  const gws = fakeGws();
  let during;
  let started;
  const downloading = new Promise((r) => { started = r; });
  const run = (args, opts) => {
    if (!args.includes('-o')) return gws.run(args, opts);
    fs.writeFileSync(path.join(opts.cwd, 'image'), 'partial');
    return new Promise((resolve, reject) => {
      opts.children.add({ kill: () => reject(new Error('gws exited null')) });
      started();
    });
  };
  const done = fetchImage(ID, { run, tmpRoot: root, children });
  await downloading;
  during = leftovers().length;
  for (const child of children) child.kill('SIGKILL');
  assert.equal(during, 1);
  assert.deepEqual(leftovers(), []);
  await assert.rejects(done, /could not be downloaded/);
});

'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

// A fake gws that prints JSON with "é" split across two writes.
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gws-test-'));
const fake = path.join(dir, 'gws');
fs.writeFileSync(
  fake,
  `#!${process.execPath}\n` +
    "process.stdout.write(Buffer.from('{\"v\":\"caf'));\n" +
    'process.stdout.write(Buffer.from([0xc3]));\n' +
    "setTimeout(() => process.stdout.write(Buffer.concat([Buffer.from([0xa9]), Buffer.from('\"}')])), 50);\n",
);
fs.chmodSync(fake, 0o755);
process.env.GWS_BIN = fake;
const { runGws } = require('./gws');

test('keeps a multi-byte character split across chunks intact', async () => {
  const out = await runGws([]);
  assert.equal(out.v, 'café');
});

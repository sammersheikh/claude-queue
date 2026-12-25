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
    // Like the installed gws: a wrapper that spawnSyncs the thing doing the work.
    "if (process.argv[2] === 'slow') {\n" +
    "  require('child_process').spawnSync(process.execPath, ['-e',\n" +
    "    'setTimeout(() => require(\"fs\").writeFileSync(process.argv[1], \"x\"), 700)', process.argv[3]]);\n" +
    '  process.exit(0);\n' +
    '}\n' +
    "if (process.argv[2] === 'cwd') {\n" +
    '  process.stdout.write(JSON.stringify({ cwd: process.cwd() }));\n' +
    '  return;\n' +
    '}\n' +
    "if (process.argv[2] === 'banner') {\n" +
    "  process.stderr.write('Using keyring backend: keyring\\n' + (process.argv[3] ? 'error[auth]: ' + process.argv[3] + '\\n' : ''));\n" +
    '  process.exitCode = 2;\n' +
    '  return;\n' +
    '}\n' +
    "if (process.argv[2] === 'bad') {\n" +
    "  process.stdout.write(JSON.stringify({ error: { code: 400, message: 'no' } }));\n" +
    "  process.stderr.write('error[api]: no');\n" +
    '  process.exitCode = 1;\n' +
    '  return;\n' +
    '}\n' +
    "process.stdout.write(Buffer.from('{\"v\":\"caf'));\n" +
    'process.stdout.write(Buffer.from([0xc3]));\n' +
    "setTimeout(() => process.stdout.write(Buffer.concat([Buffer.from([0xa9]), Buffer.from('\"}')])), 50);\n",
);
fs.chmodSync(fake, 0o755);
process.env.GWS_BIN = fake;
const { runGws } = require('./gws');

test('a timeout kills the whole process group, so nothing lands later', async () => {
  const marker = path.join(dir, 'landed');
  await assert.rejects(runGws(['slow', marker], { timeoutMs: 300 }), /timed out/);
  await new Promise((r) => setTimeout(r, 900));
  assert.equal(fs.existsSync(marker), false);
});

test('an API failure carries its status code', async () => {
  await assert.rejects(runGws(['bad']), (err) => err.apiCode === 400 && /error\[api\]: no/.test(err.message));
});

test('keeps a multi-byte character split across chunks intact', async () => {
  const out = await runGws([]);
  assert.equal(out.v, 'café');
});

test('runs in the folder it is given', async () => {
  assert.equal((await runGws(['cwd'], { cwd: dir })).cwd, fs.realpathSync(dir));
});

test('a caller holding the children set can kill the whole group', async () => {
  const marker = path.join(dir, 'landed-after-kill');
  const children = new Set();
  const running = runGws(['slow', marker], { children });
  await new Promise((r) => setTimeout(r, 200));
  for (const child of children) child.kill('SIGKILL');
  await assert.rejects(running);
  assert.equal(children.size, 0);
  await new Promise((r) => setTimeout(r, 900));
  assert.equal(fs.existsSync(marker), false);
});

test('the keyring banner is not the error', async () => {
  await assert.rejects(runGws(['banner', 'No credentials provided']),
    { message: 'error[auth]: No credentials provided' });
  await assert.rejects(runGws(['banner']), { message: 'gws exited 2' });
});

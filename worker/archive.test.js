'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');
const { once } = require('events');
const { runArchive, columnLetter } = require('./archive');
const { lockHolder } = require('./lock');
const { fakeSheet, job, HEADER } = require('./testing/fakeSheet');

const daysAgo = (n) => new Date(Date.now() - n * 86400000).toISOString();
const old = (id, fields = {}) => job(id, { status: 'done', created_at: daysAgo(40), response: `r ${id}`, ...fields });
const run = (sheet, extra = {}) => runArchive({
  sheets: sheet.api, sheetId: 's', apply: true, log: () => {}, ...extra,
});
const ids = (rows) => rows.slice(1).map((r) => r[0]);

const queue = () => fakeSheet([
  old('a'), old('b', { status: 'error' }), old('c'),
  old('stop', { status: 'pending' }), old('d'), job('new', { status: 'done' }),
]);

test('dry run changes nothing', async () => {
  const sheet = queue();
  const summary = await run(sheet, { apply: false });
  assert.equal(summary.eligible, 3);
  assert.equal(summary.moved, 0);
  assert.equal(sheet.rows.length, 7);
  assert.equal(sheet.tabs.Archive, undefined);
});

test('moves only the unbroken run of old finished rows', async () => {
  const sheet = queue();
  const before = sheet.rows.slice(1, 4).map((r) => r.slice());
  assert.equal((await run(sheet)).moved, 3);
  assert.deepEqual(ids(sheet.rows), ['stop', 'd', 'new']);
  assert.deepEqual(sheet.tabs.Archive.rows, [HEADER, ...before]);
  assert.equal((await run(sheet)).moved, 0);
});

test('a row younger than the limit ends the run', async () => {
  const sheet = fakeSheet([old('a'), old('b', { created_at: daysAgo(29) }), old('c')]);
  await run(sheet);
  assert.deepEqual(ids(sheet.rows), ['b', 'c']);
});

test('the last row under the header is never deleted', async () => {
  const sheet = fakeSheet([old('a'), old('b')]);
  assert.equal((await run(sheet)).moved, 1);
  assert.deepEqual(ids(sheet.rows), ['b']);
});

test('large cells are appended in several calls', async () => {
  const big = 'é'.repeat(45000);
  const sheet = fakeSheet([old('a', { prompt: big }), old('b', { prompt: big }),
    old('c', { prompt: big }), old('d'), job('new')]);
  assert.equal((await run(sheet)).moved, 4);
  const appends = sheet.calls.filter((c) => c.op === 'append');
  assert.deepEqual(appends.map((c) => c.detail), ['a,b', 'c,d']);
});

test('a crash between chunks leaves the queue intact and re-running adds no copies', async () => {
  const big = 'x'.repeat(90000);
  const sheet = fakeSheet([old('a', { prompt: big }), old('b', { prompt: big }),
    old('c', { prompt: big }), job('new')]);
  sheet.fail('append', { match: (d) => d === 'c' });
  await assert.rejects(run(sheet), /append failed/);
  assert.deepEqual(ids(sheet.rows), ['a', 'b', 'c', 'new']);
  assert.equal((await run(sheet)).moved, 3);
  assert.deepEqual(ids(sheet.tabs.Archive.rows), ['a', 'b', 'c']);
  assert.deepEqual(ids(sheet.rows), ['new']);
});

test('a crash before the delete is finished by the next run without appending again', async () => {
  const sheet = queue();
  sheet.fail('delete');
  await assert.rejects(run(sheet));
  assert.equal(sheet.rows.length, 7);
  sheet.calls.length = 0;
  assert.equal((await run(sheet)).moved, 3);
  assert.equal(sheet.calls.filter((c) => c.op === 'append').length, 0);
  assert.deepEqual(ids(sheet.tabs.Archive.rows), ['a', 'b', 'c']);
});

test('nothing is deleted when the copy does not read back equal', async () => {
  const sheet = queue();
  sheet.hooks.onAppend = (row) => { row[4] = `${row[4]}!`; return row; };
  await assert.rejects(run(sheet), /did not read back/);
  assert.equal(sheet.rows.length, 7);
});

test('duplicate rows each need their own copy', async () => {
  const twin = old('a');
  const sheet = fakeSheet([twin.slice(), twin.slice(), job('new')]);
  sheet.tabs.Archive = { id: 2, rows: [HEADER.slice(), twin.slice()] };
  await run(sheet);
  assert.deepEqual(ids(sheet.tabs.Archive.rows), ['a', 'a']);
});

test('nothing is deleted when the queue rows changed meanwhile', async () => {
  const sheet = queue();
  sheet.hooks.onAppend = (row) => {
    if (row[0] === 'c') sheet.rows.splice(1, 1);
    return row;
  };
  await assert.rejects(run(sheet), /changed while archiving/);
  assert.equal(sheet.calls.filter((c) => c.op === 'delete').length, 0);
});

test('refuses an archive tab with another header', async () => {
  const sheet = queue();
  sheet.tabs.Archive = { id: 2, rows: [['something', 'else']] };
  await assert.rejects(run(sheet), /different header/);
  assert.equal(sheet.rows.length, 7);
});

test('a stop request leaves the queue untouched', async () => {
  const sheet = queue();
  await assert.rejects(run(sheet, { shouldStop: () => true }), /stopped/);
  assert.equal(sheet.rows.length, 7);
});

test('column letters', () => {
  assert.deepEqual([1, 12, 26, 27].map(columnLetter), ['A', 'L', 'Z', 'AA']);
});

async function holderWhen(t, ...argv) {
  const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)', ...argv]);
  t.after(() => child.kill('SIGKILL'));
  await once(child, 'spawn');
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'lock-')), '.worker.lock');
  fs.writeFileSync(file, String(child.pid));
  return { holder: lockHolder(file), pid: child.pid, file };
}

test('a live worker or archive run holds the lock', async (t) => {
  for (const script of ['worker.js', 'archive.js', './worker.js', path.join(__dirname, 'worker.js')]) {
    const { holder, pid } = await holderWhen(t, script);
    assert.equal(holder, pid, script);
  }
});

test('a reused pid does not hold the lock', async (t) => {
  assert.equal((await holderWhen(t)).holder, 0);
  assert.equal((await holderWhen(t, '/somewhere/else/worker.js')).holder, 0);
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'lock-')), '.worker.lock');
  assert.equal(lockHolder(file), 0); // no lock file
  for (const pid of ['1', '999999', 'junk']) { // pid 1: alive, not ours, kill() says EPERM
    fs.writeFileSync(file, pid);
    assert.equal(lockHolder(file), 0, pid);
  }
});

test('a capped run moves only that many rows', async () => {
  const sheet = queue();
  assert.equal((await run(sheet, { maxRows: 2 })).moved, 2);
  assert.deepEqual(ids(sheet.rows), ['c', 'stop', 'd', 'new']);
  assert.equal((await run(sheet)).moved, 1);
});

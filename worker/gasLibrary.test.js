'use strict';
// Runs gas-library/ClaudeQueue.gs against a fake SpreadsheetApp.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const SOURCE = fs.readFileSync(path.join(__dirname, '..', 'gas-library', 'ClaudeQueue.gs'), 'utf8');

function load() {
  const rows = [['id', 'prompt', 'status', 'created_at', 'response', 'completed_at',
    'claimed_by', 'model', 'error_message', 'tools', 'progress', 'context']];
  const hooks = { afterFind: null };
  let clock = 1000000;
  let uuid = 0;
  const range = (r, c, nr = 1, nc = 1) => ({
    getValues: () => Array.from({ length: nr }, (_, i) =>
      Array.from({ length: nc }, (_, j) => (rows[r - 1 + i] || [])[c - 1 + j] ?? '')),
    setValue: (v) => { rows[r - 1][c - 1] = v; },
    createTextFinder: (text) => {
      const finder = {
        matchEntireCell: () => finder,
        matchCase: () => finder,
        findNext: () => {
          for (let i = r - 1; i < r - 1 + nr; i++) {
            if (String((rows[i] || [])[c - 1]) === text) {
              const found = i + 1;
              if (hooks.afterFind) hooks.afterFind();
              return { getRow: () => found };
            }
          }
          return null;
        },
      };
      return finder;
    },
  });
  const sheet = {
    appendRow: (row) => rows.push(row.slice()),
    getLastRow: () => rows.length,
    getRange: range,
    getDataRange: () => { throw new Error('status() must not read the whole sheet'); },
  };
  class FakeDate extends Date {
    constructor(...a) { if (a.length) super(...a); else super(clock); }
    static now() { return clock; }
  }
  const sandbox = {
    Date: FakeDate,
    console,
    PropertiesService: { getScriptProperties: () => ({ getProperty: () => 'sheet' }) },
    SpreadsheetApp: { openById: () => ({ getSheetByName: () => sheet }), flush: () => {} },
    Utilities: {
      getUuid: () => `id-${++uuid}`,
      sleep: (ms) => { sleeps.push(ms); clock += ms; },
    },
  };
  const sleeps = [];
  vm.createContext(sandbox);
  const queue = vm.runInContext(`${SOURCE}\nClaudeQueue;`, sandbox);
  return { queue, rows, sleeps, hooks, now: () => clock };
}

test('status reads one row and keeps its shape', () => {
  const { queue, rows } = load();
  const id = queue.submit('hi');
  rows[1][2] = 'DONE';
  rows[1][4] = 'answer';
  assert.deepEqual({ ...queue.status(id) },
    { status: 'done', response: 'answer', error: '', progress: '', row: 2 });
  assert.deepEqual({ ...queue.status('nope') }, { status: 'missing' });
});

test('status retries once when the row moves between search and read', () => {
  const { queue, rows, hooks } = load();
  queue.submit('old');
  const id = queue.submit('new');
  let moved = false;
  hooks.afterFind = () => {
    if (!moved) { moved = true; rows.splice(1, 1); }
  };
  assert.equal(queue.status(id).row, 2);
});

test('poll waits one second between checks by default', () => {
  const { queue, sleeps } = load();
  const id = queue.submit('hi');
  assert.equal(queue.poll(id, { timeoutMs: 3000 }).status, 'timeout');
  assert.deepEqual(sleeps, [1000, 1000, 1000]);
});

test('expiresAt merges into context', () => {
  const { queue, rows } = load();
  queue.submit('a', { context: { isolated: true }, expiresAt: '2030-01-01T00:00:00.000Z' });
  queue.submit('b', { context: { noTools: true } });
  queue.submit('c');
  assert.deepEqual(JSON.parse(rows[1][11]), { isolated: true, expiresAt: '2030-01-01T00:00:00.000Z' });
  assert.equal(rows[2][11], '{"noTools":true}');
  assert.equal(rows[3][11], '');
  assert.throws(() => queue.submit('d', { context: 'text', expiresAt: '2030-01-01T00:00:00.000Z' }));
});

test('cancel only touches a still pending row', () => {
  const { queue, rows } = load();
  const id = queue.submit('hi');
  assert.equal(queue.cancel(id), true);
  assert.equal(rows[1][2], 'error');
  assert.equal(rows[1][8], 'cancelled by caller');
  assert.ok(rows[1][5]);
  const claimed = queue.submit('two');
  rows[2][2] = 'processing';
  assert.equal(queue.cancel(claimed), false);
  assert.equal(rows[2][2], 'processing');
  assert.equal(queue.cancel('nope'), false);
});

test('ask leaves a timed out job queued unless expireOnTimeout is set', () => {
  const { queue, rows, now } = load();
  assert.equal(queue.ask('a', { timeoutMs: 2000 }).status, 'timeout');
  assert.equal(rows[1][2], 'pending');
  assert.equal(rows[1][11], '');
  const before = now();
  assert.equal(queue.ask('b', { timeoutMs: 2000, expireOnTimeout: true }).status, 'timeout');
  assert.equal(rows[2][2], 'error');
  assert.equal(Date.parse(JSON.parse(rows[2][11]).expiresAt), before + 2000);
});

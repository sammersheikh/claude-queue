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
  const cached = new Map();
  let clock = 1000000;
  let uuid = 0;
  const range = (r, c, nr = 1, nc = 1) => ({
    // Like Apps Script: reads are cached for the execution until flush().
    getValues: () => {
      const key = [r, c, nr, nc].join();
      if (!cached.has(key)) {
        cached.set(key, Array.from({ length: nr }, (_, i) =>
          Array.from({ length: nc }, (_, j) => (rows[r - 1 + i] || [])[c - 1 + j] ?? '')));
      }
      return cached.get(key);
    },
    setValue: (v) => { rows[r - 1][c - 1] = v; },
  });
  const sheet = {
    appendRow: (row) => rows.push(row.slice()),
    getLastRow: () => rows.length,
    getRange: range,
    getDataRange: () => ({
      getValues: () => {
        if (!cached.has('all')) cached.set('all', rows.map((r) => r.slice()));
        return cached.get('all');
      },
    }),
  };
  class FakeDate extends Date {
    constructor(...a) { if (a.length) super(...a); else super(clock); }
    static now() { return clock; }
  }
  const sandbox = {
    Date: FakeDate,
    console,
    PropertiesService: { getScriptProperties: () => ({ getProperty: () => 'sheet' }) },
    SpreadsheetApp: { openById: () => ({ getSheetByName: () => sheet }), flush: () => cached.clear() },
    Utilities: {
      getUuid: () => `id-${++uuid}`,
      sleep: (ms) => { sleeps.push(ms); clock += ms; },
    },
  };
  const sleeps = [];
  vm.createContext(sandbox);
  const queue = vm.runInContext(`${SOURCE}\nClaudeQueue;`, sandbox);
  return { queue, rows, sleeps, sheet, now: () => clock };
}

test('status finds the row by id and keeps its shape', () => {
  const { queue, rows } = load();
  const id = queue.submit('hi');
  rows[1][2] = 'DONE';
  rows[1][4] = 'answer';
  assert.deepEqual({ ...queue.status(id) },
    { status: 'done', response: 'answer', error: '', progress: '', row: 2 });
  assert.deepEqual({ ...queue.status('nope') }, { status: 'missing' });
});

test('status loads column A and its own row, never the whole sheet', () => {
  const { queue, rows, sheet } = load();
  queue.submit('one');
  queue.submit('two');
  const id = queue.submit('three');
  rows[3][2] = 'done';
  rows[3][4] = 'answer';
  const reads = [];
  const getRange = sheet.getRange;
  sheet.getRange = (r, c, nr = 1, nc = 1) => { reads.push([r, c, nr, nc]); return getRange(r, c, nr, nc); };
  sheet.getDataRange = () => { throw new Error('read the whole sheet'); };
  assert.equal(queue.status(id).response, 'answer');
  assert.deepEqual(reads, [[1, 1, 4, 1], [4, 1, 1, 12]]);
});

test('status still finds a row that moved between finding and reading it', () => {
  const { queue, rows, sheet } = load();
  queue.submit('old');
  const id = queue.submit('mine');
  const getRange = sheet.getRange;
  sheet.getRange = (r, c, nr, nc) => {
    if (nc === 12 && rows.length === 3) rows.splice(1, 1); // the row above is archived
    return getRange(r, c, nr, nc);
  };
  assert.equal(queue.status(id).row, 2);
});

// The real getRange throws outside the grid, which shrinks when rows are archived and it has no spare rows.
function outsideGridThrows(sheet, rows, beforeRead) {
  const getRange = sheet.getRange;
  sheet.getRange = (r, c, nr = 1, nc = 1) => {
    beforeRead(nc);
    if (r + nr - 1 > rows.length) throw new Error('The coordinates of the range are outside the dimensions of the sheet.');
    return getRange(r, c, nr, nc);
  };
}

for (const [when, columns] of [['before its row is read', 12], ['before column A is read', 1]]) {
  test(`status does not throw when rows are archived ${when}`, () => {
    const { queue, rows, sheet } = load();
    queue.submit('old');
    queue.submit('older');
    const id = queue.submit('mine');
    outsideGridThrows(sheet, rows, (nc) => { if (nc === columns && rows.length === 4) rows.splice(1, 2); });
    assert.equal(queue.status(id).row, 2);
  });
}

test('status sees a result written after an earlier check in the same execution', () => {
  const { queue, rows } = load();
  const id = queue.submit('hi');
  assert.equal(queue.status(id).status, 'pending');
  rows[1][2] = 'done';
  rows[1][4] = 'answer';
  assert.equal(queue.status(id).response, 'answer');
  assert.equal(queue.cancel(id), false);
  assert.equal(rows[1][2], 'done');
});

test('poll waits one second between checks by default', () => {
  const { queue, sleeps } = load();
  const id = queue.submit('hi');
  sleeps.length = 0; // submit's own pause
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

test('submit adds its row again when another caller overwrote it', () => {
  const { queue, rows, sheet } = load();
  const append = sheet.appendRow;
  let calls = 0;
  sheet.appendRow = (row) => (++calls === 1 ? append(['other', 'x', 'pending']) : append(row));
  const id = queue.submit('hello');
  assert.equal(calls, 2);
  assert.equal(rows.filter((r) => r[0] === id).length, 1);
});

test('submit fails loudly when its row never lands', () => {
  const { queue, sheet } = load();
  sheet.appendRow = () => {};
  assert.throws(() => queue.submit('hello'), /queue sheet is busy/);
});

// status: what the row looked like just before it was overwritten.
function loseRow({ queue, rows, sheet }, status, opts) {
  const append = sheet.appendRow;
  let polls = 0;
  let appends = 0;
  sheet.appendRow = (row) => { appends++; append(row); };
  const id = queue.submit('hello', opts);
  const getRange = sheet.getRange;
  sheet.getRange = (r, c, nr, nc) => {
    if (r === 1 && c === 1 && nc === 1) {
      polls++;
      const mine = rows.find((x) => x[0] === id);
      if (polls === 1) mine[2] = status;
      if (polls === 2) mine.splice(0, 3, 'other', 'x', 'pending');
      if (polls === 5 && mine) mine[2] = 'done';
    }
    return getRange(r, c, nr, nc);
  };
  return { result: queue.poll(id, { timeoutMs: 20000 }), appends };
}

test('poll adds back a row that was overwritten while waiting', () => {
  const { result, appends } = loseRow(load(), 'pending', {});
  assert.equal(appends, 2);
  assert.equal(result.status, 'done');
});

test('poll does not add back a tools row that had started', () => {
  const { result, appends } = loseRow(load(), 'processing', { tools: 'Bash(x)' });
  assert.equal(appends, 1);
  assert.equal(result.status, 'timeout');
});

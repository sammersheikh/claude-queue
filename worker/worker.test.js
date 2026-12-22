'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { createWorker } = require('./worker');
const { fakeSheet, job } = require('./testing/fakeSheet');

const IDENTITY = [
  { kind: 'email', value: 'owner@example.com' },
  { kind: 'username', value: 'hostuser', word: true },
];
const OLD = () => new Date(Date.now() - 20 * 60000).toISOString();
const tick = () => new Promise((r) => setImmediate(r));

// Engine whose calls stay open until the test settles them.
function heldEngine() {
  const calls = [];
  return {
    calls,
    engine: {
      run(prompt, model, opts) {
        return new Promise((resolve, reject) => {
          calls.push({
            prompt, model, opts,
            done: (response = `answer to ${prompt}`) => resolve({ response, engine: 'claude' }),
            fail: reject,
          });
        });
      },
    },
  };
}

function scripted(...responses) {
  const calls = [];
  return {
    calls,
    engine: {
      async run(prompt, model, opts) {
        calls.push({ prompt, model, opts });
        const next = responses.length > 1 ? responses.shift() : responses[0];
        if (next instanceof Error) throw next;
        return { response: next, engine: 'claude' };
      },
    },
  };
}

function setup(rows, engine, extra = {}) {
  const sheet = fakeSheet(rows);
  const logs = [];
  const worker = createWorker({
    sheets: sheet.api,
    engine,
    identity: IDENTITY,
    log: (...a) => logs.push(a.join(' ')),
    sheetId: 'sheet',
    workerId: 'me-1',
    writeRetryMs: [1, 1],
    ...extra,
  });
  return { sheet, worker, logs };
}

test('polling reads the status column and then only the pending row', async () => {
  const { engine } = scripted('ok');
  const { sheet, worker } = setup([job('a', { status: 'done' }), job('b')], engine);
  await worker.tick();
  await worker.idle();
  sheet.calls.length = 0;
  await worker.tick();
  assert.deepEqual(sheet.calls.map((c) => c.detail), ['Queue!C2:C']);

  sheet.rows.push(job('c'));
  sheet.calls.length = 0;
  await worker.tick();
  await worker.idle();
  const reads = sheet.calls.filter((c) => c.op !== 'update').map((c) => c.detail);
  assert.deepEqual(reads, ['Queue!C2:C', 'Queue!A4:L4', 'Queue!A4']);
  assert.equal(sheet.row('c').status, 'done');
  assert.equal(sheet.row('c').response, 'ok');
});

test('runs up to the limit at once, oldest first, and keeps polling', async () => {
  const held = heldEngine();
  const { sheet, worker } = setup(['a', 'b', 'c', 'd'].map((id) => job(id)), held.engine);
  await worker.tick();
  await tick();
  assert.deepEqual(held.calls.map((c) => c.prompt), ['prompt a', 'prompt b', 'prompt c']);
  assert.equal(sheet.row('d').status, 'pending');

  await worker.tick(); // full: nothing to do
  assert.equal(held.calls.length, 3);

  held.calls[1].done();
  await tick(); await tick();
  assert.equal(sheet.row('b').status, 'done');
  await worker.tick();
  await tick();
  assert.equal(held.calls[3].prompt, 'prompt d');
  assert.equal(sheet.row('a').status, 'processing');
  held.calls.forEach((c) => c.done());
  await worker.idle();
});

test('tools rows leave one slot for plain rows', async () => {
  const held = heldEngine();
  const rows = [job('t1', { tools: 'Bash' }), job('t2', { tools: 'Bash' }),
    job('t3', { tools: 'Bash' }), job('t4', { tools: 'Bash' }), job('p1')];
  const { sheet, worker } = setup(rows, held.engine);
  await worker.tick();
  await tick();
  assert.deepEqual(held.calls.map((c) => c.prompt), ['prompt t1', 'prompt t2', 'prompt p1']);
  assert.equal(sheet.row('t3').status, 'pending');
  assert.equal(sheet.row('t3').claimed_by, '');
  // The skipped rows were classified with one call, never claimed.
  assert.equal(sheet.calls.filter((c) => c.op === 'batchGet' && c.detail.includes('!J')).length, 1);
  held.calls.forEach((c) => c.done());
  await worker.idle();
});

test('a single slot still runs tools rows', async () => {
  const { engine, calls } = scripted('ok');
  const { worker } = setup([job('t', { tools: 'Bash' })], engine, { maxConcurrent: 1 });
  await worker.tick();
  await worker.idle();
  assert.equal(calls.length, 1);
});

test('a row that moved before the write is found again by id', async () => {
  const held = heldEngine();
  const { sheet, worker } = setup([job('old', { status: 'done' }), job('a'), job('b')], held.engine);
  await worker.tick();
  await tick();
  sheet.rows.splice(1, 1); // someone deletes the old row while both run
  held.calls[0].done('for a');
  held.calls[1].done('for b');
  await worker.idle();
  assert.equal(sheet.row('a').response, 'for a');
  assert.equal(sheet.row('b').response, 'for b');
  assert.equal(sheet.row('a').status, 'done');
  assert.equal(sheet.row('b').status, 'done');
});

test('a row that disappeared gets no write', async () => {
  const held = heldEngine();
  const { sheet, worker, logs } = setup([job('a'), job('other', { status: 'done', response: 'keep' })], held.engine);
  await worker.tick();
  await tick();
  sheet.rows.splice(1, 1);
  held.calls[0].done('late');
  await worker.idle();
  assert.equal(sheet.row('other').response, 'keep');
  assert.equal(sheet.row('other').status, 'done');
  assert.ok(logs.some((l) => l.includes('is gone')));
});

test('a failed write of the answer is retried', async () => {
  const { engine } = scripted('ok');
  const { sheet, worker } = setup([job('a')], engine);
  sheet.fail('update', { match: (d) => d.includes('!E'), times: 2 });
  await worker.tick();
  await worker.idle();
  assert.equal(sheet.row('a').status, 'done');
});

test('a result that could not be written is recorded on a later poll', async () => {
  const { engine, calls } = scripted('ok');
  const { sheet, worker } = setup([job('a')], engine);
  sheet.fail('update', { match: (d) => /!(E|I)\d/.test(d), times: 6, message: 'offline' });
  await worker.tick();
  await worker.idle();
  assert.equal(sheet.row('a').status, 'processing');
  await worker.tick();
  assert.equal(sheet.row('a').status, 'error');
  assert.equal(sheet.row('a').error_message, 'offline');
  assert.equal(calls.length, 1);
});

test('a claim that cannot be confirmed is handed back and run later', async () => {
  const { engine, calls } = scripted('ok');
  const { sheet, worker } = setup([job('a')], engine);
  sheet.fail('get', { match: (d) => d === 'Queue!A2:L2' });
  await assert.rejects(worker.tick());
  assert.equal(sheet.row('a').status, 'processing');
  await worker.tick();
  await worker.idle();
  assert.equal(calls.length, 1);
  assert.equal(sheet.row('a').status, 'done');
});

test('rows left processing by a dead worker are failed after 15 minutes', async () => {
  const { engine, calls } = scripted('ok');
  const { sheet, worker } = setup([
    job('stale', { status: 'processing', claimed_by: 'dead-9', created_at: OLD() }),
    job('recent', { status: 'processing', claimed_by: 'dead-9' }),
    job('mine', { status: 'processing', claimed_by: 'me-1', created_at: OLD() }),
  ], engine);
  await worker.tick();
  assert.equal(sheet.row('stale').status, 'error');
  assert.equal(sheet.row('stale').error_message, 'worker restarted before this finished');
  assert.equal(sheet.row('recent').status, 'processing');
  assert.equal(sheet.row('mine').status, 'processing');
  assert.equal(calls.length, 0);
});

test('the stale check repeats, and its failure does not block pending rows', async () => {
  let clock = Date.now();
  const { engine } = scripted('ok');
  const { sheet, worker } = setup([job('a')], engine, { now: () => clock });
  sheet.fail('batchGet');
  await worker.tick();
  await worker.idle();
  assert.equal(sheet.row('a').status, 'done');
  sheet.rows.push(job('s', { status: 'processing', claimed_by: 'dead-9', created_at: OLD() }));
  clock += 6 * 60000;
  await worker.tick();
  assert.equal(sheet.row('s').status, 'error');
});

test('an expired row is failed without running', async () => {
  const { engine, calls } = scripted('ok');
  const { sheet, worker } = setup([
    job('late', { context: { expiresAt: new Date(Date.now() - 1000).toISOString() } }),
    job('fresh', { context: { expiresAt: new Date(Date.now() + 60000).toISOString() } }),
    job('plain', { context: { source: 'x' } }),
    job('junk', { context: { expiresAt: 'soon' } }),
  ], engine);
  await worker.tick();
  await worker.idle();
  await worker.tick();
  await worker.idle();
  assert.equal(sheet.row('late').status, 'error');
  assert.equal(sheet.row('late').error_message, 'expired before a worker picked it up');
  assert.equal(calls.length, 3);
});

test('a row cancelled during the claim stays cancelled', async () => {
  const { engine, calls } = scripted('ok');
  const { sheet, worker } = setup([job('a', { error_message: 'cancelled by caller' })], engine);
  await worker.tick();
  assert.equal(sheet.row('a').status, 'error');
  assert.equal(calls.length, 0);
});

test('noLocalFallback reaches the engine only when literally true', async () => {
  const { engine, calls } = scripted('ok');
  const { worker } = setup([job('a', { context: { noLocalFallback: true } }),
    job('b', { context: { noLocalFallback: 'yes' } })], engine);
  await worker.tick();
  await worker.idle();
  assert.deepEqual(calls.map((c) => c.opts.noLocalFallback), [true, false]);
});

const isolated = (id, fields = {}) => job(id, { context: { isolated: true }, ...fields });

test('an isolated answer with a host detail is retried once, then blocked', async () => {
  const { engine, calls } = scripted('Tested by OWNER@example.com');
  const { sheet, worker, logs } = setup([isolated('a')], engine);
  await worker.tick();
  await worker.idle();
  assert.equal(calls.length, 2);
  assert.equal(sheet.row('a').status, 'error');
  assert.equal(sheet.row('a').error_message, 'blocked: response contained host details');
  assert.equal(sheet.row('a').response, '');
  assert.ok(!logs.some((l) => l.toLowerCase().includes('owner@example.com')));
});

test('a clean retry is written', async () => {
  const { engine } = scripted('log in as hostuser', 'log in as the tester');
  const { sheet, worker } = setup([isolated('a')], engine);
  await worker.tick();
  await worker.idle();
  assert.equal(sheet.row('a').response, 'log in as the tester');
});

test('a detail already in the prompt, or a row without the flag, passes', async () => {
  const { engine, calls } = scripted('Reported by owner@example.com (hostuser)');
  const { sheet, worker } = setup([
    isolated('a', { prompt: 'Tester: Owner@Example.com, login HOSTUSER' }),
    job('b'),
  ], engine);
  await worker.tick();
  await worker.idle();
  assert.equal(calls.length, 2);
  assert.equal(sheet.row('a').status, 'done');
  assert.equal(sheet.row('b').status, 'done');
});

test('an isolated tools row is blocked without running again', async () => {
  const { engine, calls } = scripted('hostuser did it');
  const { sheet, worker } = setup([isolated('a', { tools: 'Bash' })], engine);
  await worker.tick();
  await worker.idle();
  assert.equal(calls.length, 1);
  assert.equal(sheet.row('a').status, 'error');
});

test('error and progress text of isolated rows carry no paths or emails', async () => {
  const engine = {
    async run(prompt, model, opts) {
      if (opts.onProgress) opts.onProgress('Running Bash: cat /Users/hostuser/notes.txt');
      throw new Error('ENOENT /Users/hostuser/.claude-work/x for owner@example.com');
    },
  };
  const { sheet, worker } = setup([isolated('a', { tools: 'Bash' })], engine);
  await worker.tick();
  await worker.idle();
  assert.equal(sheet.row('a').error_message, 'ENOENT <path> for <email>');
  assert.equal(sheet.row('a').progress, 'Running Bash: cat <path>');
});

test('shutdown waits for a job that finishes in time', async () => {
  const held = heldEngine();
  const { sheet, worker } = setup([job('a'), job('later')], held.engine, { maxConcurrent: 1 });
  await worker.tick();
  await tick();
  const stopped = worker.shutdown();
  setTimeout(() => held.calls[0].done(), 10);
  await stopped;
  assert.equal(sheet.row('a').status, 'done');
  await worker.tick();
  assert.equal(sheet.row('later').status, 'pending');
});

test('shutdown returns plain rows to pending and fails tools rows', async () => {
  const held = heldEngine();
  const killed = [];
  const { sheet, worker } = setup([job('plain'), job('tool', { tools: 'Bash' })], held.engine,
    { shutdownGraceMs: 20 });
  await worker.tick();
  await tick();
  for (const call of held.calls) {
    call.opts.children.add({
      kill: (signal) => {
        killed.push(signal);
        call.fail(new Error('claude exited with code null'));
      },
    });
  }
  await worker.shutdown();
  await tick();
  assert.deepEqual(killed, ['SIGKILL', 'SIGKILL']);
  assert.equal(sheet.row('plain').status, 'pending');
  assert.equal(sheet.row('plain').claimed_by, '');
  assert.equal(sheet.row('tool').status, 'error');
  assert.equal(sheet.row('tool').error_message, 'worker restarted before this finished');
});

test('a plain job interrupted while stopping goes back to pending', async () => {
  const held = heldEngine();
  const { sheet, worker } = setup([job('a')], held.engine);
  await worker.tick();
  await tick();
  const stopped = worker.shutdown();
  held.calls[0].fail(Object.assign(new Error('claude exited with code 130'), { interrupted: true }));
  await stopped;
  assert.equal(sheet.row('a').status, 'pending');
});

test('failed polls back off', async () => {
  const { engine } = scripted('ok');
  const { sheet, worker, logs } = setup([], engine, { pollIntervalMs: 2 });
  sheet.fail('get', { times: 3 });
  worker.start();
  await new Promise((r) => setTimeout(r, 80));
  await worker.shutdown();
  const waits = logs.filter((l) => l.startsWith('tick failed')).map((l) => l.match(/in (\d+)ms/)[1]);
  assert.deepEqual(waits, ['4', '8', '16']);
});

test('auto archive runs once a day, only when idle', async () => {
  let clock = Date.now();
  const runs = [];
  const held = heldEngine();
  const { sheet, worker } = setup([job('a')], held.engine, {
    autoArchive: true,
    now: () => clock,
    archive: async (opts) => { runs.push(opts.apply); return { moved: 0 }; },
  });
  await worker.tick();
  await tick();
  await worker.tick(); // nothing pending, but a job is in flight
  assert.equal(runs.length, 0);
  held.calls[0].done();
  await worker.idle();
  await worker.tick();
  await worker.tick();
  assert.deepEqual(runs, [true]);
  clock += 25 * 3600000;
  await worker.tick();
  assert.equal(runs.length, 2);
  assert.ok(sheet.row('a'));
});

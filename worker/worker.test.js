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

function failing(message) {
  return { engine: { async run() { throw new Error(message); } } };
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

test('a tools cell of only spaces counts as no tools', async () => {
  const seen = [];
  const engine = { async run(prompt, model, opts) { seen.push(opts.tools); return { response: 'ok', engine: 'claude' }; } };
  const { worker } = setup([job('a', { tools: '  ' })], engine);
  await worker.tick();
  await worker.idle();
  assert.deepEqual(seen, ['']);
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
    archive: async (opts) => { runs.push([opts.apply, opts.maxRows]); return { moved: 0 }; },
  });
  await worker.tick();
  await tick();
  await worker.tick(); // nothing pending, but a job is in flight
  assert.equal(runs.length, 0);
  held.calls[0].done();
  await worker.idle();
  await worker.tick();
  await worker.tick();
  assert.deepEqual(runs, [[true, 200]]);
  clock += 25 * 3600000;
  await worker.tick();
  assert.equal(runs.length, 2);
  assert.ok(sheet.row('a'));
});

// --- results that cannot be written yet ---

const writes = (d) => /!(E|I)\d/.test(d);

test('an answer is kept and written once the sheet is reachable again', async () => {
  const { engine, calls } = scripted('GOOD');
  const { sheet, worker } = setup([job('a')], engine);
  sheet.fail('update', { match: writes, times: 40, message: 'offline' });
  await worker.tick();
  await worker.idle();
  for (let i = 0; i < 30; i++) await worker.tick();
  assert.equal(sheet.row('a').status, 'processing');
  for (let i = 0; i < 12; i++) await worker.tick();
  assert.equal(sheet.row('a').status, 'done');
  assert.equal(sheet.row('a').response, 'GOOD');
  assert.equal(sheet.row('a').error_message, '');
  assert.equal(calls.length, 1);
});

test('an error that cannot be written is kept too', async () => {
  const { engine } = scripted(new Error('usage limit'));
  const { sheet, worker } = setup([job('a')], engine);
  sheet.fail('update', { match: writes, times: 30, message: 'offline' });
  await worker.tick();
  await worker.idle();
  for (let i = 0; i < 30; i++) await worker.tick();
  assert.equal(sheet.row('a').error_message, 'usage limit');
});

test('a done write that lands but reports failure never turns into an error', async () => {
  const { engine } = scripted('GOOD');
  const { sheet, worker } = setup([job('a')], engine);
  sheet.hooks.afterUpdate = (range) => { if (writes(range)) throw new Error('timed out'); };
  await worker.tick();
  await worker.idle();
  await worker.tick();
  assert.equal(sheet.row('a').status, 'done');
  assert.equal(sheet.row('a').response, 'GOOD');
  assert.equal(sheet.row('a').error_message, '');
  assert.ok(!sheet.calls.some((c) => c.op === 'update' && /!I\d/.test(c.detail)));
});

test('an answer the sheet refuses becomes an error at once', async () => {
  for (const refusal of [
    { message: 'Your input contains more than the maximum of 50000 characters in a single cell.' },
    { message: 'spawn E2BIG', code: 'E2BIG' },
    { message: 'error[api]: bad value', apiCode: 400 },
  ]) {
    const { engine } = scripted('huge');
    const { sheet, worker } = setup([job('a')], engine);
    sheet.fail('update', { match: (d) => d.includes('!E'), ...refusal });
    await worker.tick();
    await worker.idle();
    assert.equal(sheet.row('a').status, 'error');
    assert.equal(sheet.row('a').error_message, refusal.message);
    assert.equal(sheet.calls.filter((c) => c.op === 'update' && c.detail.includes('!E')).length, 1);
  }
});

test('an error text cut through an emoji is stored well formed', async () => {
  const { engine } = failing('x'.repeat(1999) + '\u{1F600}');
  const { sheet, worker } = setup([job('a')], engine);
  await worker.tick();
  await worker.idle();
  assert.equal(sheet.row('a').status, 'error');
  assert.ok(sheet.row('a').error_message.isWellFormed());
});

test('an error text the sheet refuses is replaced, not retried', async () => {
  const { engine } = failing('odd text');
  const { sheet, worker } = setup([job('a')], engine);
  sheet.fail('update', { match: (d) => d.includes('!I'), times: 1, message: 'error[api]: bad value', apiCode: 400 });
  await worker.tick();
  await worker.idle();
  assert.equal(sheet.row('a').status, 'error');
  assert.equal(sheet.row('a').error_message, 'failed; the error text could not be stored');
});

// --- rows this worker owns but is not running ---

test('a late release cannot start a running job twice', async () => {
  const held = heldEngine();
  const { sheet, worker } = setup([job('a', { tools: 'Bash' })], held.engine);
  await worker.tick();
  await tick();
  sheet.rows[1][2] = 'pending'; // a timed out release lands now
  sheet.rows[1][6] = '';
  await worker.tick();
  await tick();
  assert.equal(held.calls.length, 1);
  assert.equal(worker.jobs.size, 1);
  assert.equal(sheet.row('a').status, 'processing');
  held.calls[0].done();
  await worker.idle();
  assert.equal(sheet.row('a').status, 'done');
});

test('a late release cannot re-run a job whose answer is still waiting', async () => {
  const { engine, calls } = scripted('GOOD');
  const { sheet, worker } = setup([job('a')], engine);
  sheet.fail('update', { match: writes, times: 4, message: 'offline' });
  await worker.tick();
  await worker.idle();
  sheet.rows[1][2] = 'pending';
  sheet.rows[1][6] = '';
  await worker.tick(); // flush fails once more, then the row is claimed again
  await worker.tick();
  assert.equal(calls.length, 1);
  assert.equal(sheet.row('a').response, 'GOOD');
  assert.equal(sheet.row('a').status, 'done');
});

test('own rows with no job are settled on the second stale check', async () => {
  let clock = Date.now();
  const held = heldEngine();
  const mine = { status: 'processing', claimed_by: 'me-1' };
  const { sheet, worker } = setup([
    job('answered', { ...mine, response: 'r', completed_at: OLD() }),
    job('failed', { ...mine, error_message: 'boom', completed_at: OLD() }),
    job('lost', { ...mine, created_at: OLD() }),
    job('young', mine),
    job('running', { created_at: OLD() }),
  ], held.engine, { now: () => clock });
  await worker.tick();
  await tick();
  for (const id of ['answered', 'failed', 'lost', 'young']) assert.equal(sheet.row(id).status, 'processing');
  clock += 6 * 60000;
  await worker.tick();
  assert.equal(sheet.row('answered').status, 'done');
  assert.equal(sheet.row('failed').status, 'error');
  assert.equal(sheet.row('failed').error_message, 'boom');
  assert.equal(sheet.row('lost').status, 'error');
  assert.equal(sheet.row('lost').error_message, 'worker restarted before this finished');
  assert.equal(sheet.row('young').status, 'processing');
  assert.equal(sheet.row('running').status, 'processing');
  clock += 15 * 60000;
  await worker.tick();
  assert.equal(sheet.row('young').status, 'error');
  assert.equal(sheet.row('running').status, 'processing');
  held.calls[0].done();
  await worker.idle();
});

test('a failed claim is handed back however long the sheet is unreachable', async () => {
  const { engine, calls } = scripted('ok');
  const { sheet, worker } = setup([job('a')], engine);
  sheet.fail('get', { match: (d) => d === 'Queue!A2:L2', times: 1 });
  await assert.rejects(worker.tick());
  sheet.fail('get', { match: (d) => d === 'Queue!A2:L2', times: 12 });
  for (let i = 0; i < 12; i++) await worker.tick();
  assert.equal(sheet.row('a').status, 'processing');
  await worker.tick();
  await worker.idle();
  assert.equal(calls.length, 1);
  assert.equal(sheet.row('a').status, 'done');
});

test('no auto archive while a claim or a result is outstanding', async () => {
  for (const failure of [
    ['get', (d) => d === 'Queue!A2:L2'],
    ['update', writes],
  ]) {
    let runs = 0;
    const { engine } = scripted('ok');
    const { sheet, worker } = setup([job('a')], engine, {
      autoArchive: true,
      archive: async () => { runs++; return { moved: 0 }; },
    });
    sheet.fail(failure[0], { match: failure[1], times: 50 });
    await worker.tick().catch(() => {});
    await worker.idle();
    sheet.rows[1][2] = 'processing'; // nothing is pending
    await worker.tick();
    await worker.tick();
    assert.equal(runs, 0, failure[0]);
  }
});

// --- finished rows, quota ---

test('a row deleted by hand before the claim does not re-run the finished row below', async () => {
  const { engine, calls } = scripted('new answer');
  const { sheet, worker } = setup([
    job('deleted'),
    job('next', { status: 'done', response: 'first answer', completed_at: OLD() }),
  ], engine);
  sheet.hooks.afterGet = (range) => {
    if (range === 'Queue!C2:C' && sheet.rows[1][0] === 'deleted') sheet.rows.splice(1, 1);
  };
  await worker.tick();
  await worker.idle();
  assert.equal(calls.length, 0);
  assert.equal(sheet.row('next').status, 'done');
  assert.equal(sheet.row('next').response, 'first answer');
});

test('a pending row that already has completed_at gets its old status back', async () => {
  const { engine, calls } = scripted('new answer');
  const done = { completed_at: OLD() };
  const { sheet, worker } = setup([
    job('answered', { ...done, response: 'first answer' }),
    job('failed', { ...done, error_message: 'boom' }),
    job('empty', done),
  ], engine);
  await worker.tick();
  assert.equal(calls.length, 0);
  assert.equal(sheet.row('answered').status, 'done');
  assert.equal(sheet.row('answered').response, 'first answer');
  assert.equal(sheet.row('failed').status, 'error');
  assert.equal(sheet.row('empty').status, 'done');
});

test('waiting tools rows are classified once, not on every poll', async () => {
  const held = heldEngine();
  const tools = { tools: 'Bash' };
  const { sheet, worker } = setup([job('t1', tools), job('t2', tools), job('t3', tools)], held.engine);
  const peeks = () => sheet.calls.filter((c) => c.op === 'batchGet' && c.detail.includes('!J')).map((c) => c.detail);
  for (let i = 0; i < 5; i++) await worker.tick();
  assert.deepEqual(peeks(), ['Queue!J4']);
  sheet.rows.push(job('t4', tools));
  await worker.tick();
  await worker.tick();
  assert.deepEqual(peeks(), ['Queue!J4', 'Queue!J5']);
  held.calls[0].done();
  await tick(); await tick();
  await worker.tick(); // a slot is free: claimed without a peek
  await tick();
  assert.equal(held.calls.length, 3);
  held.calls.forEach((c) => c.done());
  await worker.idle();
});

test('progress is written at most every four seconds', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1000000 });
  const held = heldEngine();
  const { sheet, worker } = setup([job('t', { tools: 'Bash' })], held.engine);
  await worker.tick();
  const settle = async () => { for (let i = 0; i < 20; i++) await tick(); };
  const progressWrites = () => sheet.calls.filter((c) => c.op === 'update' && c.detail.includes('!K')).length;
  held.calls[0].opts.onProgress('one');
  await settle();
  held.calls[0].opts.onProgress('two');
  t.mock.timers.tick(3999);
  await settle();
  assert.equal(progressWrites(), 1);
  t.mock.timers.tick(1);
  await settle();
  assert.equal(progressWrites(), 2);
  held.calls[0].done();
  await worker.idle();
});

// --- rows with a picture ---

const PIC = { mediaType: 'image/png', data: 'QUJD' };
const pictured = (id, context = {}, fields = {}) =>
  job(id, { context: { imageFileId: `file-${id}`, ...context }, ...fields });

function pictures(result = async () => PIC) {
  const calls = [];
  return { calls, fetchImage: (fileId, opts) => { calls.push({ fileId, opts }); return result(fileId, opts); } };
}

test('a picture row fetches its image and runs without tools', async () => {
  const { engine, calls } = scripted('ok');
  const pics = pictures();
  const { sheet, worker } = setup([pictured('a'), job('plain')], engine, { fetchImage: pics.fetchImage });
  await worker.tick();
  await worker.idle();
  assert.deepEqual(pics.calls.map((c) => c.fileId), ['file-a']);
  const [a, plain] = ['prompt a', 'prompt plain'].map((p) => calls.find((c) => c.prompt === p));
  assert.equal(a.opts.image, PIC);
  assert.equal(a.opts.noTools, true);
  assert.equal(plain.opts.image, undefined);
  assert.equal(plain.opts.noTools, false);
  assert.equal(sheet.row('a').status, 'done');
});

test('a row never runs without the picture it names', async () => {
  const { engine, calls } = scripted('ok');
  const pics = pictures(async () => {
    throw Object.assign(new Error('the image could not be downloaded from Drive'),
      { cause: new Error('gws said no') });
  });
  const { sheet, worker, logs } = setup([pictured('a'), pictured('t', {}, { tools: 'Bash' })], engine,
    { fetchImage: pics.fetchImage });
  await worker.tick();
  await worker.idle();
  assert.equal(calls.length, 0);
  assert.equal(sheet.row('a').error_message, 'the image could not be downloaded from Drive');
  assert.equal(sheet.row('t').error_message, 'a row cannot have both tools and imageFileId');
  assert.deepEqual(pics.calls.map((c) => c.fileId), ['file-a']);
  assert.ok(logs.some((l) => l.includes('gws said no')), 'the cause reaches the log');
});

test('a bad imageFileId errors the row', async () => {
  const { engine, calls } = scripted('ok');
  const { sheet, worker } = setup([job('a', { context: { imageFileId: '' } })], engine);
  await worker.tick();
  await worker.idle();
  assert.equal(calls.length, 0);
  assert.equal(sheet.row('a').error_message, 'image not used: imageFileId is not a valid file id');
});

test('a slow download does not hold up other rows', async () => {
  const { engine, calls } = scripted('ok');
  let arrive;
  const pics = pictures(() => new Promise((r) => { arrive = r; }));
  const { sheet, worker } = setup([pictured('slow'), job('quick')], engine, { fetchImage: pics.fetchImage });
  await worker.tick();
  await tick(); await tick();
  assert.equal(sheet.row('quick').status, 'done');
  assert.equal(sheet.row('slow').status, 'processing');
  arrive(PIC);
  await worker.idle();
  assert.equal(sheet.row('slow').status, 'done');
  assert.equal(calls.length, 2);
});

test('an isolated picture row is retried once with the same download', async () => {
  const { engine, calls } = scripted('mail owner@example.com', 'clean');
  const pics = pictures();
  const { sheet, worker } = setup([pictured('a', { isolated: true })], engine, { fetchImage: pics.fetchImage });
  await worker.tick();
  await worker.idle();
  assert.equal(calls.length, 2);
  assert.equal(calls[1].opts.image, PIC);
  assert.equal(pics.calls.length, 1);
  assert.equal(sheet.row('a').response, 'clean');
});

test('shutdown during a download hands the row back and starts nothing', async () => {
  const { engine, calls } = scripted('ok');
  const killed = [];
  let arrive;
  const pics = pictures((fileId, { children }) => new Promise((r) => {
    arrive = r;
    children.add({ kill: (signal) => killed.push(signal) });
  }));
  const { sheet, worker } = setup([pictured('a')], engine, { fetchImage: pics.fetchImage, shutdownGraceMs: 20 });
  await worker.tick();
  await tick();
  await worker.shutdown();
  arrive(PIC);
  await tick(); await tick();
  assert.deepEqual(killed, ['SIGKILL']);
  assert.equal(calls.length, 0);
  assert.equal(sheet.row('a').status, 'pending');
  assert.equal(sheet.row('a').claimed_by, '');
});

test('an expired picture row is not downloaded', async () => {
  const { engine } = scripted('ok');
  const pics = pictures();
  const { sheet, worker } = setup([pictured('a', { expiresAt: new Date(Date.now() - 1000).toISOString() })],
    engine, { fetchImage: pics.fetchImage });
  await worker.tick();
  assert.equal(pics.calls.length, 0);
  assert.equal(sheet.row('a').status, 'error');
});

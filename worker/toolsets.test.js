'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('events');
const { PassThrough } = require('stream');
const fs = require('fs');
const os = require('os');
const path = require('path');

const { loadToolset } = require('./toolsets');
const { buildClaudeArgs, rowFlags } = require('./claudeArgs');
const { createToolsetStream, stepLabel } = require('./streamParser');
const { runToolset } = require('./toolsetRun');
const { createEngine } = require('./engine');
const { createWorker } = require('./worker');
const { fakeSheet, job } = require('./testing/fakeSheet');

const ENTRY = {
  command: 'node', args: ['/abs/server.js'], allow: ['query_records', 'find'],
  systemPrompt: 'Answer from the tools.', effort: 'low', timeoutSec: 60,
};
const TOOLSET = { name: 'my-app', ...ENTRY };
const IDENTITY = [{ kind: 'email', value: 'owner@example.com' }, { kind: 'username', value: 'hostuser', word: true }];
const CTX = { noTools: true, isolated: true, noLocalFallback: true, toolset: 'my-app' };
const OLD = () => new Date(Date.now() - 20 * 60000).toISOString();
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function toolsetsFile(content) {
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'cq-toolsets-')), 'toolsets.json');
  fs.writeFileSync(file, typeof content === 'string' ? content : JSON.stringify(content));
  return file;
}

// ---- host file ------------------------------------------------------------

test('loadToolset reads the host entry, and picks up edits on the next call', () => {
  const file = toolsetsFile({ 'my-app': ENTRY });
  assert.deepEqual(loadToolset('my-app', file), TOOLSET);
  fs.writeFileSync(file, JSON.stringify({ 'my-app': { command: 'node', allow: ['find'] } }));
  assert.deepEqual(loadToolset('my-app', file),
    { name: 'my-app', command: 'node', args: [], allow: ['find'], systemPrompt: '', effort: '', timeoutSec: 120 });
});

test('loadToolset refuses anything it cannot fully trust', () => {
  const file = toolsetsFile({
    a: { allow: ['x'] }, b: { command: 'node' }, c: { command: 'node', allow: [] },
    d: { command: 'node', allow: ['x y'] }, e: { command: 'node', allow: ['x'], args: [1] },
    f: { command: 'node', allow: ['x'], effort: 'huge' }, g: { command: 'node', allow: ['x'], timeoutSec: 0 },
  });
  for (const name of ['a', 'b', 'c', 'd', 'e', 'f', 'g', 'missing', 'constructor', '../x', 'A', '']) {
    assert.throws(() => loadToolset(name, file), /is not available/, name);
  }
  assert.throws(() => loadToolset('a', '/nonexistent/toolsets.json'), /missing or unreadable/);
  assert.throws(() => loadToolset('a', toolsetsFile('{not json')), /missing or unreadable/);
});

test('the example file is a valid toolset', () => {
  const t = loadToolset('my-app', path.join(__dirname, 'toolsets.example.json'));
  assert.deepEqual(t.allow, ['query_records', 'find']);
});

// ---- flags and args -------------------------------------------------------

test('rowFlags takes a toolset name only when it is well formed', () => {
  assert.equal(rowFlags('{"toolset":"my-app"}').toolset, 'my-app');
  for (const bad of ['"Bad Name"', '"../etc"', '7', '["a"]', JSON.stringify('x'.repeat(41))]) {
    const flags = rowFlags(`{"toolset":${bad}}`);
    assert.equal(flags.toolset, undefined, bad);
    assert.equal(flags.badToolset, true, bad);
  }
  assert.deepEqual(rowFlags('{"toolset":""}'), { noTools: false, isolated: false });
  assert.deepEqual(rowFlags('{"toolset":null}'), { noTools: false, isolated: false });
});

test('a toolset row gets only the toolset tools, never bypassPermissions', () => {
  assert.deepEqual(buildClaudeArgs('--hi', 'sonnet', { toolset: TOOLSET, noTools: true, isolated: true }), [
    '-p', '--model', 'sonnet',
    '--setting-sources', '',
    '--system-prompt', 'Answer from the tools.',
    '--tools', '',
    '--strict-mcp-config',
    '--mcp-config', '{"mcpServers":{"my-app":{"type":"stdio","command":"node","args":["/abs/server.js"]}}}',
    '--allowed-tools', 'mcp__my-app__query_records', 'mcp__my-app__find',
    '--output-format', 'stream-json', '--verbose', '--include-partial-messages',
    '--no-session-persistence',
    '--effort', 'low',
    '--', '--hi',
  ]);
  const plain = buildClaudeArgs('hi', '', { toolset: { ...TOOLSET, systemPrompt: '', effort: '' } });
  assert.match(plain[plain.indexOf('--system-prompt') + 1], /only the tools you were given/);
  assert.ok(!plain.includes('--effort') && !plain.includes('--permission-mode') && !plain.includes('--model'));
  assert.throws(() => buildClaudeArgs('hi', '', { toolset: TOOLSET, tools: 'Bash' }), /both/);
});

// ---- stream parsing -------------------------------------------------------

const ev = (event) => JSON.stringify({ type: 'stream_event', event, parent_tool_use_id: null });
const INIT = JSON.stringify({
  type: 'system', subtype: 'init', tools: ['mcp__my-app__query_records'],
  mcp_servers: [{ name: 'my-app', status: 'connected' }],
});
const START = ev({ type: 'message_start' });
const textDelta = (text) => ev({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text } });
const toolCall = (name, input) => {
  const json = JSON.stringify(input);
  return [
    ev({ type: 'content_block_start', index: 1, content_block: { type: 'tool_use', name, input: {} } }),
    ev({ type: 'content_block_delta', index: 1, delta: { type: 'input_json_delta', partial_json: json.slice(0, 5) } }),
    ev({ type: 'content_block_delta', index: 1, delta: { type: 'input_json_delta', partial_json: json.slice(5) } }),
    ev({ type: 'content_block_stop', index: 1 }),
  ];
};
const RESULT = (result, extra = {}) => JSON.stringify({ type: 'result', subtype: 'success', result, ...extra });

test('the stream keeps the current message text and the tool steps', () => {
  const handle = createToolsetStream('my-app');
  const feed = (lines) => lines.map(handle).filter(Boolean).pop();
  assert.deepEqual(feed([START, textDelta('let me '), textDelta('check')]).progress,
    { v: 1, steps: [], text: 'let me check' });

  const afterTool = feed(toolCall('mcp__my-app__query_records',
    { dataset: 'shipments', date_from: '2026-12-18', date_to: '2026-12-18' }));
  assert.deepEqual(afterTool.progress,
    { v: 1, steps: [{ tool: 'query_records', label: 'shipments, 2026-12-18' }], text: '' });

  const answer = feed([START, textDelta('Eight labels.')]);
  assert.equal(answer.progress.text, 'Eight labels.');
  assert.equal(answer.progress.steps.length, 1);
  assert.deepEqual(handle(RESULT('Eight labels.')), { kind: 'final', text: 'Eight labels.' });
});

test('the stream caps steps and text, and reports error results', () => {
  const handle = createToolsetStream('s');
  let last;
  for (let i = 0; i < 15; i++) for (const line of toolCall('mcp__s__find', { text: `t${i}` })) last = handle(line) || last;
  assert.equal(last.progress.steps.length, 12);
  assert.deepEqual(last.progress.steps[11], { tool: 'find', label: 't14' });
  handle(START);
  assert.equal(handle(textDelta('y'.repeat(20000))).progress.text.length, 12000);
  assert.equal(handle(textDelta('more')), null);
  assert.deepEqual(handle(RESULT('API Error: overloaded', { is_error: true })),
    { kind: 'error', message: 'API Error: overloaded' });
  assert.deepEqual(handle(JSON.stringify({ type: 'result', subtype: 'error_during_execution' })),
    { kind: 'error', message: 'error_during_execution' });
  assert.equal(handle('not json'), null);
});

test('step labels are short and readable', () => {
  assert.equal(stepLabel({ dataset: 'returns', filters: [{ field: 'tracking_state', op: 'eq', value: 'arrived' },
    { field: 'eta', op: 'is_empty' }], group_by: 'account' }), 'returns, tracking_state=arrived, eta is_empty, by account');
  assert.equal(stepLabel({ dataset: 'shipments', date_from: '2026-12-01' }), 'shipments, from 2026-12-01');
  assert.equal(stepLabel({ serial: 'ABC\n123' }), 'ABC 123');
  assert.equal(stepLabel(undefined), '');
  assert.equal(stepLabel({ text: 'x'.repeat(200) }).length, 80);
});

// ---- running the CLI ------------------------------------------------------

function fakeSpawn() {
  const spawned = [];
  const spawnFn = (cmd, args, opts) => {
    const child = new EventEmitter();
    child.stdout = new PassThrough();
    child.stderr = new PassThrough();
    child.killed = [];
    child.kill = (signal) => child.killed.push(signal);
    child.say = (...lines) => child.stdout.write(`${lines.join('\n')}\n`);
    spawned.push({ cmd, args, opts, child });
    return child;
  };
  return { spawned, spawnFn };
}

function startRun(toolset = TOOLSET, opts = {}, runOpts = {}) {
  const { spawned, spawnFn } = fakeSpawn();
  const children = new Set();
  const progress = [];
  const promise = runToolset('question', 'sonnet',
    { toolset, children, onProgress: (p) => progress.push(p), ...opts }, { spawnFn, ...runOpts });
  return { promise, progress, children, ...spawned[0] };
}

test('the answer comes back at the result event, before the process exits', async () => {
  const run = startRun(TOOLSET, {}, { exitGraceMs: 5 });
  assert.equal(run.cmd, 'claude');
  assert.match(run.opts.cwd, /claude-queue-isolated$/);
  run.child.say(INIT, START, textDelta('Hi'), RESULT(' Hi there. '));
  assert.equal(await run.promise, 'Hi there.');
  assert.equal(run.progress.at(-1).text, 'Hi');
  assert.equal(run.children.size, 1); // still alive: shutdown can reach it
  await sleep(20);
  assert.deepEqual(run.child.killed, ['SIGKILL']); // did not exit by itself
  run.child.emit('close', null, 'SIGKILL');
  assert.equal(run.children.size, 0);
});

test('a session with other tools, or without the tool server, is stopped', async () => {
  const init = (tools, status = 'connected') => JSON.stringify(
    { type: 'system', subtype: 'init', tools, mcp_servers: [{ name: 'my-app', status }] });
  const cases = [
    [init(['Bash', 'mcp__my-app__find']), /outside the toolset/],
    [init(['mcp__claude_ai_Gmail__search']), /outside the toolset/],
    [init([]), /did not start/],
    [init(['mcp__my-app__find'], 'failed'), /did not start/],
  ];
  for (const [line, message] of cases) {
    const run = startRun();
    run.child.say(line, START, textDelta('guess'), RESULT('guess'));
    await assert.rejects(run.promise, message);
    assert.deepEqual(run.child.killed, ['SIGKILL']);
    assert.equal(run.progress.length, 0);
    run.child.emit('close', 137, 'SIGKILL');
  }
  const noInit = startRun();
  noInit.child.say(RESULT('guess'));
  await assert.rejects(noInit.promise, /no session start/);
  noInit.child.emit('close', 0, null);
});

test('timeout, crash and interrupt reject', async () => {
  const slow = startRun({ ...TOOLSET, timeoutSec: 0.01 });
  await assert.rejects(slow.promise, /timed out after 10ms/);
  assert.deepEqual(slow.child.killed, ['SIGKILL']);
  slow.child.emit('close', null, 'SIGKILL');

  const crash = startRun();
  crash.child.say(INIT);
  crash.child.emit('close', 1, null);
  await assert.rejects(crash.promise, (e) => !e.interrupted);

  const stopped = startRun();
  stopped.child.emit('close', 143, null);
  await assert.rejects(stopped.promise, (e) => e.interrupted === true);

  const failed = startRun();
  failed.child.say(INIT, RESULT('API Error: 529', { is_error: true }));
  failed.child.emit('close', 0, null);
  await assert.rejects(failed.promise, /API Error: 529/);
});

test('a toolset row never falls back to the local model', async () => {
  const local = { isLocalModel: (m) => m === 'local', isAvailable: async () => true, generate: async () => 'local', baseUrl: () => 'x' };
  const calls = [];
  const engine = createEngine({
    localModel: local, log: () => {},
    claude: async (p, m, o) => { calls.push(o); throw new Error('claude is down'); },
  });
  await assert.rejects(engine.run('q', 'sonnet', { toolset: TOOLSET }), /^Error: claude is down$/);
  await assert.rejects(engine.run('q', 'local', { toolset: TOOLSET }), /cannot use a toolset/);
  await assert.rejects(engine.run('q', 'sonnet', { toolset: TOOLSET, tools: 'Bash' }), /both/);
  assert.equal(calls.length, 1);
});

// ---- the worker -----------------------------------------------------------

function heldEngine() {
  const calls = [];
  return {
    calls,
    engine: {
      run(prompt, model, opts) {
        return new Promise((resolve, reject) => calls.push({
          prompt, model, opts, fail: reject,
          done: (response = 'answer') => resolve({ response, engine: 'claude' }),
        }));
      },
    },
  };
}

function setup(rows, engine, extra = {}) {
  const sheet = fakeSheet(rows);
  const logs = [];
  const loaded = [];
  const worker = createWorker({
    sheets: sheet.api, engine, identity: IDENTITY, log: (...a) => logs.push(a.join(' ')),
    sheetId: 'sheet', workerId: 'me-1', writeRetryMs: [1, 1], streamIntervalMs: 40,
    loadToolset: (name) => { loaded.push(name); return TOOLSET; },
    ...extra,
  });
  return { sheet, worker, logs, loaded };
}

const kWrites = (sheet) => sheet.calls.filter((c) => c.op === 'update' && c.detail.startsWith('Queue!K'));
const snap = (text, steps = []) => ({ v: 1, steps, text });

test('a toolset row runs isolated with the loaded toolset and writes the answer', async () => {
  const held = heldEngine();
  const { sheet, worker, loaded, logs } = setup([job('a', { context: CTX, model: 'sonnet' })], held.engine);
  await worker.tick();
  await sleep(1);
  const { opts, model } = held.calls[0];
  assert.equal(model, 'sonnet');
  assert.deepEqual([opts.toolset, opts.isolated, opts.noLocalFallback, opts.tools], [TOOLSET, true, true, '']);
  held.calls[0].done('Eight labels.');
  await worker.idle();
  assert.deepEqual(loaded, ['my-app']);
  assert.equal(sheet.row('a').status, 'done');
  assert.equal(sheet.row('a').response, 'Eight labels.');
  assert.ok(logs.some((l) => l.includes('toolset=my-app')));
});

test('a toolset that cannot be loaded errors the row without running it', async () => {
  const held = heldEngine();
  const file = toolsetsFile({});
  const { sheet, worker } = setup([
    job('unknown', { context: CTX }),
    job('badname', { context: { ...CTX, toolset: '../x' } }),
    job('both', { context: CTX, tools: 'Bash' }),
  ], held.engine, { loadToolset: (n) => loadToolset(n, file), maxConcurrent: 5 });
  await worker.tick();
  await worker.idle();
  assert.equal(held.calls.length, 0);
  assert.match(sheet.row('unknown').error_message, /unknown toolset/);
  assert.match(sheet.row('badname').error_message, /invalid toolset name/);
  assert.match(sheet.row('both').error_message, /both a tools column and a toolset/);
  for (const id of ['unknown', 'badname', 'both']) assert.equal(sheet.row(id).status, 'error');
});

test('progress: first at once, then throttled to the latest, scrubbed, as JSON', async () => {
  const held = heldEngine();
  const { sheet, worker } = setup([job('a', { context: CTX })], held.engine, { streamIntervalMs: 60 });
  await worker.tick();
  await sleep(1);
  sheet.calls.length = 0;
  const { onProgress } = held.calls[0].opts;

  onProgress(snap('one'));
  await sleep(10);
  assert.deepEqual(JSON.parse(sheet.row('a').progress), snap('one'));
  assert.deepEqual(sheet.calls.map((c) => c.op), ['update']); // no extra read for the first write

  onProgress(snap('two'));
  onProgress(snap('mail owner@example.com or see /Users/hostuser/a.txt "q"',
    [{ tool: 'find', label: 'hostuser' }]));
  assert.equal(kWrites(sheet).length, 1); // inside the interval
  await sleep(100);
  assert.equal(kWrites(sheet).length, 2);
  assert.deepEqual(JSON.parse(sheet.row('a').progress),
    snap('mail <email> or see <path> "q"', [{ tool: 'find', label: '<redacted>' }]));
  held.calls[0].done();
  await worker.idle();
});

test('the answer is not held back by progress, and a late progress write only touches K', async () => {
  const held = heldEngine();
  const sheet = fakeSheet([job('a', { context: CTX })]);
  let releaseK;
  const real = sheet.api.valuesBatchUpdate;
  const api = {
    ...sheet.api,
    valuesBatchUpdate: async (id, data) => {
      if (data[0].range.startsWith('Queue!K')) await new Promise((r) => { releaseK = r; });
      return real(id, data);
    },
  };
  const { worker } = setup([], held.engine, { sheets: api });
  await worker.tick();
  await sleep(1);
  const { onProgress } = held.calls[0].opts;
  onProgress(snap('partial'));
  await sleep(10);
  onProgress(snap('never written'));
  held.calls[0].done('final');
  await worker.idle();
  assert.equal(sheet.row('a').status, 'done');
  assert.equal(sheet.row('a').response, 'final');
  releaseK();
  await sleep(100);
  assert.equal(sheet.row('a').status, 'done');
  assert.equal(sheet.row('a').response, 'final');
  assert.deepEqual(JSON.parse(sheet.row('a').progress), snap('partial'));
});

test('toolset answers get the output guard even without isolated in the row', async () => {
  let calls = 0;
  const engine = { async run(p, m, o) { calls++; assert.equal(o.isolated, true); return { response: 'I am owner@example.com', engine: 'claude' }; } };
  const { sheet, worker } = setup([job('a', { context: { toolset: 'my-app' } })], engine);
  await worker.tick();
  await worker.idle();
  assert.equal(calls, 2);
  assert.equal(sheet.row('a').status, 'error');
  assert.match(sheet.row('a').error_message, /blocked/);
});

test('toolset rows do not use tools slots and are handed back at shutdown', async () => {
  const held = heldEngine();
  const rows = [job('s1', { context: CTX }), job('s2', { context: CTX }), job('s3', { context: CTX })];
  const { sheet, worker } = setup(rows, held.engine, { shutdownGraceMs: 10 });
  await worker.tick();
  await sleep(1);
  assert.equal(held.calls.length, 3); // tools rows would be limited to two
  const killed = [];
  held.calls[0].opts.children.add({ kill: (s) => killed.push(s) });
  await worker.shutdown();
  assert.deepEqual(killed, ['SIGKILL']);
  for (const id of ['s1', 's2', 's3']) {
    assert.equal(sheet.row(id).status, 'pending');
    assert.equal(sheet.row(id).claimed_by, '');
  }
});

test('a toolset row left stuck by a dead worker is closed like a plain row', async () => {
  const { sheet, worker } = setup(
    [job('a', { status: 'processing', claimed_by: 'dead-9', created_at: OLD(), context: CTX })], heldEngine().engine);
  await worker.tick();
  assert.equal(sheet.row('a').status, 'error');
  assert.match(sheet.row('a').error_message, /worker restarted/);
});

test('a row without a toolset is run exactly as before', async () => {
  const held = heldEngine();
  const { sheet, worker, loaded } = setup([job('a', { context: { noTools: true } })], held.engine);
  await worker.tick();
  await sleep(1);
  const { opts } = held.calls[0];
  assert.deepEqual([opts.toolset, opts.isolated, opts.noTools, opts.onProgress], [undefined, false, true, undefined]);
  held.calls[0].done('ok');
  await worker.idle();
  assert.equal(sheet.row('a').response, 'ok');
  assert.deepEqual(loaded, []);
});

test('a row with both a toolset and a picture errors, and nothing is downloaded or run', async () => {
  let ran = 0;
  let fetched = 0;
  const engine = { run: async () => { ran++; return { response: 'x', engine: 'claude' }; } };
  const { sheet, worker } = setup([job('a', { context: { ...CTX, imageFileId: 'file-1' } })], engine, {
    fetchImage: async () => { fetched++; return { mediaType: 'image/png', data: '' }; },
  });
  await worker.tick();
  await worker.idle();
  assert.equal(sheet.row('a').status, 'error');
  assert.match(sheet.row('a').error_message, /both a toolset and imageFileId/);
  assert.deepEqual([ran, fetched], [0, 0]);
  assert.throws(() => buildClaudeArgs('q', '', { toolset: TOOLSET, image: true }), /both a toolset and an image/);
});

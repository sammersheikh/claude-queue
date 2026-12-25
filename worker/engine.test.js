'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('events');
const { createEngine, runClaude } = require('./engine');
const { ISOLATED_SYSTEM_PROMPT, findLeak, loadHostIdentity } = require('./guard');
const { describeCall } = require('./gws');

const localModel = (generate) => ({
  isLocalModel: (m) => m === 'local',
  isAvailable: async () => true,
  baseUrl: () => 'http://local',
  generate,
});
const failing = async () => { throw new Error('usage limit'); };
const build = (claude, generate) => createEngine({ localModel: localModel(generate), log: () => {}, claude });

test('claude failure falls back to the local model by default', async () => {
  const out = await build(failing, async () => 'local answer').run('p', '', {});
  assert.equal(out.response, 'local answer');
});

test('noLocalFallback keeps the claude error and never calls the local model', async () => {
  let used = 0;
  const engine = build(failing, async () => { used++; return 'x'; });
  await assert.rejects(engine.run('p', '', { noLocalFallback: true }), /^Error: usage limit$/);
  assert.equal(used, 0);
});

test('no fallback starts for a job that was given up on', async () => {
  let used = 0;
  const engine = build(failing, async () => { used++; return 'x'; });
  await assert.rejects(engine.run('p', '', { aborted: () => true }));
  assert.equal(used, 0);
});

test('the local model runs one prompt at a time', async () => {
  let running = 0;
  let most = 0;
  const engine = build(failing, async () => {
    most = Math.max(most, ++running);
    await new Promise((r) => setTimeout(r, 5));
    running--;
    return 'x';
  });
  await Promise.all([1, 2, 3].map((n) => engine.run(`${n}`, 'local', {})));
  assert.equal(most, 1);
});

function spawned(opts) {
  let seen;
  const spawnFn = (cmd, args, spawnOpts) => {
    seen = { cmd, args, spawnOpts };
    const child = new EventEmitter();
    child.stdout = Object.assign(new EventEmitter(), { setEncoding() {} });
    child.stderr = Object.assign(new EventEmitter(), { setEncoding() {} });
    child.kill = () => {};
    setImmediate(() => { child.stdout.emit('data', 'hi\n'); child.emit('close', 0, null); });
    return child;
  };
  const children = new Set();
  return runClaude('p', 'haiku', { ...opts, children }, { timeoutMs: 1000, spawnFn })
    .then((out) => ({ ...seen, out, children }));
}

test('an isolated run replaces the system prompt and runs from a neutral folder', async () => {
  for (const opts of [{ isolated: true }, { isolated: true, noTools: true }]) {
    const { args, spawnOpts, out, children } = await spawned(opts);
    assert.equal(args[args.indexOf('--system-prompt') + 1], ISOLATED_SYSTEM_PROMPT);
    assert.match(spawnOpts.cwd, /claude-queue-isolated$/);
    assert.ok(!/Users|var\/folders/.test(spawnOpts.cwd));
    assert.equal(out, 'hi');
    assert.equal(children.size, 0);
  }
});

test('a plain run has no tools and starts in the empty folder', async () => {
  const { args, spawnOpts } = await spawned({});
  assert.deepEqual(args.slice(args.indexOf('--no-session-persistence')),
    ['--no-session-persistence', '--tools', '', '--strict-mcp-config', '--', 'p']);
  assert.match(spawnOpts.cwd, /claude-queue-notools$/);
});

test('a fullSettings run keeps the host setup', async () => {
  const { args, spawnOpts } = await spawned({ fullSettings: true });
  assert.deepEqual(args, ['-p', '--model', 'haiku', '--', 'p']);
  assert.equal(spawnOpts.cwd, undefined);
});

test('host identity: email from env, username only as a whole word', () => {
  const identity = loadHostIdentity({ HOST_EMAIL: 'me@corp.test' }, 'sam', '/Users/sam');
  assert.equal(findLeak('a sample of same', '', identity), '');
  assert.equal(findLeak('ask Sam.', '', identity), 'username');
  assert.equal(findLeak('see /users/sam/x', '', identity), 'home dir');
  assert.equal(findLeak('mail ME@corp.test', '', identity), 'email');
  assert.equal(findLeak('mail me@corp.test', 'from me@corp.test', identity), '');
});

test('escaped forms of the email are still caught', () => {
  const identity = [{ kind: 'email', value: 'me@corp.test' }];
  for (const form of ['me\\@corp.test', 'mailto:me%40corp.test', 'me&#64;corp.test', 'me&#x40;corp\\.test',
    'me&commat;corp.test']) {
    assert.equal(findLeak(`write to ${form}`, '', identity), 'email', form);
    assert.equal(findLeak(`write to ${form}`, `from ${form}`, identity), '', form);
    assert.equal(findLeak(`write to ${form}`, 'from me@corp.test', identity), '', form);
  }
});

test('gws error text leaves out the request body', () => {
  assert.equal(describeCall(['values', 'update', '--params', '{}', '--json', '{"secret":1}']),
    'values update --params {}');
});

const PIC = { mediaType: 'image/png', data: 'QUJD' };

// A claude that reads stdin and prints the given stream-json lines.
function streamed(events, opts, code = 0) {
  let seen;
  let input = '';
  const spawnFn = (cmd, args, spawnOpts) => {
    seen = { args, spawnOpts };
    const child = new EventEmitter();
    child.stdout = Object.assign(new EventEmitter(), { setEncoding() {} });
    child.stderr = Object.assign(new EventEmitter(), { setEncoding() {} });
    child.stdin = Object.assign(new EventEmitter(), { end: (text) => { input += text; } });
    child.kill = () => {};
    setImmediate(() => {
      for (const e of events) child.stdout.emit('data', `${JSON.stringify(e)}\n`);
      child.emit('close', code, null);
    });
    return child;
  };
  const out = runClaude('read it', 'sonnet', opts, { timeoutMs: 1000, spawnFn });
  return out.then((text) => ({ ...seen, input, text }), (error) => ({ ...seen, input, error }));
}

const answer = (result, extra) => ({ type: 'result', subtype: 'success', result, ...extra });

test('an image run sends the picture on stdin and returns the result event', async () => {
  const { args, spawnOpts, input, text } = await streamed(
    [{ type: 'system' }, answer('12345\n')], { image: PIC, noTools: true });
  assert.equal(text, '12345');
  assert.ok(!args.includes('read it'));
  assert.equal(args[args.indexOf('--tools') + 1], '');
  assert.equal(spawnOpts.stdio[0], 'pipe');
  assert.match(spawnOpts.cwd, /claude-queue-notools$/);
  assert.equal(JSON.parse(input).message.content[0].source.data, 'QUJD');
  assert.equal(JSON.parse(input).message.content[1].text, 'read it');
});

test('an isolated image run keeps the neutral folder and system prompt', async () => {
  const { args, spawnOpts } = await streamed([answer('x')], { image: PIC, isolated: true });
  assert.equal(args[args.indexOf('--system-prompt') + 1], ISOLATED_SYSTEM_PROMPT);
  assert.match(spawnOpts.cwd, /claude-queue-isolated$/);
});

test('a failed image run reports what claude said', async () => {
  const { error } = await streamed([answer('usage limit reached', { is_error: true })], { image: PIC }, 1);
  assert.equal(error.message, 'claude exited with code 1: usage limit reached');
});

test('an image row never falls back to the local model', async () => {
  let used = 0;
  const engine = build(failing, async () => { used++; return 'x'; });
  await assert.rejects(engine.run('p', 'sonnet', { image: PIC }), /^Error: usage limit$/);
  assert.equal(used, 0);
});

test('a local model or a tools list cannot take an image', async () => {
  let used = 0;
  const count = async () => { used++; return 'x'; };
  const engine = build(count, count);
  await assert.rejects(engine.run('p', 'local', { image: PIC }), /cannot read images/);
  await assert.rejects(engine.run('p', '', { image: PIC, tools: 'Bash' }), /both tools and an image/);
  assert.equal(used, 0);
});

'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { PLAIN_STYLE_PROMPT, buildClaudeArgs, imageInput, rowFlags } = require('./claudeArgs');

test('plain row gets no tools, MCP servers or host settings, and saves nothing', () => {
  assert.deepStrictEqual(buildClaudeArgs('hi', 'haiku', {}),
    ['-p', '--model', 'haiku', '--setting-sources', '', '--append-system-prompt', PLAIN_STYLE_PROMPT,
      '--no-session-persistence', '--tools', '', '--strict-mcp-config', '--', 'hi']);
});

test('only a literal fullSettings gives a row without tools the host settings', () => {
  assert.deepStrictEqual(buildClaudeArgs('hi', 'haiku', { fullSettings: true }), ['-p', '--model', 'haiku', '--', 'hi']);
  assert.strictEqual(rowFlags('{"fullSettings":true}').fullSettings, true);
  for (const c of ['', 'not json', '{"fullSettings":"yes"}', '{"fullSettings":1}']) {
    assert.ok(!('fullSettings' in rowFlags(c)));
  }
});

test('fullSettings does not undo noTools, and an isolated row loads no settings', () => {
  assert.ok(buildClaudeArgs('hi', '', { noTools: true, fullSettings: true }).includes('--strict-mcp-config'));
  assert.ok(buildClaudeArgs('hi', '', { isolated: true, fullSettings: true }).includes('--setting-sources'));
});

test('noTools row also loads no host settings, prompt stays last', () => {
  assert.deepStrictEqual(buildClaudeArgs('hi', 'haiku', { noTools: true }),
    ['-p', '--model', 'haiku', '--setting-sources', '', '--append-system-prompt', PLAIN_STYLE_PROMPT,
      '--no-session-persistence', '--tools', '', '--strict-mcp-config', '--', 'hi']);
});

test('a tools allowlist wins over noTools', () => {
  const a = buildClaudeArgs('hi', '', { tools: 'Bash(ls:*)', noTools: true });
  assert.ok(a.includes('--allowed-tools'));
  assert.ok(!a.includes('--strict-mcp-config'));
  assert.strictEqual(a[a.length - 1], 'hi');
});

test('a prompt that starts with a dash comes after --, so it is not read as an option', () => {
  for (const prompt of ['- summarize this list', '--- heading', '--help']) {
    for (const opts of [{}, { noTools: true }, { isolated: true }, { tools: 'Bash(ls:*)' }]) {
      assert.deepStrictEqual(buildClaudeArgs(prompt, 'haiku', opts).slice(-2), ['--', prompt]);
    }
  }
});

test('rowFlags reads only a literal true', () => {
  assert.deepStrictEqual(rowFlags('{"noTools":true,"source":"rt-help-chat"}'), { noTools: true, isolated: false });
  assert.deepStrictEqual(rowFlags('{"noTools":"yes"}'), { noTools: false, isolated: false });
  assert.deepStrictEqual(rowFlags('{"noTools":true,"isolated":true}'), { noTools: true, isolated: true });
  assert.deepStrictEqual(rowFlags('{"isolated":"yes"}'), { noTools: false, isolated: false });
  assert.deepStrictEqual(rowFlags(''), { noTools: false, isolated: false });
  assert.deepStrictEqual(rowFlags('not json'), { noTools: false, isolated: false });
});

test('isolated row loads no setting sources, prompt stays last', () => {
  assert.deepStrictEqual(buildClaudeArgs('hi', 'sonnet', { noTools: true, isolated: true }),
    ['-p', '--model', 'sonnet', '--setting-sources', '', '--no-session-persistence', '--tools', '', '--strict-mcp-config', '--', 'hi']);
  const t = buildClaudeArgs('hi', '', { tools: 'Bash(ls:*)', isolated: true });
  assert.ok(t.includes('--setting-sources'));
  assert.strictEqual(t[t.length - 1], 'hi');
});

test('an image row has no tools and takes its prompt on stdin', () => {
  const stream = ['--input-format', 'stream-json', '--output-format', 'stream-json', '--verbose'];
  assert.deepStrictEqual(buildClaudeArgs('hi', 'sonnet', { image: {} }),
    ['-p', '--model', 'sonnet', '--setting-sources', '', '--append-system-prompt', PLAIN_STYLE_PROMPT,
      '--no-session-persistence', '--tools', '', '--strict-mcp-config', ...stream]);
  assert.deepStrictEqual(
    buildClaudeArgs('hi', 'sonnet', { image: {}, isolated: true, systemPrompt: 'S', tools: 'Bash' }),
    ['-p', '--model', 'sonnet', '--setting-sources', '', '--system-prompt', 'S',
      '--no-session-persistence', '--tools', '', '--strict-mcp-config', ...stream]);
});

test('the stdin line carries the picture, then the prompt', () => {
  const line = imageInput('what is this', { mediaType: 'image/png', data: 'QUJD' });
  assert.ok(line.endsWith('\n') && !line.slice(0, -1).includes('\n'));
  assert.deepStrictEqual(JSON.parse(line), {
    type: 'user',
    message: {
      role: 'user',
      content: [
        { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'QUJD' } },
        { type: 'text', text: 'what is this' },
      ],
    },
  });
});

test('rowFlags passes imageFileId through whenever the key is there', () => {
  assert.deepStrictEqual(rowFlags('{"imageFileId":"abc"}'),
    { noTools: false, isolated: false, imageFileId: 'abc' });
  // A bad value is kept, so the row errors instead of running without a picture.
  assert.strictEqual(rowFlags('{"imageFileId":null}').imageFileId, null);
  assert.strictEqual(rowFlags('{"imageFileId":""}').imageFileId, '');
  assert.ok(!('imageFileId' in rowFlags('{"noTools":true}')));
});

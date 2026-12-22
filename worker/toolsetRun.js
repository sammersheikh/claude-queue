'use strict';
// Runs one toolset row: `claude -p` as an agent whose only tools are the
// toolset's MCP tools, with partial messages streamed back as progress.
const { spawn } = require('child_process');
const { buildClaudeArgs } = require('./claudeArgs');
const { createToolsetStream } = require('./streamParser');
const { claudeExitMessage } = require('./engineErrors');
const { isolatedDir } = require('./guard');

// Time the CLI gets to shut itself and its MCP server down after answering.
const EXIT_GRACE_MS = 5000;

// Why the session described by the init event must not be allowed to go on, or
// ''. Checked at run time so a CLI change that brought a built-in tool back, or
// a tool server that did not start, fails the row instead of answering anyway.
function initProblem(init, name) {
  const prefix = `mcp__${name}__`;
  if (init.tools.some((tool) => !String(tool).startsWith(prefix))) {
    return 'the session offered tools outside the toolset';
  }
  if (!init.tools.length || init.servers.some((s) => s.name === name && s.status === 'failed')) {
    return 'the tool server did not start';
  }
  return '';
}

// opts: toolset (loaded host entry), onProgress(snapshot), children (Set that
// holds the live process so shutdown can kill it).
function runToolset(prompt, model, opts, { spawnFn = spawn, exitGraceMs = EXIT_GRACE_MS } = {}) {
  const toolset = opts.toolset;
  return new Promise((resolve, reject) => {
    const args = buildClaudeArgs(prompt, model, { toolset, tools: opts.tools });
    const child = spawnFn('claude', args, { stdio: ['ignore', 'pipe', 'pipe'], cwd: isolatedDir() });
    if (opts.children) opts.children.add(child);
    const handle = createToolsetStream(toolset.name);
    const timeoutMs = toolset.timeoutSec * 1000;
    let buffer = '';
    let stderr = '';
    let verified = false;
    let streamError = '';
    let settled = false;
    let exitTimer = null;

    const timer = setTimeout(() => {
      fail(new Error(`claude timed out after ${timeoutMs}ms`));
      child.kill('SIGKILL');
    }, timeoutMs);

    function fail(err) {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(err);
    }

    // The answer is complete at the result event. Waiting for the process to
    // exit would only delay the row, and the tools are read-only.
    function answer(text) {
      if (settled) return;
      if (!verified) {
        fail(new Error('claude gave no session start event'));
      } else {
        settled = true;
        clearTimeout(timer);
        resolve(text.trim());
      }
      exitTimer = setTimeout(() => child.kill('SIGKILL'), exitGraceMs);
    }

    function handleLine(line) {
      const evt = handle(line);
      if (!evt || settled) return;
      if (evt.kind === 'init') {
        const problem = initProblem(evt, toolset.name);
        if (!problem) {
          verified = true;
          return;
        }
        fail(new Error(problem));
        child.kill('SIGKILL');
      } else if (evt.kind === 'progress') {
        if (verified && opts.onProgress) opts.onProgress(evt.progress);
      } else if (evt.kind === 'final') {
        answer(evt.text);
      } else if (evt.kind === 'error') {
        streamError = evt.message;
      }
    }

    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (chunk) => {
      buffer += chunk;
      let end;
      while ((end = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0, end);
        buffer = buffer.slice(end + 1);
        handleLine(line);
      }
    });
    child.stderr.on('data', (d) => (stderr += d));

    const finished = () => {
      clearTimeout(timer);
      clearTimeout(exitTimer);
      if (opts.children) opts.children.delete(child);
    };

    child.on('error', (err) => {
      finished();
      fail(err);
    });

    child.on('close', (code, signal) => {
      if (buffer.trim()) handleLine(buffer.trim());
      finished();
      if (settled) return;
      const err = new Error(code !== 0
        ? claudeExitMessage(code, stderr, buffer, streamError)
        : streamError || 'claude stream ended without result event');
      // Lets shutdown tell "we were interrupted" from a real failure.
      if (signal || code === 130 || code === 143) err.interrupted = true;
      fail(err);
    });
  });
}

module.exports = { runToolset };

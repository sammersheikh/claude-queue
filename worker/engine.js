'use strict';
// Runs one prompt: `claude -p`, or the local model, with the fallback policy.
const { spawn } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { parseEvent } = require('./streamParser');
const { claudeExitMessage, combinedFailure } = require('./engineErrors');
const { buildClaudeArgs, imageInput } = require('./claudeArgs');
const { ISOLATED_SYSTEM_PROMPT, isolatedDir } = require('./guard');
const { runToolset } = require('./toolsetRun');

function noToolsDir() {
  const dir = path.join(os.tmpdir(), 'claude-queue-notools');
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

// opts: tools, noTools, isolated, image ({ mediaType, data }), onProgress(text),
// children (Set that holds the live process so shutdown can kill it).
function runClaude(prompt, model, opts, { timeoutMs, spawnFn = spawn }) {
  const tools = opts.tools || '';
  const image = opts.image;
  const streamed = !!(tools || image); // stdout is stream-json, not the answer

  return new Promise((resolve, reject) => {
    const args = buildClaudeArgs(prompt, model, {
      tools,
      noTools: opts.noTools,
      isolated: opts.isolated,
      fullSettings: opts.fullSettings,
      image,
      systemPrompt: opts.isolated ? ISOLATED_SYSTEM_PROMPT : '',
    });
    // A tool-less row also runs from an empty folder, so even a CLI change that
    // re-enabled a tool would find nothing to read. An isolated row always runs
    // from a folder whose path names nobody.
    const spawnOpts = { stdio: [image ? 'pipe' : 'ignore', 'pipe', 'pipe'] };
    if (opts.isolated) spawnOpts.cwd = isolatedDir();
    else if (!tools && (opts.noTools || image || !opts.fullSettings)) spawnOpts.cwd = noToolsDir();

    const child = spawnFn('claude', args, spawnOpts);
    if (opts.children) opts.children.add(child);
    let stdoutBuf = '';
    let stderr = '';
    let finalText = '';
    let sawFinal = false;
    let streamError = null;
    let killed = false;

    const timer = setTimeout(() => {
      killed = true;
      child.kill('SIGKILL');
    }, timeoutMs);

    function handleLine(line) {
      const evt = parseEvent(line);
      if (!evt) return;
      if (evt.kind === 'progress') {
        if (opts.onProgress) opts.onProgress(evt.message);
      } else if (evt.kind === 'final') {
        finalText = evt.text;
        sawFinal = true;
      } else if (evt.kind === 'error') {
        streamError = evt.message;
      }
    }

    // Decode as UTF-8 across chunks: d.toString() per chunk garbled any
    // multi-byte character (accents, curly quotes, CJK) split between reads.
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (chunk) => {
      stdoutBuf += chunk;
      if (!streamed) return; // plain mode: stdout is the answer
      let idx;
      while ((idx = stdoutBuf.indexOf('\n')) >= 0) {
        const line = stdoutBuf.slice(0, idx);
        stdoutBuf = stdoutBuf.slice(idx + 1);
        handleLine(line);
      }
    });
    child.stderr.on('data', (d) => (stderr += d));
    if (image) {
      child.stdin.on('error', () => {}); // claude gone early: 'close' reports why
      child.stdin.end(imageInput(prompt, image));
    }

    const finished = () => {
      clearTimeout(timer);
      if (opts.children) opts.children.delete(child);
    };

    child.on('error', (err) => {
      finished();
      reject(err);
    });

    child.on('close', (code, signal) => {
      finished();
      // Flush any remaining buffered line of a stream.
      if (streamed && stdoutBuf.trim()) handleLine(stdoutBuf.trim());

      const fail = (err) => {
        // Lets shutdown tell "we were interrupted" from a real failure.
        if (signal || code === 130 || code === 143) err.interrupted = true;
        reject(err);
      };
      if (killed) return reject(new Error(`claude timed out after ${timeoutMs}ms`));
      // A picture row has no other place to report an API error than its result.
      const reported = image ? streamError || finalText : tools ? streamError : '';
      if (code !== 0) return fail(new Error(claudeExitMessage(code, stderr, stdoutBuf, reported)));

      if (streamed) {
        if (streamError) return reject(new Error(streamError));
        if (sawFinal) return resolve(finalText.trim());
        // stream-json ended without a result event, treat as error.
        return reject(new Error('claude stream ended without result event'));
      }
      resolve(stdoutBuf.trim());
    });
  });
}

function createEngine({
  localModel,
  log,
  timeoutMs = 300000,
  fallbackFromClaude = true,
  fallbackToClaude = true,
  claude = (prompt, model, opts) => (opts.toolset
    ? runToolset(prompt, model, opts)
    : runClaude(prompt, model, opts, { timeoutMs })),
}) {
  // The local server handles one prompt at a time, whatever the concurrency.
  let localQueue = Promise.resolve();

  function runLocal(prompt, opts) {
    const next = localQueue.then(async () => {
      if (opts.aborted && opts.aborted()) throw new Error('worker is shutting down');
      if (!(await localModel.isAvailable())) {
        throw new Error(`local model server not reachable at ${localModel.baseUrl()}`);
      }
      return localModel.generate(prompt, {
        systemPrompt: opts.isolated ? ISOLATED_SYSTEM_PROMPT : undefined,
      });
    });
    localQueue = next.catch(() => {});
    return next;
  }

  // Returns { response, engine } where engine is the one that answered.
  // opts adds noLocalFallback and aborted(err), which stops a fallback from
  // starting once the job has been given up on.
  async function run(prompt, model, opts) {
    const wantedLocal = localModel.isLocalModel(model);
    const tools = opts.tools || '';

    // Toolset rows are claude only, with no fallback: an answer made without
    // the tools would be a guess.
    if (opts.toolset) {
      if (opts.image) throw new Error('a row cannot have both a toolset and an image');
      if (tools) throw new Error('a row cannot have both a tools column and a toolset');
      if (wantedLocal) {
        throw new Error(`model "${model}" routes to the local server, which cannot use a toolset`);
      }
      return { response: await claude(prompt, model, opts), engine: 'claude' };
    }

    // A picture row is claude only, with no tools: the local model cannot see.
    if (opts.image && tools) throw new Error('a row cannot have both tools and an image');
    if (opts.image && wantedLocal) {
      throw new Error(
        `model "${model}" routes to the local server, which cannot read images; use a claude model`
      );
    }

    // Tool-use rows stay on claude: the local server has no tool loop here, and
    // silently dropping an allowlist would be worse than not running the row.
    if (wantedLocal && tools) {
      throw new Error(
        `model "${model}" routes to the local server, which does not support the tools column; ` +
        'use a claude model for tool-use rows'
      );
    }

    if (wantedLocal) {
      try {
        return { response: await runLocal(prompt, opts), engine: 'local' };
      } catch (localErr) {
        if (!fallbackToClaude || (opts.aborted && opts.aborted(localErr))) throw localErr;
        log(`local model failed (${localErr.message}); falling back to claude`);
        try {
          const response = await claude(prompt, '', { ...opts, tools: '' });
          return { response, engine: 'claude (local fallback)' };
        } catch (claudeErr) {
          throw combinedFailure('local', localErr, 'claude', claudeErr);
        }
      }
    }

    try {
      return { response: await claude(prompt, model, opts), engine: 'claude' };
    } catch (claudeErr) {
      if (!fallbackFromClaude || opts.noLocalFallback || opts.image) throw claudeErr;
      if (tools) throw claudeErr; // local cannot honour the tools allowlist
      if (opts.aborted && opts.aborted(claudeErr)) throw claudeErr;
      log(`claude failed (${claudeErr.message}); falling back to local model`);
      try {
        return { response: await runLocal(prompt, opts), engine: 'local (claude fallback)' };
      } catch (localErr) {
        throw combinedFailure('claude', claudeErr, 'local', localErr);
      }
    }
  }

  return { run };
}

module.exports = { createEngine, runClaude };

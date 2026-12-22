'use strict';

if (require.main === module) require('dotenv').config();
const os = require('os');
const gws = require('./gws');
const localModel = require('./localModel');
const { createEngine } = require('./engine');
const { rowFlags } = require('./claudeArgs');
const guard = require('./guard');
const lock = require('./lock');
const { runArchive } = require('./archive');

// Column layout (0-indexed reads, A1-letters for writes):
// A id | B prompt | C status | D created_at | E response
// F completed_at | G claimed_by | H model | I error_message
// J tools | K progress | L context
const COL = {
  id: 0, prompt: 1, status: 2, created: 3, response: 4,
  completed: 5, claimed: 6, model: 7, error: 8,
  tools: 9, progress: 10, context: 11,
};

const MAX_BACKOFF_MS = 30000;
const MAX_ERROR_CHARS = 2000;
const STALE_MESSAGE = 'worker restarted before this finished';
const EXPIRED_MESSAGE = 'expired before a worker picked it up';
const BLOCKED_MESSAGE = 'blocked: response contained host details';
const CANCELLED_MESSAGE = 'cancelled by caller'; // written by ClaudeQueue.cancel

function log(...args) {
  console.log(new Date().toISOString(), ...args);
}

const delay = (ms) => new Promise((r) => setTimeout(r, ms));

// Wait for a promise, but no longer than ms.
function within(promise, ms) {
  let timer;
  return Promise.race([
    promise,
    new Promise((r) => { timer = setTimeout(r, ms); }),
  ]).finally(() => clearTimeout(timer));
}

/**
 * sheets:   the gws.js functions (or a fake)
 * engine:   { run(prompt, model, opts) -> { response, engine } }
 * identity: host identifiers for isolated rows (guard.loadHostIdentity)
 */
function createWorker({
  sheets,
  engine,
  identity = [],
  log: say = log,
  now = () => Date.now(),
  archive = runArchive,
  sheetId,
  sheetName = 'Queue',
  workerId,
  defaultModel = '',
  pollIntervalMs = 2000,
  maxConcurrent = 3,
  staleAfterMs = 15 * 60000,
  staleCheckMs = 5 * 60000,
  shutdownGraceMs = 20000,
  writeRetryMs = [1000, 3000],
  progressIntervalMs = 2000,
  autoArchive = false,
  archiveEveryMs = 24 * 3600000,
}) {
  // One slot is always left for plain rows (unless there is only one slot).
  const maxTools = Math.max(1, maxConcurrent - 1);
  const jobs = new Set();
  const orphans = new Map(); // row -> tries: claims made here that could not be finished
  const unwritten = new Map(); // job -> { message, tries }: results the sheet refused
  let stopping = false;
  let ticking = null;
  let timer = null;
  let lastStaleCheck = -Infinity;
  let lastArchive = -Infinity;

  const a1 = (range) => `${sheetName}!${range}`;
  const read = (range) => sheets.valuesGet(sheetId, a1(range));
  const readRow = async (n) => (await read(`A${n}:L${n}`))[0] || [];
  const write = (cells) => sheets.valuesBatchUpdate(
    sheetId, cells.map(([cell, value]) => ({ range: a1(cell), values: [[value]] })));
  const status = (value) => String(value || '').toLowerCase();

  // Current row of a job. Rows move when old ones are archived or deleted, so
  // nothing is written until column A still holds the job's id. 0 = gone.
  async function locate(job) {
    // A row number past the end of a shrunken sheet is an API error, not a gap.
    const here = await read(`A${job.rowNumber}`).catch(() => []);
    job.verifiedAt = Date.now();
    if (here[0] && here[0][0] === job.id) return job.rowNumber;
    const ids = await read('A2:A');
    const i = ids.findIndex((r) => r[0] === job.id);
    if (i < 0) return 0;
    job.rowNumber = i + 2;
    return job.rowNumber;
  }

  // Write cells ([column, value] pairs) to the job's row, retrying transient
  // failures: a finished answer should not turn into an error over one bad call.
  async function writeJob(job, cells) {
    for (let attempt = 0; ; attempt++) {
      try {
        const row = await locate(job);
        if (!row) {
          say(`row for id=${job.id} is gone; dropping its ${cells[0][1]} write`);
          return false;
        }
        await write(cells.map(([col, value]) => [`${col}${row}`, value]));
        return true;
      } catch (err) {
        if (attempt >= writeRetryMs.length) throw err;
        say(`write failed for id=${job.id}, retrying: ${err.message || err}`);
        await delay(writeRetryMs[attempt]);
      }
    }
  }

  const writeDone = (job, response) => writeJob(job, [
    ['C', 'done'], ['E', response], ['F', new Date(now()).toISOString()],
  ]);

  const writeError = (job, message) => writeJob(job, [
    ['C', 'error'],
    ['F', new Date(now()).toISOString()],
    ['I', String(job.isolated ? guard.scrub(message, identity) : message).slice(0, MAX_ERROR_CHARS)],
  ]);

  // Put a claimed row back in the queue.
  const release = (job) => writeJob(job, [['C', 'pending'], ['G', '']]);

  // Streams progress to column K, at most one write per interval.
  function progressWriter(job) {
    let lastAt = 0;
    let text = null;
    let pending = null;
    let writing = Promise.resolve();

    function flush() {
      pending = null;
      if (text === null || job.abandoned) return writing;
      const value = job.isolated ? guard.scrub(text, identity) : text;
      text = null;
      lastAt = Date.now();
      writing = writing.then(async () => {
        // Progress is frequent and disposable, so the id is re-checked only
        // every few seconds to stay inside the Sheets read quota.
        const fresh = job.verifiedAt && Date.now() - job.verifiedAt < 10000;
        const row = fresh ? job.rowNumber : await locate(job);
        if (row) await write([[`K${row}`, value]]);
      }).catch((err) => say(`progress write failed id=${job.id}: ${err.message || err}`));
      return writing;
    }

    return {
      write(message) {
        text = String(message || '');
        const since = Date.now() - lastAt;
        if (since >= progressIntervalMs) void flush();
        else if (!pending) pending = setTimeout(flush, progressIntervalMs - since);
      },
      async finalize() {
        if (pending) clearTimeout(pending);
        await flush();
      },
    };
  }

  // Run the engine; for isolated rows, check the answer before it is used.
  async function execute(job) {
    const progress = job.tools ? progressWriter(job) : null;
    const attempt = () => engine.run(job.prompt, job.model, {
      tools: job.tools,
      noTools: job.noTools,
      isolated: job.isolated,
      noLocalFallback: job.noLocalFallback,
      onProgress: progress ? progress.write : undefined,
      children: job.children,
      aborted: (err) => job.abandoned || (stopping && !!(err && err.interrupted)),
    });
    try {
      let result = await attempt();
      if (!job.isolated) return result;
      let leak = guard.findLeak(result.response, job.prompt, identity);
      // A tools row is not re-run: its tools may already have changed things.
      if (leak && !job.tools && !job.abandoned) {
        say(`id=${job.id}: answer contained the host ${leak}; retrying once`);
        result = await attempt();
        leak = guard.findLeak(result.response, job.prompt, identity);
      }
      if (leak) {
        say(`id=${job.id}: answer contained the host ${leak}; blocked`);
        throw new Error(BLOCKED_MESSAGE);
      }
      return result;
    } finally {
      if (progress) await progress.finalize();
    }
  }

  async function runJob(job) {
    try {
      const { response, engine: used } = await execute(job);
      if (job.abandoned) return;
      job.writing = true;
      if (await writeDone(job, response)) say(`row ${job.rowNumber} done (id=${job.id}, engine=${used})`);
    } catch (err) {
      if (job.abandoned) return;
      job.writing = true;
      const message = err.message || String(err);
      try {
        if (stopping && !job.tools && err.interrupted) {
          await release(job);
          say(`row ${job.rowNumber} returned to pending (id=${job.id})`);
          return;
        }
        await writeError(job, message);
        say(`row ${job.rowNumber} error (id=${job.id}): ${message}`);
      } catch (writeErr) {
        say(`could not record the result of id=${job.id}: ${writeErr.message || writeErr}`);
        unwritten.set(job, { message, tries: 0 }); // or the row stays processing for good
      }
    }
  }

  const toolsRunning = () => [...jobs].filter((j) => j.tools).length;

  async function claimAndStart(rowNumber) {
    try {
      await claim(rowNumber);
    } catch (err) {
      orphans.set(rowNumber, 0); // the claim may have landed; hand it back later
      throw err;
    }
  }

  async function claim(rowNumber) {
    await write([[`C${rowNumber}`, 'processing'], [`G${rowNumber}`, workerId]]);
    // One read both confirms the claim and supplies the job.
    const row = await readRow(rowNumber);
    if (row[COL.claimed] !== workerId || status(row[COL.status]) !== 'processing') {
      say(`row ${rowNumber} already claimed or closed, skipping`);
      return;
    }
    if (!row[COL.id]) {
      // Without an id there is no safe way to write a result later.
      await write([[`C${rowNumber}`, 'error'], [`I${rowNumber}`, 'row has no id']]);
      return;
    }

    const flags = rowFlags(row[COL.context]);
    const job = {
      id: row[COL.id],
      rowNumber,
      prompt: row[COL.prompt] || '',
      model: row[COL.model] || defaultModel,
      tools: row[COL.tools] || '',
      noTools: flags.noTools,
      isolated: flags.isolated,
      noLocalFallback: !!flags.noLocalFallback,
      children: new Set(),
      abandoned: false,
      writing: false,
    };

    // cancel() landed between the status read and the claim.
    if (row[COL.error] === CANCELLED_MESSAGE) {
      await writeJob(job, [['C', 'error']]);
      say(`row ${rowNumber} was cancelled (id=${job.id})`);
      return;
    }
    if (flags.expiresAt && Date.parse(flags.expiresAt) < now()) {
      await writeError(job, EXPIRED_MESSAGE);
      say(`row ${rowNumber} expired (id=${job.id})`);
      return;
    }
    if (stopping || (job.tools && toolsRunning() >= maxTools)) {
      await release(job);
      return;
    }

    say(`claimed row ${rowNumber} (id=${job.id}, tools=${job.tools ? 'yes' : job.noTools ? 'disabled' : 'no'}` +
        `${job.isolated ? ', isolated' : ''})`);
    jobs.add(job);
    job.promise = runJob(job).finally(() => jobs.delete(job));
  }

  // Never throws: a row that cannot be handed back must not stop the polling.
  async function releaseOrphans() {
    for (const [rowNumber, tries] of [...orphans]) {
      try {
        const row = await readRow(rowNumber);
        const running = [...jobs].some((j) => j.id === row[COL.id]);
        if (!running && row[COL.claimed] === workerId && status(row[COL.status]) === 'processing') {
          await write([[`C${rowNumber}`, 'pending'], [`G${rowNumber}`, '']]);
          say(`row ${rowNumber} returned to pending after a failed claim`);
        }
        orphans.delete(rowNumber);
      } catch (err) {
        say(`could not release row ${rowNumber}: ${err.message || err}`);
        if (tries >= 4) orphans.delete(rowNumber);
        else orphans.set(rowNumber, tries + 1);
      }
    }
  }

  // Never throws, like releaseOrphans.
  async function flushUnwritten() {
    for (const [job, entry] of [...unwritten]) {
      try {
        await writeError(job, entry.message);
        unwritten.delete(job);
      } catch (err) {
        say(`still cannot record id=${job.id}: ${err.message || err}`);
        if (++entry.tries >= 20) unwritten.delete(job);
      }
    }
  }

  // Rows left in `processing` by a worker that died. There is no claimed_at
  // column, so age is taken from created_at, and this worker's rows are skipped.
  async function recoverStale() {
    const [statusAndCreated, claimedBy] = await sheets.valuesBatchGet(
      sheetId, [a1('C2:D'), a1('G2:G')]);
    const stale = (s, created, owner) =>
      status(s) === 'processing' && owner !== workerId && now() - Date.parse(created) > staleAfterMs;

    for (let i = 0; i < statusAndCreated.length; i++) {
      const [s, created] = statusAndCreated[i];
      if (!stale(s, created, (claimedBy[i] || [])[0])) continue;
      const row = await readRow(i + 2);
      if (!row[COL.id] || !stale(row[COL.status], row[COL.created], row[COL.claimed])) continue;
      const job = { id: row[COL.id], rowNumber: i + 2, isolated: rowFlags(row[COL.context]).isolated };
      await writeError(job, STALE_MESSAGE);
      say(`row ${job.rowNumber} was stuck in processing (id=${job.id})`);
    }
  }

  async function maybeArchive() {
    if (!autoArchive || jobs.size || stopping || now() - lastArchive < archiveEveryMs) return;
    lastArchive = now();
    try {
      const result = await archive({
        sheets, sheetId, sheetName, apply: true, log: say, now, shouldStop: () => stopping,
      });
      say(`archive: moved ${result.moved} rows`);
    } catch (err) {
      say(`archive failed: ${err.message || err}`);
    }
  }

  async function poll() {
    await releaseOrphans();
    await flushUnwritten();
    if (now() - lastStaleCheck >= staleCheckMs) {
      lastStaleCheck = now();
      // Housekeeping: its failure must not hold up pending rows.
      await recoverStale().catch((err) => say(`stale check failed: ${err.message || err}`));
    }
    if (stopping || jobs.size >= maxConcurrent) return;

    // Only the status column: the sheet is megabytes of prompts and answers.
    const statuses = await read('C2:C');
    const pending = [];
    statuses.forEach((r, i) => { if (status(r[0]) === 'pending') pending.push(i + 2); });
    if (!pending.length) return maybeArchive();

    let toolsCells = null; // column J of the pending rows, read only when needed
    for (let i = 0; i < pending.length; i++) {
      if (stopping || jobs.size >= maxConcurrent) break;
      if (toolsRunning() >= maxTools) {
        // Tools slots are full: find the plain rows without claiming the rest.
        if (!toolsCells) {
          const rest = pending.slice(i);
          const cells = await sheets.valuesBatchGet(sheetId, rest.map((n) => a1(`J${n}`)));
          toolsCells = new Map(rest.map((n, k) => [n, (cells[k][0] || [])[0] || '']));
        }
        if (toolsCells.get(pending[i])) continue;
      }
      await claimAndStart(pending[i]);
    }
  }

  // One poll at a time; claims inside it are sequential. Jobs run on their own.
  function tick() {
    if (ticking) return ticking;
    if (stopping) return Promise.resolve();
    ticking = poll().finally(() => { ticking = null; });
    return ticking;
  }

  function start() {
    let wait = pollIntervalMs;
    const loop = async () => {
      try {
        await tick();
        wait = pollIntervalMs;
      } catch (err) {
        wait = Math.min(MAX_BACKOFF_MS, Math.max(wait * 2, pollIntervalMs));
        say(`tick failed (next try in ${wait}ms):`, err.message || err);
      }
      if (!stopping) timer = setTimeout(loop, wait);
    };
    timer = setTimeout(loop, 0);
  }

  // Stop claiming, give running jobs a bounded time, then hand back the rest.
  async function shutdown() {
    stopping = true;
    clearTimeout(timer);
    const started = Date.now();
    if (ticking) await within(ticking.catch(() => {}), shutdownGraceMs);
    const left = Math.max(0, shutdownGraceMs - (Date.now() - started));
    await within(Promise.all([...jobs].map((j) => j.promise)), left);

    const unfinished = [...jobs].filter((j) => !j.writing);
    for (const job of unfinished) {
      job.abandoned = true;
      for (const child of job.children) child.kill('SIGKILL');
    }
    await Promise.all(unfinished.map(async (job) => {
      try {
        // A tools row may have had side effects, so it is never re-run.
        if (job.tools) await writeError(job, STALE_MESSAGE);
        else await release(job);
        say(`row ${job.rowNumber} ${job.tools ? 'failed' : 'returned to pending'} at shutdown (id=${job.id})`);
      } catch (err) {
        say(`could not hand back id=${job.id}: ${err.message || err}`);
      }
      jobs.delete(job);
    }));
    await within(Promise.all([...jobs].map((j) => j.promise)), 5000);
    await releaseOrphans();
    await flushUnwritten();
  }

  return {
    tick,
    start,
    shutdown,
    jobs,
    // Resolves when everything claimed so far has finished (tests).
    idle: () => Promise.all([...jobs].map((j) => j.promise)),
  };
}

function required(name) {
  const v = process.env[name];
  if (!v) throw new Error(`Missing required env var: ${name}`);
  return v;
}

function intEnv(name, fallback) {
  const n = parseInt(process.env[name] || '', 10);
  return Number.isFinite(n) && n > 0 ? n : fallback;
}

function main() {
  const sheetId = required('SHEET_ID');
  const holder = lock.lockHolder();
  if (holder) {
    log(`another worker is already running (pid ${holder}); exiting. ` +
        'Only one worker should poll a given queue sheet.');
    process.exit(0);
  }
  lock.takeLock();

  // The local server and `claude -p` back each other up; each direction is
  // separately switchable, and a row can opt out with noLocalFallback.
  const fallbackFromClaude = process.env.LOCAL_FALLBACK_FROM_CLAUDE !== '0';
  const fallbackToClaude = process.env.LOCAL_FALLBACK_TO_CLAUDE !== '0';
  const identity = guard.loadHostIdentity();
  if (!identity.some((i) => i.kind === 'email')) {
    log('warning: account email unknown, isolated answers are not checked for it; set HOST_EMAIL');
  }

  const config = {
    sheetId,
    sheetName: process.env.SHEET_NAME || 'Queue',
    workerId: `${os.hostname()}-${process.pid}`,
    defaultModel: process.env.DEFAULT_MODEL || '',
    pollIntervalMs: intEnv('POLL_INTERVAL', 2000),
    maxConcurrent: intEnv('MAX_CONCURRENT', 3),
    shutdownGraceMs: intEnv('SHUTDOWN_GRACE_SEC', 20) * 1000,
    autoArchive: process.env.AUTO_ARCHIVE === '1',
  };
  const worker = createWorker({
    ...config,
    sheets: gws,
    identity,
    engine: createEngine({
      localModel,
      log,
      timeoutMs: intEnv('CLAUDE_TIMEOUT_SEC', 300) * 1000,
      fallbackFromClaude,
      fallbackToClaude,
    }),
  });

  log(`worker ${config.workerId} polling ${sheetId}/${config.sheetName} every ${config.pollIntervalMs}ms, ` +
      `up to ${config.maxConcurrent} at once, auto archive ${config.autoArchive ? 'on' : 'off'}`);
  log(`fallback policy: claude->local ${fallbackFromClaude ? 'on' : 'off'}, ` +
      `local->claude ${fallbackToClaude ? 'on' : 'off'}, local server ${localModel.baseUrl()}`);

  let signalled = false;
  const stop = (signal) => {
    if (signalled) process.exit(1); // second signal: leave now
    signalled = true;
    log(`${signal} received, finishing in-flight rows`);
    worker.shutdown().then(() => process.exit(0), (err) => {
      log('shutdown failed:', err.message || err);
      process.exit(1);
    });
  };
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);
  worker.start();
}

if (require.main === module) main();

module.exports = { createWorker, COL };

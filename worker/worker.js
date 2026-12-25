'use strict';

if (require.main === module) require('dotenv').config();
const os = require('os');
const path = require('path');
const gws = require('./gws');
const localModel = require('./localModel');
const { createEngine } = require('./engine');
const { rowFlags } = require('./claudeArgs');
const { fetchImage: fetchDriveImage } = require('./image');
const guard = require('./guard');
const toolsets = require('./toolsets');
const lock = require('./lock');
const { rotateLog } = require('./logRotate');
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
const UNSTORABLE_MESSAGE = 'failed; the error text could not be stored';
const STALE_MESSAGE = 'worker restarted before this finished';
const EXPIRED_MESSAGE = 'expired before a worker picked it up';
const BLOCKED_MESSAGE = 'blocked: response contained host details';
const CANCELLED_MESSAGE = 'cancelled by caller'; // written by ClaudeQueue.cancel
const AUTO_ARCHIVE_ROWS = 200; // per run, so polling is not held up for long

function log(...args) {
  console.log(new Date().toISOString(), ...args);
}

const delay = (ms) => new Promise((r) => setTimeout(r, ms));

// The sheet refused the content itself (cell over 50,000 characters, argument
// too long), as opposed to a failure that another try could get past.
function refused(err) {
  const message = String(err.message || err);
  return err.code === 'E2BIG' || /maximum of \d+ characters/i.test(message) ||
    (err.apiCode === 400 && !/grid limits/i.test(message));
}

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
 * fetchImage(fileId, { children }) -> { mediaType, data } for picture rows
 */
function createWorker({
  sheets,
  engine,
  identity = [],
  log: say = log,
  now = () => Date.now(),
  archive = runArchive,
  fetchImage = fetchDriveImage,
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
  progressIntervalMs = 4000,
  streamIntervalMs = 1500,
  loadToolset = (name) => toolsets.loadToolset(name),
  autoArchive = false,
  archiveEveryMs = 24 * 3600000,
}) {
  // One slot is always left for plain rows (unless there is only one slot).
  const maxTools = Math.max(1, maxConcurrent - 1);
  const jobs = new Set();
  const orphans = new Set(); // rows claimed here whose claim could not be finished
  const toolsRows = new Map(); // row -> has tools, kept while the tools slots are full
  let unownedRows = new Set(); // ids of own rows the last stale check found with no job
  const unwritten = new Map(); // job -> { response } or { message } not yet in the sheet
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

  // A row with completed_at was already finished when this worker marked it
  // processing (a late write, or rows shifting under a claim).
  const isClosed = (row) => !!row[COL.completed] || row[COL.error] === CANCELLED_MESSAGE;
  const closedStatus = (row) => (!row[COL.response] && row[COL.error] ? 'error' : 'done');

  // A job this worker is running, or whose result it still has to write.
  const held = (id) => [...jobs, ...unwritten.keys()].some((j) => j.id === id);

  // Write cells ([column, value] pairs) to the job's row, retrying transient
  // failures: a finished answer should not turn into an error over one bad call.
  async function writeJob(job, cells, retryMs = writeRetryMs) {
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
        if (attempt >= retryMs.length || refused(err)) throw err;
        say(`write failed for id=${job.id}, retrying: ${err.message || err}`);
        await delay(retryMs[attempt]);
      }
    }
  }

  const writeDone = (job, response, retryMs) => writeJob(job, [
    ['C', 'done'], ['E', response], ['F', new Date(now()).toISOString()],
  ], retryMs);

  const writeError = (job, message, retryMs) => writeJob(job, [
    ['C', 'error'],
    ['F', new Date(now()).toISOString()],
    ['I', String(job.isolated ? guard.scrub(message, identity) : message).slice(0, MAX_ERROR_CHARS).toWellFormed()],
  ], retryMs);

  // Write a job's outcome ({ response } or { message }), keeping it for later
  // polls if the sheet cannot be reached. An answer becomes an error only if the
  // sheet refuses it: after a timeout the row may well read done already.
  async function settle(job, outcome, retryMs) {
    const answered = outcome.response !== undefined;
    try {
      const written = answered
        ? await writeDone(job, outcome.response, retryMs)
        : await writeError(job, outcome.message, retryMs);
      unwritten.delete(job);
      if (!written) return;
      say(answered
        ? `row ${job.rowNumber} done (id=${job.id}, engine=${outcome.engine})`
        : `row ${job.rowNumber} error (id=${job.id}): ${outcome.message}`);
    } catch (err) {
      if (answered && refused(err)) {
        await settle(job, { message: err.message || String(err) }, retryMs);
        return;
      }
      // Never retry an error text the sheet refuses; the row must still close.
      if (!answered && refused(err) && outcome.message !== UNSTORABLE_MESSAGE) {
        await settle(job, { message: UNSTORABLE_MESSAGE }, retryMs);
        return;
      }
      unwritten.set(job, outcome);
      say(`could not record the result of id=${job.id}, will retry: ${err.message || err}`);
    }
  }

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

  // Streams a toolset row's snapshot ({ v, steps, text }) to column K as JSON:
  // the first at once, then at most one write per streamIntervalMs, always the
  // latest. finalize() drops what is still waiting and returns at once, so the
  // answer is never held back for progress. A late write only touches K.
  function streamWriter(job) {
    let next = null;
    let timer = null;
    let writing = false;
    let closed = false;
    let lastAt = -Infinity;
    const clean = (text) => guard.scrub(text, identity);

    function schedule() {
      if (closed || writing || timer || !next) return;
      const wait = lastAt + streamIntervalMs - Date.now();
      if (wait <= 0) void send();
      else timer = setTimeout(send, wait);
    }

    async function send() {
      timer = null;
      if (closed || job.abandoned || !next) return;
      const value = JSON.stringify({
        v: next.v,
        steps: next.steps.map((s) => ({ tool: s.tool, label: clean(s.label) })),
        text: clean(next.text),
      });
      next = null;
      writing = true;
      lastAt = Date.now();
      try {
        const fresh = job.verifiedAt && Date.now() - job.verifiedAt < 10000;
        const row = fresh ? job.rowNumber : await locate(job);
        if (row && !closed) await write([[`K${row}`, value]]);
      } catch (err) {
        say(`progress write failed id=${job.id}: ${err.message || err}`);
      }
      writing = false;
      schedule();
    }

    return {
      write(snapshot) {
        next = snapshot;
        schedule();
      },
      finalize() {
        closed = true;
        clearTimeout(timer);
      },
    };
  }

  // A row that names a picture never runs without it: any problem errors it.
  async function loadImage(job) {
    if (job.tools) throw new Error('a row cannot have both tools and imageFileId');
    let image;
    try {
      image = await fetchImage(job.imageFileId, { children: job.children });
    } catch (err) {
      if (err.cause) say(`id=${job.id}: ${err.message}: ${err.cause.message}`);
      throw err;
    }
    if (job.abandoned) throw new Error('worker is shutting down');
    return image;
  }

  // Run the engine; for isolated rows, check the answer before it is used.
  async function execute(job) {
    let toolset;
    if (job.badToolset) throw new Error('invalid toolset name');
    if (job.toolset) {
      if (job.tools) throw new Error('a row cannot have both a tools column and a toolset');
      toolset = loadToolset(job.toolset);
    }
    if ((job.toolset || job.badToolset) && job.imageFileId !== undefined) {
      throw new Error('a row cannot have both a toolset and imageFileId');
    }
    const image = job.imageFileId === undefined ? undefined : await loadImage(job);
    const progress = toolset ? streamWriter(job) : job.tools ? progressWriter(job) : null;
    const attempt = () => engine.run(job.prompt, job.model, {
      tools: job.tools,
      noTools: job.noTools || !!image,
      isolated: job.isolated,
      fullSettings: job.fullSettings,
      noLocalFallback: job.noLocalFallback,
      toolset,
      image,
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
    let outcome;
    try {
      const { response, engine: used } = await execute(job);
      outcome = { response, engine: used };
    } catch (err) {
      if (job.abandoned) return;
      if (stopping && !job.tools && err.interrupted) {
        job.writing = true;
        try {
          await release(job);
          say(`row ${job.rowNumber} returned to pending (id=${job.id})`);
        } catch (writeErr) {
          orphans.add(job.rowNumber);
          say(`could not hand back id=${job.id}: ${writeErr.message || writeErr}`);
        }
        return;
      }
      outcome = { message: err.message || String(err) };
    }
    if (job.abandoned) return;
    job.writing = true;
    await settle(job, outcome);
  }

  const toolsRunning = () => [...jobs].filter((j) => j.tools).length;

  async function claimAndStart(rowNumber) {
    try {
      await claim(rowNumber);
    } catch (err) {
      orphans.add(rowNumber); // the claim may have landed; hand it back later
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
      tools: String(row[COL.tools] || '').trim(), // a blank allowlist would allow everything
      noTools: flags.noTools,
      isolated: flags.isolated,
      fullSettings: !!flags.fullSettings,
      noLocalFallback: !!flags.noLocalFallback,
      children: new Set(),
      abandoned: false,
      writing: false,
    };
    if (flags.imageFileId !== undefined) job.imageFileId = flags.imageFileId;

    // Toolset rows always get the isolated output guard. The claim read has
    // just confirmed the row, so the first progress write need not look again.
    if (flags.toolset || flags.badToolset) {
      Object.assign(job, {
        toolset: flags.toolset || '',
        badToolset: !!flags.badToolset,
        isolated: true,
        verifiedAt: Date.now(),
      });
    }

    if (isClosed(row)) {
      await writeJob(job, [['C', closedStatus(row)]]);
      say(`row ${rowNumber} was already ${closedStatus(row)} (id=${job.id}), not running it`);
      return;
    }
    // A late write can put a running job's row back to pending. The claim has
    // just marked it processing again; never start it twice.
    if (held(job.id)) {
      say(`row ${rowNumber} is already running here (id=${job.id})`);
      return;
    }
    if (flags.expiresAt && Date.parse(flags.expiresAt) < now()) {
      await writeError(job, EXPIRED_MESSAGE);
      say(`row ${rowNumber} expired (id=${job.id})`);
      return;
    }
    if (stopping || (job.tools && toolsRunning() >= maxTools)) {
      if (job.tools) toolsRows.set(rowNumber, true);
      await release(job);
      return;
    }

    const pictured = job.imageFileId !== undefined;
    say(`claimed row ${rowNumber} (id=${job.id}, ` +
        `tools=${job.tools ? 'yes' : job.noTools || pictured || !job.fullSettings ? 'disabled' : 'no'}` +
        `${job.isolated ? ', isolated' : ''}${pictured ? ', image' : ''}${job.toolset ? `, toolset=${job.toolset}` : ''})`);
    jobs.add(job);
    job.promise = runJob(job).finally(() => jobs.delete(job));
  }

  // Never throws: a row that cannot be handed back must not stop the polling.
  // Nothing is given up on after a number of tries, since the laptop is often
  // offline for longer than any sensible count.
  async function releaseOrphans() {
    for (const rowNumber of [...orphans]) {
      try {
        const row = await readRow(rowNumber);
        if (row[COL.claimed] === workerId && status(row[COL.status]) === 'processing' && !held(row[COL.id])) {
          const to = isClosed(row) ? closedStatus(row) : 'pending';
          await write([[`C${rowNumber}`, to], ...(to === 'pending' ? [[`G${rowNumber}`, '']] : [])]);
          say(`row ${rowNumber} set back to ${to} after a failed claim`);
        }
        orphans.delete(rowNumber);
      } catch (err) {
        say(`could not release row ${rowNumber}: ${err.message || err}`);
        // The sheet shrank past it; the stale check finds the row if it moved.
        if (/grid limits/i.test(err.message)) orphans.delete(rowNumber);
      }
    }
  }

  // Never throws, like releaseOrphans. One try each: the next poll is the retry.
  async function flushUnwritten() {
    for (const [job, outcome] of [...unwritten]) await settle(job, outcome, []);
  }

  // Rows left in `processing` with nothing working on them: another worker's
  // that died, or this one's after a write that landed late or was lost. There
  // is no claimed_at column, so age is taken from created_at. One of our own
  // must also be seen without a job on two checks in a row, since an old row may
  // have been claimed a moment ago.
  async function recoverStale() {
    const [statusAndCreated, claimedBy] = await sheets.valuesBatchGet(
      sheetId, [a1('C2:D'), a1('G2:G')]);
    const old = (created) => now() - Date.parse(created) > staleAfterMs;
    const seenBefore = unownedRows;
    const seen = new Set();

    for (let i = 0; i < statusAndCreated.length; i++) {
      const [s, created] = statusAndCreated[i];
      if (status(s) !== 'processing') continue;
      if ((claimedBy[i] || [])[0] !== workerId && !old(created)) continue;
      const row = await readRow(i + 2);
      const id = row[COL.id];
      if (!id || status(row[COL.status]) !== 'processing') continue;
      if (row[COL.claimed] === workerId) {
        if (held(id) || orphans.has(i + 2)) continue;
        seen.add(id);
        if (!seenBefore.has(id)) continue;
      } else if (!old(row[COL.created])) continue;

      const job = { id, rowNumber: i + 2, isolated: rowFlags(row[COL.context]).isolated };
      if (isClosed(row)) {
        await writeJob(job, [['C', closedStatus(row)]]);
        say(`row ${job.rowNumber} was already finished, restored (id=${id})`);
      } else if (old(row[COL.created])) {
        await writeError(job, STALE_MESSAGE);
        say(`row ${job.rowNumber} was stuck in processing (id=${id})`);
      }
    }
    unownedRows = seen;
  }

  async function maybeArchive() {
    // Rows move when archived, so not while any claim or result is outstanding.
    if (!autoArchive || jobs.size || orphans.size || unwritten.size || stopping) return;
    if (now() - lastArchive < archiveEveryMs) return;
    lastArchive = now();
    try {
      const result = await archive({
        sheets, sheetId, sheetName, apply: true, log: say, now, shouldStop: () => stopping,
        maxRows: AUTO_ARCHIVE_ROWS,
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
    // Forget what is no longer waiting, or everything once a tools slot is free.
    for (const n of toolsRows.keys()) {
      if (toolsRunning() < maxTools || !pending.includes(n)) toolsRows.delete(n);
    }
    if (!pending.length) return maybeArchive();

    for (let i = 0; i < pending.length; i++) {
      if (stopping || jobs.size >= maxConcurrent) break;
      if (toolsRunning() >= maxTools) {
        // Tools slots are full: find the plain rows without claiming the rest.
        // Column J is read once per waiting row, not on every poll.
        const unknown = pending.slice(i).filter((n) => !toolsRows.has(n));
        if (unknown.length) {
          const cells = await sheets.valuesBatchGet(sheetId, unknown.map((n) => a1(`J${n}`)));
          unknown.forEach((n, k) => toolsRows.set(n, !!(cells[k][0] || [])[0]));
        }
        if (toolsRows.get(pending[i])) continue;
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

  const logFile = process.env.LOG_FILE || path.join(__dirname, 'worker.log');
  const logMaxBytes = intEnv('LOG_MAX_MB', 5) * 1024 * 1024;
  const rotate = () => {
    try {
      if (rotateLog(logFile, logMaxBytes)) log('log rotated');
    } catch (err) {
      log('log rotation failed:', err.message || err);
    }
  };
  rotate();
  setInterval(rotate, 60 * 60 * 1000).unref();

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

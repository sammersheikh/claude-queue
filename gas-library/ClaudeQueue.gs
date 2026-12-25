/**
 * ClaudeQueue.gs - drop-in helper for any GAS project.
 *
 * Setup (once per project):
 *   1. Add this file to your Apps Script project.
 *   2. In Project Settings → Script Properties, set:
 *        CLAUDE_QUEUE_SHEET_ID = <the Claude Queue sheet ID>
 *   3. Make sure the Apps Script is authorized to access that sheet (first
 *      call will prompt for auth).
 *
 * Usage:
 *   const { response } = ClaudeQueue.ask("summarize this in one sentence: ...");
 *   // or async:
 *   const id = ClaudeQueue.submit("draft a reply to ...");
 *   // ...later...
 *   const result = ClaudeQueue.poll(id);
 *   // give up on a job that no worker has picked up yet:
 *   ClaudeQueue.cancel(id);
 *
 * Rows older than 30 days that have finished may be moved to the "Archive"
 * tab by the worker's host. status() reports such an id as 'missing'.
 */

const ClaudeQueue = (function () {
  const SHEET_NAME = 'Queue';
  const COLUMN_COUNT = 12; // A..L
  const DEFAULT_TIMEOUT_MS = 120000;
  const DEFAULT_INTERVAL_MS = 1000;
  const APPEND_TRIES = 6;

  // Rows submitted by this execution, by id, so a lost one can be added again.
  const submitted = {};

  function sheet_() {
    const id = PropertiesService.getScriptProperties().getProperty('CLAUDE_QUEUE_SHEET_ID');
    if (!id) throw new Error('Set CLAUDE_QUEUE_SHEET_ID in Script Properties');
    const ss = SpreadsheetApp.openById(id);
    const sh = ss.getSheetByName(SHEET_NAME);
    if (!sh) throw new Error(`Tab "${SHEET_NAME}" not found in queue sheet`);
    return sh;
  }

  function contextJson_(opts) {
    let context = opts.context;
    if (opts.expiresAt) {
      if (context && (typeof context !== 'object' || Array.isArray(context))) {
        throw new Error('ClaudeQueue: opts.expiresAt needs opts.context to be an object');
      }
      const expiresAt = opts.expiresAt instanceof Date
        ? opts.expiresAt.toISOString()
        : String(opts.expiresAt);
      context = Object.assign({}, context || {}, { expiresAt: expiresAt });
    }
    return context ? JSON.stringify(context) : '';
  }

  // Values from column A, or null if the sheet no longer reaches that far: rows
  // can be archived between two reads, and getRange throws outside the grid.
  function readOrNull_(sh, row, numRows, numColumns) {
    try {
      return sh.getRange(row, 1, numRows, numColumns).getValues();
    } catch (e) {
      return null;
    }
  }

  // Row number of the job with this id, or 0. Reads column A only, so the
  // multi-KB prompt and response cells of other rows are never loaded.
  // flush() first is required: Apps Script caches sheet reads for the whole
  // execution, so without it a poll loop keeps seeing 'pending' long after the
  // worker answered. Measured in real Apps Script 2026-12-22: 28 reads without
  // flush never saw the result; with flush it appeared on the next read.
  function findRow_(sh, id) {
    SpreadsheetApp.flush();
    const ids = readOrNull_(sh, 1, Math.max(sh.getLastRow(), 1), 1) || sh.getDataRange().getValues();
    for (let i = ids.length - 1; i >= 1; i--) {
      if (String(ids[i][0]) === String(id)) return i + 1;
    }
    return 0;
  }

  // { row, values } for the id, or null.
  function readRow_(sh, id) {
    const row = findRow_(sh, id);
    if (!row) return null;
    const read = readOrNull_(sh, row, 1, COLUMN_COUNT);
    if (read && String(read[0][0]) === String(id)) return { row: row, values: read[0] };
    // Rows moved between the two reads (archiving). One full read is a single
    // snapshot, so a job that is there is never reported missing.
    SpreadsheetApp.flush();
    const data = sh.getDataRange().getValues();
    for (let i = data.length - 1; i >= 1; i--) {
      if (String(data[i][0]) === String(id)) return { row: i + 1, values: data[i] };
    }
    return null;
  }

  // appendRow is not safe across executions: two callers appending at the same
  // moment can land on the same row, and the later write replaces the earlier
  // one with no error. Measured in real Apps Script 2026-12-22: 2 of 20 rows lost
  // with four light callers, about half under heavy load, with or without
  // flush(). So look for the row after a moment, and add it again if it is gone.
  // No lock: a lock covers one script only, and releasing it here could release
  // one the caller holds.
  function appendAndConfirm_(sh, row) {
    for (let i = 0; i < APPEND_TRIES; i++) {
      sh.appendRow(row);
      SpreadsheetApp.flush();
      Utilities.sleep(300 + Math.floor(Math.random() * 500));
      if (findRow_(sh, row[0])) return;
    }
    throw new Error('ClaudeQueue: the queue sheet is busy, the job could not be added');
  }

  /**
   * Append a prompt to the queue. Returns the row id. Takes about a second: it
   * confirms that the row landed.
   *
   * opts:
   *   - model:   string, written to column H. Either a claude model name
   *              ("claude-sonnet-4-6") or a local alias ("local", "bonsai",
   *              "bonsai2") to run on the local llama-server. Leave blank to
   *              use the worker's DEFAULT_MODEL. A local row that fails falls
   *              back to claude, and vice versa, per the worker's fallback
   *              policy.
   *   - tools:   string, written to column J. When non-empty, the worker runs
   *              `claude -p` with --allowed-tools set to this value and
   *              --permission-mode bypassPermissions so tool use is auto-approved.
   *              Example: "Bash(gws sheets values get:*)"
   *              Tool-use rows always run on claude; a local model name with a
   *              tools value is rejected rather than silently dropped.
   *   - context: object, JSON-stringified into column L for the worker to pass
   *              through or for the prompt to reference. Flags the worker
   *              reads (only a literal true counts):
   *                noTools          no built-in tools, no MCP servers
   *                isolated         no personal settings, neutral folder, and
   *                                 the answer is checked for host details
   *                fullSettings     a row without tools runs with the host
   *                                 user's own settings and tools (default:
   *                                 none of them)
   *                noLocalFallback  if claude fails the row errors; it is
   *                                 never retried on the local model
   *   - expiresAt: Date or ISO string, stored as context.expiresAt. A row still
   *              pending after this time is failed by the worker instead of
   *              run. Needs context to be an object or absent.
   */
  function submit(prompt, opts) {
    opts = opts || {};
    const id = Utilities.getUuid();
    const now = new Date().toISOString();
    const contextJson = contextJson_(opts);
    const row = [
      id,
      prompt,
      'pending',
      now,
      '',
      '',
      '',
      opts.model || '',
      '',
      opts.tools || '',
      '',
      contextJson,
    ];
    appendAndConfirm_(sheet_(), row);
    submitted[id] = row;
    return id;
  }

  /**
   * Check the status of a submitted prompt.
   * Returns: {
   *   status: 'pending'|'processing'|'done'|'error'|'missing',
   *   response?: string,
   *   error?: string,
   *   progress?: string,
   *   row?: number,
   * }
   */
  function status(id) {
    const hit = readRow_(sheet_(), id);
    if (!hit) return { status: 'missing' };
    const v = hit.values;
    return {
      status: String(v[2] || '').toLowerCase(),
      response: v[4] || '',
      error: v[8] || '',
      progress: v[10] || '',
      row: hit.row,
    };
  }

  /**
   * Poll until the row resolves or times out. Synchronous - watch the 6-min
   * GAS execution cap if you call this from a web-app entry point.
   *
   * opts: timeoutMs (default 120000), intervalMs (default 1000).
   */
  function poll(id, opts) {
    opts = opts || {};
    const timeoutMs = opts.timeoutMs || DEFAULT_TIMEOUT_MS;
    const intervalMs = opts.intervalMs || DEFAULT_INTERVAL_MS;
    const start = Date.now();
    let started = false;
    while (Date.now() - start < timeoutMs) {
      const s = status(id);
      if (s.status === 'done' || s.status === 'error') return s;
      if (s.status === 'processing') started = true;
      // Another caller's append replaced the row after submit confirmed it. A
      // tools row that had started is not added again: it may have side effects.
      const row = submitted[id];
      if (s.status === 'missing' && row && !(started && row[9])) appendAndConfirm_(sheet_(), row);
      Utilities.sleep(intervalMs);
    }
    return { status: 'timeout' };
  }

  /**
   * Fail a job that no worker has picked up yet ("cancelled by caller").
   * Returns true if the row was cancelled, false if it is missing, already
   * claimed or already finished. Best effort: a worker claiming at the same
   * moment may still run it, and then the row ends as done.
   */
  function cancel(id) {
    const sh = sheet_();
    const hit = readRow_(sh, id);
    if (!hit) return false;
    const v = hit.values;
    if (String(v[2] || '').toLowerCase() !== 'pending' || v[6]) return false;
    sh.getRange(hit.row, 6).setValue(new Date().toISOString());
    sh.getRange(hit.row, 9).setValue('cancelled by caller');
    sh.getRange(hit.row, 3).setValue('error');
    SpreadsheetApp.flush();
    return true;
  }

  /**
   * Convenience: submit + poll in one call.
   *
   * opts.expireOnTimeout: true when the answer is worthless after the wait is
   * over. The row then carries expiresAt = now + timeoutMs, and a still-pending
   * row is cancelled when the wait times out. Off by default: without it a
   * timed-out job stays queued and can be polled again.
   */
  function ask(prompt, opts) {
    opts = opts || {};
    let submitOpts = opts;
    if (opts.expireOnTimeout && !opts.expiresAt) {
      const deadline = new Date(Date.now() + (opts.timeoutMs || DEFAULT_TIMEOUT_MS));
      submitOpts = Object.assign({}, opts, { expiresAt: deadline });
    }
    const id = submit(prompt, submitOpts);
    const result = poll(id, opts);
    if (result.status === 'timeout' && opts.expireOnTimeout) {
      try {
        cancel(id);
      } catch (e) {
        console.warn('ClaudeQueue: cancel after timeout failed: ' + e.message);
      }
    }
    return result;
  }

  return { submit, status, poll, ask, cancel };
})();

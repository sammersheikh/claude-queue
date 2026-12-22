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

  // Row number of the job with this id, or 0. Searches column A only, so the
  // multi-KB prompt and response cells are never loaded.
  function findRow_(sh, id) {
    const last = sh.getLastRow();
    if (last < 2 || !id) return 0;
    const cell = sh.getRange(2, 1, last - 1, 1)
      .createTextFinder(String(id))
      .matchEntireCell(true)
      .matchCase(true)
      .findNext();
    return cell ? cell.getRow() : 0;
  }

  // { row, values } for the id, or null. The row can move between the search
  // and the read (old rows get archived), so the id is checked and the lookup
  // retried once.
  function readRow_(sh, id) {
    for (let attempt = 0; attempt < 2; attempt++) {
      const row = findRow_(sh, id);
      if (!row) return null;
      const values = sh.getRange(row, 1, 1, COLUMN_COUNT).getValues()[0];
      if (String(values[0]) === String(id)) return { row: row, values: values };
    }
    return null;
  }

  /**
   * Append a prompt to the queue. Returns the row id.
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
    sheet_().appendRow([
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
    ]);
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
    while (Date.now() - start < timeoutMs) {
      const s = status(id);
      if (s.status === 'done' || s.status === 'error') return s;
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

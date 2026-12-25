'use strict';

const { spawn } = require('child_process');

const GWS_BIN = process.env.GWS_BIN || 'gws';

// 10s (was 30s): a healthy gws call is ~0.4s. When the Sheets read quota is
// throttling, gws retries with backoff and can hang for the full timeout. The
// poll loop is single-flight, so one hung read freezes the whole worker. Fail
// fast and let the next tick retry instead of blocking for 30s.
// Error text names the call but never the request body: a timed out write would
// otherwise copy a whole response (or prompt) into the log or the row's error.
function describeCall(args) {
  const body = args.indexOf('--json');
  return (body < 0 ? args : args.slice(0, body)).join(' ');
}

// gws prints this to stderr ahead of the real error. Left in, it is the only
// line of a failed call that the log or a row's error shows.
const BANNER_RE = /^Using keyring backend: .*(\r?\n|$)/gm;

// cwd: gws only writes a download inside its working folder.
// children: a Set that holds a kill handle while the call runs (shutdown).
function runGws(args, { timeoutMs = 10000, cwd, children } = {}) {
  return new Promise((resolve, reject) => {
    // Its own process group: the installed `gws` is a Node wrapper around the
    // real binary, and killing only the wrapper leaves a write running that can
    // land long after it was reported as timed out.
    const child = spawn(GWS_BIN, args, { stdio: ['ignore', 'pipe', 'pipe'], detached: true, cwd });
    const handle = {
      kill() {
        try {
          process.kill(-child.pid, 'SIGKILL');
        } catch (e) {
          child.kill('SIGKILL');
        }
      },
    };
    if (children) children.add(handle);
    const finished = () => {
      clearTimeout(timer);
      if (children) children.delete(handle);
    };
    // Decode as UTF-8 across chunks so a multi-byte character split between
    // two reads is not turned into replacement characters.
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    let stdout = '';
    let stderr = '';
    const timer = setTimeout(() => {
      handle.kill();
      reject(new Error(`gws ${describeCall(args)} timed out after ${timeoutMs}ms`));
    }, timeoutMs);
    child.stdout.on('data', (d) => (stdout += d));
    child.stderr.on('data', (d) => (stderr += d));
    child.on('error', (err) => {
      finished();
      reject(err);
    });
    child.on('close', (code) => {
      finished();
      if (code !== 0) {
        let apiError = {};
        try {
          apiError = JSON.parse(stdout).error || {};
        } catch (e) {
          // not an API error
        }
        const said = stderr.replace(BANNER_RE, '').trim();
        const error = new Error(said || apiError.message || `gws exited ${code}`);
        error.apiCode = apiError.code; // e.g. 400, 429, 503
        return reject(error);
      }
      try {
        resolve(stdout.trim() ? JSON.parse(stdout) : {});
      } catch (e) {
        reject(new Error(`gws returned non-JSON output: ${stdout.slice(0, 200)}`));
      }
    });
  });
}

async function valuesGet(spreadsheetId, range, { timeoutMs, params } = {}) {
  const res = await runGws([
    'sheets', 'spreadsheets', 'values', 'get',
    '--params', JSON.stringify({ spreadsheetId, range, ...params }),
    '--format', 'json',
  ], { timeoutMs });
  return res.values || [];
}

// Several ranges in one call. Returns one values array per range, in order.
async function valuesBatchGet(spreadsheetId, ranges, { timeoutMs } = {}) {
  const res = await runGws([
    'sheets', 'spreadsheets', 'values', 'batchGet',
    '--params', JSON.stringify({ spreadsheetId, ranges }),
    '--format', 'json',
  ], { timeoutMs });
  return ranges.map((_, i) => ((res.valueRanges || [])[i] || {}).values || []);
}

// Tab properties: [{ sheetId, title, gridProperties: { rowCount, columnCount } }].
async function sheetProperties(spreadsheetId) {
  const res = await runGws([
    'sheets', 'spreadsheets', 'get',
    '--params', JSON.stringify({ spreadsheetId, fields: 'sheets.properties' }),
    '--format', 'json',
  ], { timeoutMs: 30000 });
  return (res.sheets || []).map((s) => s.properties);
}

// Structural changes (add a tab, delete rows).
async function batchUpdate(spreadsheetId, requests) {
  return runGws([
    'sheets', 'spreadsheets', 'batchUpdate',
    '--params', JSON.stringify({ spreadsheetId }),
    '--json', JSON.stringify({ requests }),
    '--format', 'json',
  ], { timeoutMs: 60000 });
}

async function valuesBatchUpdate(spreadsheetId, data, { timeoutMs } = {}) {
  return runGws([
    'sheets', 'spreadsheets', 'values', 'batchUpdate',
    '--params', JSON.stringify({ spreadsheetId }),
    '--json', JSON.stringify({ valueInputOption: 'RAW', data }),
    '--format', 'json',
  ], { timeoutMs });
}

async function valuesAppend(spreadsheetId, range, values, { timeoutMs } = {}) {
  return runGws([
    'sheets', 'spreadsheets', 'values', 'append',
    '--params', JSON.stringify({
      spreadsheetId,
      range,
      valueInputOption: 'RAW',
      insertDataOption: 'INSERT_ROWS',
    }),
    '--json', JSON.stringify({ values }),
    '--format', 'json',
  ], { timeoutMs });
}

module.exports = {
  runGws, describeCall, valuesGet, valuesBatchGet, valuesBatchUpdate, valuesAppend,
  sheetProperties, batchUpdate,
};

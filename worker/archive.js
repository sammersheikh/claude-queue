'use strict';
// Moves old finished rows from the Queue tab to the Archive tab.
//
//   node archive.js            dry run, changes nothing
//   node archive.js --apply    needs the worker stopped (or use AUTO_ARCHIVE=1)
//
// Only the unbroken run of eligible rows at the top of the queue is moved:
// done or error, created more than 30 days ago. Rows are copied, read back and
// compared before anything is deleted, and a re-run after a crash skips what is
// already in the Archive tab.
//
// WARNING: shrinking the sheet breaks clients whose ClaudeQueue copy does not
// flush() before reading (see README). Update them all first.

if (require.main === module) require('dotenv').config();
const gws = require('./gws');
const lock = require('./lock');

const DEFAULT_DAYS = 30;
const READ_ROWS = 100;           // rows per read call (reads are quota limited)
const APPEND_BYTES = 200 * 1000; // gws takes the body as an argument (1 MB limit)
const MAX_ROW_BYTES = 900 * 1000;
const READ_OPTS = {
  timeoutMs: 60000,
  params: { valueRenderOption: 'UNFORMATTED_VALUE', dateTimeRenderOption: 'FORMATTED_STRING' },
};

function columnLetter(n) {
  let s = '';
  for (let i = n; i > 0; i = Math.floor((i - 1) / 26)) s = String.fromCharCode(65 + ((i - 1) % 26)) + s;
  return s;
}

// The API omits trailing empty cells.
function pad(row, width) {
  return Array.from({ length: width }, (_, i) => (row && row[i] !== undefined ? row[i] : ''));
}

const sameRow = (a, b) => a.length === b.length && a.every((cell, i) => String(cell) === String(b[i]));
const bytes = (value) => Buffer.byteLength(JSON.stringify(value));

async function readRows(sheets, sheetId, tab, first, last, width) {
  const out = [];
  for (let from = first; from <= last; from += READ_ROWS) {
    const to = Math.min(last, from + READ_ROWS - 1);
    const values = await sheets.valuesGet(sheetId, `${tab}!A${from}:${columnLetter(width)}${to}`, READ_OPTS);
    for (let i = 0; i <= to - from; i++) out.push(pad(values[i], width));
  }
  return out;
}

// Copies of the given rows already in the Archive tab. Returns the rows that
// have none. Each archived copy accounts for one source row only.
async function missingFromArchive(sheets, sheetId, tab, rows, width) {
  const ids = await sheets.valuesGet(sheetId, `${tab}!A:A`, READ_OPTS);
  const wanted = new Set(rows.map((r) => String(r[0])));
  const candidates = [];
  for (let i = 1; i < ids.length; i++) {
    if (ids[i] && wanted.has(String(ids[i][0]))) candidates.push(i + 1);
  }

  const found = new Map(); // id -> unclaimed archived rows
  for (let i = 0; i < candidates.length;) {
    let j = i;
    while (j + 1 < candidates.length && candidates[j + 1] === candidates[j] + 1) j++;
    for (const row of await readRows(sheets, sheetId, tab, candidates[i], candidates[j], width)) {
      const key = String(row[0]);
      if (!found.has(key)) found.set(key, []);
      found.get(key).push(row);
    }
    i = j + 1;
  }

  return rows.filter((row) => {
    const copies = found.get(String(row[0])) || [];
    const at = copies.findIndex((c) => sameRow(c, row));
    if (at < 0) return true;
    copies.splice(at, 1);
    return false;
  });
}

async function ensureArchiveTab(sheets, sheetId, tabs, archiveName, header, log) {
  const width = header.length;
  if (!tabs.some((t) => t.title === archiveName)) {
    await sheets.batchUpdate(sheetId, [{ addSheet: { properties: {
      title: archiveName,
      gridProperties: { rowCount: 2, columnCount: width, frozenRowCount: 1 },
    } } }]);
    log(`created tab ${archiveName}`);
  }
  const range = `${archiveName}!A1:${columnLetter(width)}1`;
  const current = (await sheets.valuesGet(sheetId, range, READ_OPTS))[0];
  if (!current || !current.length) {
    await sheets.valuesBatchUpdate(sheetId, [{ range, values: [header] }]);
  } else if (!sameRow(pad(current, width), header)) {
    throw new Error(`tab ${archiveName} has a different header from the queue; not archiving`);
  }
}

async function runArchive({
  sheets = gws,
  sheetId,
  sheetName = 'Queue',
  archiveName = 'Archive',
  olderThanDays = DEFAULT_DAYS,
  maxRows = Infinity,
  apply = false,
  now = () => Date.now(),
  log = console.log,
  shouldStop = () => false,
}) {
  const tabs = await sheets.sheetProperties(sheetId);
  const queue = tabs.find((t) => t.title === sheetName);
  if (!queue) throw new Error(`tab ${sheetName} not found`);
  const width = queue.gridProperties.columnCount;
  const cutoff = now() - olderThanDays * 86400000;
  const eligible = (status, created) =>
    ['done', 'error'].includes(String(status || '').toLowerCase()) && Date.parse(created) < cutoff;

  // Status and created_at alone decide how far the eligible run goes.
  const head = await sheets.valuesGet(sheetId, `${sheetName}!C2:D`, READ_OPTS);
  let count = 0;
  while (count < head.length && head[count] && eligible(head[count][0], head[count][1])) count++;
  // Sheets refuses to delete every row below the frozen header.
  count = Math.max(0, Math.min(count, queue.gridProperties.rowCount - 2, maxRows));

  let rows = count ? await readRows(sheets, sheetId, sheetName, 2, count + 1, width) : [];
  const stopAt = rows.findIndex((r) => !r[0] || !eligible(r[2], r[3]) || bytes(r) > MAX_ROW_BYTES);
  if (stopAt >= 0) rows = rows.slice(0, stopAt);

  const summary = {
    eligible: rows.length,
    moved: 0,
    bytes: rows.reduce((n, r) => n + bytes(r), 0),
    oldest: rows.length ? rows[0][3] : '',
    newest: rows.length ? rows[rows.length - 1][3] : '',
  };
  if (!apply || !rows.length) return summary;

  const header = pad((await sheets.valuesGet(sheetId, `${sheetName}!A1:${columnLetter(width)}1`, READ_OPTS))[0], width);
  await ensureArchiveTab(sheets, sheetId, tabs, archiveName, header, log);

  const toAppend = await missingFromArchive(sheets, sheetId, archiveName, rows, width);
  for (let i = 0; i < toAppend.length;) {
    if (shouldStop()) throw new Error('stopped before the delete; nothing was removed');
    const chunk = [toAppend[i++]];
    let size = bytes(chunk[0]);
    while (i < toAppend.length && size + bytes(toAppend[i]) <= APPEND_BYTES) {
      size += bytes(toAppend[i]);
      chunk.push(toAppend[i++]);
    }
    await sheets.valuesAppend(sheetId, `${archiveName}!A1`, chunk, { timeoutMs: 60000 });
    log(`appended ${i} of ${toAppend.length}`);
  }

  const unverified = await missingFromArchive(sheets, sheetId, archiveName, rows, width);
  if (unverified.length) {
    throw new Error(`${unverified.length} rows did not read back from ${archiveName}; nothing was removed`);
  }
  if (shouldStop()) throw new Error('stopped before the delete; nothing was removed');

  const ids = await sheets.valuesGet(sheetId, `${sheetName}!A2:A${rows.length + 1}`, READ_OPTS);
  if (ids.length !== rows.length || rows.some((r, i) => String((ids[i] || [])[0]) !== String(r[0]))) {
    throw new Error('queue rows changed while archiving; nothing was removed');
  }
  await sheets.batchUpdate(sheetId, [{ deleteDimension: { range: {
    sheetId: queue.sheetId, dimension: 'ROWS', startIndex: 1, endIndex: rows.length + 1,
  } } }]);
  summary.moved = rows.length;
  return summary;
}

async function main() {
  const sheetId = process.env.SHEET_ID;
  if (!sheetId) throw new Error('Missing required env var: SHEET_ID');
  const apply = process.argv.includes('--apply');
  const sheetName = process.env.SHEET_NAME || 'Queue';

  const holder = lock.lockHolder();
  if (apply) {
    if (holder) throw new Error(`a worker is running (pid ${holder}); stop it, or set AUTO_ARCHIVE=1 instead`);
    lock.takeLock(); // a worker started meanwhile will exit until we are done
    // The lock is per folder, so also refuse if a worker elsewhere looks busy.
    const rows = await gws.valuesGet(sheetId, `${sheetName}!C2:D`, READ_OPTS);
    if (rows.some((r) => r[0] === 'processing' && Date.now() - Date.parse(r[1]) < 15 * 60000)) {
      throw new Error('a recent row is still processing; is a worker running from another folder?');
    }
  }

  const summary = await runArchive({ sheetId, sheetName, apply });
  console.log(`${apply ? 'moved' : 'dry run, would move'} ${apply ? summary.moved : summary.eligible} rows ` +
    `(${(summary.bytes / 1e6).toFixed(2)} MB)` +
    (summary.eligible ? `, created ${summary.oldest} to ${summary.newest}` : ''));
  if (!apply) console.log('run again with --apply to move them');
}

if (require.main === module) {
  main().catch((e) => {
    console.error(e.message || e);
    process.exit(1);
  });
}

module.exports = { runArchive, columnLetter };

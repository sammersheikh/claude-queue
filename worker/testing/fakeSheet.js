'use strict';
// In-memory stand-in for the gws.js functions, close enough to the Sheets API:
// trailing empty cells and rows are omitted, and a row past the grid is an error.

const HEADER = ['id', 'prompt', 'status', 'created_at', 'response', 'completed_at',
  'claimed_by', 'model', 'error_message', 'tools', 'progress', 'context'];

const colIndex = (letters) => [...letters].reduce((n, c) => n * 26 + c.charCodeAt(0) - 64, 0) - 1;

function parse(range) {
  const [tab, ref] = range.split('!');
  const [a, b] = ref.split(':');
  const cell = (s) => {
    const m = /^([A-Z]+)(\d*)$/.exec(s);
    return { col: colIndex(m[1]), row: m[2] ? Number(m[2]) : null };
  };
  const from = cell(a);
  const to = b ? cell(b) : from;
  return { tab, from, to };
}

function fakeSheet(queueRows = []) {
  const tabs = { Queue: { id: 1, rows: [HEADER.slice(), ...queueRows] } };
  const calls = [];
  const failures = [];
  const hooks = {};

  function step(op, detail) {
    calls.push({ op, detail });
    const i = failures.findIndex((f) => f.op === op && f.match(detail));
    if (i >= 0) {
      const f = failures[i];
      if (--f.times <= 0) failures.splice(i, 1);
      throw Object.assign(new Error(f.message), f.extra);
    }
  }

  function get(range) {
    const { tab, from, to } = parse(range);
    const rows = tabs[tab].rows;
    const first = from.row || 1;
    if (first > Math.max(rows.length, 1) && from.row && from.row === to.row) throw new Error('Range exceeds grid limits');
    const last = Math.min(to.row || rows.length, rows.length);
    const out = [];
    for (let r = first; r <= last; r++) {
      const line = [];
      for (let c = from.col; c <= to.col; c++) line.push(rows[r - 1][c] === undefined ? '' : rows[r - 1][c]);
      while (line.length && line[line.length - 1] === '') line.pop();
      out.push(line);
    }
    while (out.length && !out[out.length - 1].length) out.pop();
    return out;
  }

  const api = {
    async valuesGet(_id, range) {
      step('get', range);
      const result = get(range);
      if (hooks.afterGet) hooks.afterGet(range);
      return result;
    },
    async valuesBatchGet(_id, ranges) {
      step('batchGet', ranges.join(','));
      return ranges.map(get);
    },
    async valuesBatchUpdate(_id, data) {
      step('update', data.map((d) => d.range).join(','));
      for (const { range, values } of data) {
        const { tab, from } = parse(range);
        const rows = tabs[tab].rows;
        values.forEach((line, i) => {
          const r = from.row - 1 + i;
          while (rows.length <= r) rows.push([]);
          line.forEach((v, j) => { rows[r][from.col + j] = v; });
        });
      }
      // Throwing here is a write that lands but is reported as failed.
      if (hooks.afterUpdate) hooks.afterUpdate(data.map((d) => d.range).join(','));
    },
    async valuesAppend(_id, range, values) {
      step('append', values.map((v) => v[0]).join(','));
      const { tab } = parse(range);
      for (const line of values) tabs[tab].rows.push(hooks.onAppend ? hooks.onAppend(line.slice()) : line.slice());
    },
    async sheetProperties() {
      return Object.entries(tabs).map(([title, t]) => ({
        title, sheetId: t.id,
        gridProperties: { rowCount: t.rows.length, columnCount: HEADER.length },
      }));
    },
    async batchUpdate(_id, requests) {
      for (const req of requests) {
        if (req.addSheet) {
          step('addSheet', req.addSheet.properties.title);
          tabs[req.addSheet.properties.title] = { id: 2, rows: [] };
        } else {
          const { sheetId, startIndex, endIndex } = req.deleteDimension.range;
          step('delete', `${startIndex}:${endIndex}`);
          const tab = Object.values(tabs).find((t) => t.id === sheetId);
          tab.rows.splice(startIndex, endIndex - startIndex);
        }
      }
    },
  };

  return {
    api,
    tabs,
    calls,
    hooks,
    rows: tabs.Queue.rows,
    // The row holding this id, as an object keyed by header name.
    row(id) {
      const line = tabs.Queue.rows.find((r) => r[0] === id);
      return line && Object.fromEntries(HEADER.map((h, i) => [h, line[i] === undefined ? '' : line[i]]));
    },
    fail(op, { match = () => true, times = 1, message = `${op} failed`, ...extra } = {}) {
      failures.push({ op, match, times, message, extra });
    },
  };
}

// A queue row. Fields not given are blank.
function job(id, fields = {}) {
  const row = HEADER.map(() => '');
  const all = { id, prompt: `prompt ${id}`, status: 'pending', created_at: new Date().toISOString(), ...fields };
  for (const [key, value] of Object.entries(all)) {
    row[HEADER.indexOf(key)] = key === 'context' && typeof value !== 'string' ? JSON.stringify(value) : value;
  }
  return row;
}

module.exports = { fakeSheet, job, HEADER };

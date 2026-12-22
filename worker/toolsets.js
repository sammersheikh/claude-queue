'use strict';
// Host-registered toolsets. A queue row only NAMES one (context
// {"toolset": "<name>"}); the MCP server it starts, the tools it may call and
// the system prompt all come from a file on this machine, so nothing in the
// sheet can widen what a row is able to do.
const fs = require('fs');
const path = require('path');

const TOOLSET_NAME_RE = /^[a-z0-9-]{1,40}$/;
const TOOL_NAME_RE = /^[A-Za-z0-9_-]{1,64}$/;
const EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max'];
const DEFAULT_TIMEOUT_SEC = 120;

const toolsetsFile = (env = process.env) => env.TOOLSETS_FILE || path.join(__dirname, 'toolsets.json');

const isText = (v) => typeof v === 'string' && v.length > 0;

// Read on every call, so edits apply to the next row without a restart. Throws
// for anything short of a complete, well formed entry: the row then errors.
function loadToolset(name, file = toolsetsFile()) {
  const bad = (why) => new Error(`toolset "${name}" is not available: ${why}`);
  if (!TOOLSET_NAME_RE.test(String(name))) throw bad('invalid name');

  let all;
  try {
    all = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (e) {
    throw bad('the toolsets file is missing or unreadable');
  }
  if (!all || !Object.prototype.hasOwnProperty.call(all, name)) throw bad('unknown toolset');

  const t = all[name] || {};
  if (!isText(t.command)) throw bad('command is missing');
  const args = t.args === undefined ? [] : t.args;
  if (!Array.isArray(args) || !args.every((a) => typeof a === 'string')) throw bad('args must be strings');
  if (!Array.isArray(t.allow) || !t.allow.length || !t.allow.every((a) => TOOL_NAME_RE.test(a))) {
    throw bad('allow must list tool names');
  }
  if (t.systemPrompt !== undefined && typeof t.systemPrompt !== 'string') throw bad('systemPrompt must be text');
  if (t.effort !== undefined && !EFFORTS.includes(t.effort)) throw bad('unknown effort');
  const timeoutSec = t.timeoutSec === undefined ? DEFAULT_TIMEOUT_SEC : t.timeoutSec;
  if (!Number.isFinite(timeoutSec) || timeoutSec <= 0) throw bad('timeoutSec must be a positive number');

  return {
    name, command: t.command, args, allow: t.allow,
    systemPrompt: t.systemPrompt || '', effort: t.effort || '', timeoutSec,
  };
}

module.exports = { TOOLSET_NAME_RE, loadToolset, toolsetsFile };

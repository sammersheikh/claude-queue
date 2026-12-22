'use strict';

const MAX_PROGRESS_CHARS = 200;

function truncate(s) {
  const oneLine = String(s).replace(/\s+/g, ' ').trim();
  if (oneLine.length <= MAX_PROGRESS_CHARS) return oneLine;
  return oneLine.slice(0, MAX_PROGRESS_CHARS - 1) + '…';
}

function summarizeToolUse(block) {
  const name = block.name || 'tool';
  const input = block.input || {};
  const detail = input.command || input.file_path || JSON.stringify(input);
  return truncate(`Running ${name}: ${detail}`);
}

function summarizeToolResult(block) {
  const content = typeof block.content === 'string'
    ? block.content
    : JSON.stringify(block.content || '');
  return truncate(`Got tool result (${content.length} chars)`);
}

function summarizeAssistantText(block) {
  return truncate(`Thinking: ${block.text || ''}`);
}

function parseEvent(line) {
  if (!line || !line.trim()) return null;
  let evt;
  try {
    evt = JSON.parse(line);
  } catch (e) {
    return null;
  }
  if (!evt || typeof evt !== 'object') return null;

  if (evt.type === 'system') return null;

  if (evt.type === 'assistant' && evt.message && Array.isArray(evt.message.content)) {
    for (const block of evt.message.content) {
      // tool_use takes priority; text blocks in the same message are intentionally dropped.
      if (block && block.type === 'tool_use') {
        return { kind: 'progress', message: summarizeToolUse(block) };
      }
      if (block && block.type === 'text') {
        return { kind: 'progress', message: summarizeAssistantText(block) };
      }
    }
    return null;
  }

  if (evt.type === 'user' && evt.message && Array.isArray(evt.message.content)) {
    for (const block of evt.message.content) {
      if (block && block.type === 'tool_result') {
        return { kind: 'progress', message: summarizeToolResult(block) };
      }
    }
    return null;
  }

  if (evt.type === 'result') {
    if (evt.subtype === 'success') {
      return { kind: 'final', text: String(evt.result || '') };
    }
    const msg = evt.error || evt.subtype || 'claude result error';
    return { kind: 'error', message: String(msg) };
  }

  return null;
}

// ---------------------------------------------------------------------------
// Toolset rows: partial messages in, a progress snapshot out.
// ---------------------------------------------------------------------------

const MAX_STEPS = 12;
const MAX_LABEL_CHARS = 80;
const MAX_TEXT_CHARS = 12000;

// Short human-readable summary of a tool call's arguments, for example
// "shipments, 2026-12-18". Knows the common argument names and otherwise joins
// the plain values.
function stepLabel(input) {
  const args = input && typeof input === 'object' ? input : {};
  const parts = [];
  const add = (v) => {
    if (typeof v === 'string' || typeof v === 'number') {
      const t = String(v).replace(/[\u0000-\u001f\u007f]+/g, ' ').replace(/\s+/g, ' ').trim();
      if (t) parts.push(t);
    }
  };
  add(args.dataset);
  add(args.text);
  add(args.query);
  const { date_from: from, date_to: to } = args;
  if (from && to) add(from === to ? from : `${from} to ${to}`);
  else if (from) add(`from ${from}`);
  else if (to) add(`to ${to}`);
  if (Array.isArray(args.filters)) {
    for (const f of args.filters) {
      if (!f || !f.field) continue;
      const value = Array.isArray(f.value) ? f.value.join(' or ') : f.value;
      if (value === undefined || value === null) add(`${f.field} ${f.op || ''}`);
      else add(!f.op || f.op === 'eq' ? `${f.field}=${value}` : `${f.field} ${f.op} ${value}`);
    }
  }
  if (args.group_by) add(`by ${args.group_by}`);
  if (!parts.length) Object.values(args).forEach(add);
  const label = parts.join(', ');
  return label.length > MAX_LABEL_CHARS ? `${label.slice(0, MAX_LABEL_CHARS - 3).toWellFormed()}...` : label;
}

// Returns a function taking one stream-json line and giving back:
//   { kind: 'init', tools, servers }
//   { kind: 'progress', progress: { v: 1, steps, text } }
//   { kind: 'final', text } / { kind: 'error', message }
// or null. `text` is the current assistant message only, so narration before a
// tool call does not stick.
function createToolsetStream(server) {
  const prefix = `mcp__${server}__`;
  const steps = [];
  let text = '';
  let call = null; // the tool_use block being streamed

  const progress = () => ({ kind: 'progress', progress: { v: 1, steps: steps.slice(), text } });

  function streamEvent(e) {
    if (e.type === 'message_start') {
      text = '';
    } else if (e.type === 'content_block_start' && e.content_block && e.content_block.type === 'tool_use') {
      text = '';
      call = { index: e.index, name: String(e.content_block.name || 'tool'), json: '' };
    } else if (e.type === 'content_block_delta' && e.delta) {
      if (e.delta.type === 'input_json_delta' && call && call.index === e.index) {
        call.json += e.delta.partial_json || '';
      } else if (e.delta.type === 'text_delta' && text.length < MAX_TEXT_CHARS) {
        text = (text + (e.delta.text || '')).slice(0, MAX_TEXT_CHARS);
        return progress();
      }
    } else if (e.type === 'content_block_stop' && call && call.index === e.index) {
      let input = {};
      try {
        input = JSON.parse(call.json || '{}');
      } catch (_) {
        // incomplete arguments: no label
      }
      const tool = call.name.startsWith(prefix) ? call.name.slice(prefix.length) : call.name;
      steps.push({ tool, label: stepLabel(input) });
      if (steps.length > MAX_STEPS) steps.shift();
      call = null;
      return progress();
    }
    return null;
  }

  return function handle(line) {
    let evt;
    try {
      evt = JSON.parse(line);
    } catch (e) {
      return null;
    }
    if (!evt || typeof evt !== 'object' || evt.parent_tool_use_id) return null;
    if (evt.type === 'system' && evt.subtype === 'init') {
      return { kind: 'init', tools: evt.tools || [], servers: evt.mcp_servers || [] };
    }
    if (evt.type === 'stream_event' && evt.event) return streamEvent(evt.event);
    if (evt.type === 'result') {
      if (evt.subtype === 'success' && !evt.is_error) return { kind: 'final', text: String(evt.result || '') };
      const why = evt.error || (evt.is_error && evt.result) || evt.subtype || 'claude result error';
      return { kind: 'error', message: String(why) };
    }
    return null;
  };
}

module.exports = { parseEvent, createToolsetStream, stepLabel };

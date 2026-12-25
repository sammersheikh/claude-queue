'use strict';
const { TOOLSET_NAME_RE } = require('./toolsets');
const { TOOLSET_SYSTEM_PROMPT } = require('./guard');
// Builds the `claude` CLI argument list for one queue row. Pure, so it is
// node-tested (claudeArgs.test.js).
//
// tools    - the row's tools column. Non-empty: tool use with that allowlist,
//            auto-approved, streamed as JSON for the progress column.
// noTools  - from the row's context JSON (`{"noTools": true}`). Only applies
//            when tools is empty: disables every built-in tool and ignores the
//            user's MCP servers, so a row built from untrusted text (a coworker
//            typing into a help chat) cannot read files, run commands or reach
//            Gmail/Slack through the host's Claude Code settings.
// fullSettings - `{"fullSettings": true}`: a row without tools runs with the
//            host user's own Claude Code settings, tools and MCP servers. Without
//            it, a row that names no tools or toolset is plain: no tools, no MCP
//            servers, no setting sources and no saved transcript. Its text
//            often comes from outside, so access has to be asked for.
// isolated - from the row's context JSON (`{"isolated": true}`). Loads no
//            setting sources (`--setting-sources ""`), so Sammer's global
//            CLAUDE.md, memory and personal settings never reach the model.
//            For rows whose output goes to coworkers (Jira tickets, shared
//            docs). Keeps subscription auth, unlike --bare. Any row type.
//            The worker also passes systemPrompt for these rows (see guard.js).
// noLocalFallback - `{"noLocalFallback": true}`: a claude failure errors the
//            row instead of retrying on the local model.
// expiresAt - `{"expiresAt": "<ISO time>"}`: a row still pending after this is
//            failed instead of run.
// toolset  - `{"toolset": "<name>"}`: run as a read-only agent whose only tools
//            are the MCP tools of that host-registered toolset (toolsets.js).
//            opts.toolset here is the loaded host entry, never row text.
// image    - the row named a picture (`{"imageFileId": "..."}`). The picture and
//            the prompt go to claude on stdin (imageInput), and no tool or MCP
//            server is ever enabled.

// Argument list for a toolset row. No built-in tools, no other MCP servers, no
// user settings, and no bypassPermissions: only the listed MCP tools are
// pre-approved. `--` keeps the prompt from being read as one more tool name.
function buildToolsetArgs(prompt, model, toolset) {
  const args = ['-p'];
  if (model) args.push('--model', model);
  args.push('--setting-sources', '');
  args.push('--system-prompt', toolset.systemPrompt || TOOLSET_SYSTEM_PROMPT);
  args.push('--tools', '');
  args.push('--strict-mcp-config');
  args.push('--mcp-config', JSON.stringify({
    mcpServers: { [toolset.name]: { type: 'stdio', command: toolset.command, args: toolset.args } },
  }));
  args.push('--allowed-tools', ...toolset.allow.map((tool) => `mcp__${toolset.name}__${tool}`));
  args.push('--output-format', 'stream-json', '--verbose', '--include-partial-messages');
  args.push('--no-session-persistence');
  if (toolset.effort) args.push('--effort', toolset.effort);
  args.push('--', prompt);
  return args;
}

// Plain rows no longer load the host's CLAUDE.md, so its writing rules are
// repeated here for text that goes on to people.
const PLAIN_STYLE_PROMPT = 'Unless the prompt asks for something else: no emojis, no em-dashes and no en-dashes.';

function buildClaudeArgs(prompt, model, opts) {
  opts = opts || {};
  const tools = opts.image ? '' : opts.tools || '';
  if (opts.toolset) {
    if (opts.image) throw new Error('a row cannot have both a toolset and an image');
    if (tools) throw new Error('a row cannot have both a tools column and a toolset');
    return buildToolsetArgs(prompt, model, opts.toolset);
  }
  const args = ['-p'];
  if (model) args.push('--model', model);
  if (opts.isolated) args.push('--setting-sources', '');
  if (opts.systemPrompt) args.push('--system-prompt', opts.systemPrompt);
  if (tools) {
    args.push('--allowed-tools', tools);
    args.push('--permission-mode', 'bypassPermissions');
    args.push('--output-format', 'stream-json');
    args.push('--verbose');
  } else {
    if (!opts.fullSettings) {
      if (!opts.isolated) {
        args.push('--setting-sources', '');
        args.push('--append-system-prompt', PLAIN_STYLE_PROMPT);
      }
      args.push('--no-session-persistence');
    }
    // noTools and pictures keep tools off even with fullSettings.
    if (opts.noTools || opts.image || !opts.fullSettings) {
      args.push('--tools', '');
      args.push('--strict-mcp-config');
    }
  }
  if (opts.image) {
    args.push('--input-format', 'stream-json', '--output-format', 'stream-json', '--verbose');
  } else {
    // `--` so a prompt that starts with "-" is not read as an option.
    args.push('--', prompt);
  }
  return args;
}

// The one stdin line of a picture row: a user message holding both.
function imageInput(prompt, image) {
  return `${JSON.stringify({
    type: 'user',
    message: {
      role: 'user',
      content: [
        { type: 'image', source: { type: 'base64', media_type: image.mediaType, data: image.data } },
        { type: 'text', text: prompt },
      ],
    },
  })}\n`;
}

// The row's context column is optional free-form JSON. Anything unparseable
// means "no flags". Flags count only when literally true; noLocalFallback,
// expiresAt, imageFileId, toolset and badToolset appear in the result only when
// set. imageFileId is passed through as it is, so a bad value errors the row
// instead of being ignored. A toolset value that is not a valid name sets
// badToolset, so the row errors instead of quietly running without its tools.
function rowFlags(contextCell) {
  const flags = { noTools: false, isolated: false };
  if (!contextCell) return flags;
  try {
    const ctx = JSON.parse(String(contextCell));
    if (!ctx) return flags;
    flags.noTools = ctx.noTools === true;
    flags.isolated = ctx.isolated === true;
    if (ctx.fullSettings === true) flags.fullSettings = true;
    if (ctx.noLocalFallback === true) flags.noLocalFallback = true;
    if (typeof ctx.expiresAt === 'string') flags.expiresAt = ctx.expiresAt;
    if (ctx.toolset !== undefined && ctx.toolset !== null && ctx.toolset !== '') {
      if (typeof ctx.toolset === 'string' && TOOLSET_NAME_RE.test(ctx.toolset)) flags.toolset = ctx.toolset;
      else flags.badToolset = true;
    }
    if (ctx.imageFileId !== undefined) flags.imageFileId = ctx.imageFileId;
  } catch (_) {
    // Not JSON: no flags.
  }
  return flags;
}

module.exports = { PLAIN_STYLE_PROMPT, buildClaudeArgs, imageInput, rowFlags };

'use strict';
// Builds the `claude` CLI argument list for one queue row. Pure, so it is
// node-tested (claudeArgs.test.js).
//
// tools    - the row's tools column. Non-empty: tool use with that allowlist,
//            auto-approved, streamed as JSON for the progress column.
// noTools  - from the row's context JSON (`{"noTools": true}`). Only applies
//            when tools is empty: disables every built-in tool and ignores the
//            user's MCP servers, so a row built from untrusted text (a coworker
//            typing into a help chat) cannot read files, run commands or reach
//            Gmail/Slack through the host's Claude Code settings. Rows without
//            the flag keep the old behaviour.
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
function buildClaudeArgs(prompt, model, opts) {
  opts = opts || {};
  const tools = opts.tools || '';
  const args = ['-p'];
  if (model) args.push('--model', model);
  if (opts.isolated) args.push('--setting-sources', '');
  if (opts.systemPrompt) args.push('--system-prompt', opts.systemPrompt);
  if (tools) {
    args.push('--allowed-tools', tools);
    args.push('--permission-mode', 'bypassPermissions');
    args.push('--output-format', 'stream-json');
    args.push('--verbose');
  } else if (opts.noTools) {
    args.push('--tools', '');
    args.push('--strict-mcp-config');
  }
  args.push(prompt);
  return args;
}

// The row's context column is optional free-form JSON. Anything unparseable
// means "no flags". Flags count only when literally true; noLocalFallback and
// expiresAt appear in the result only when set.
function rowFlags(contextCell) {
  const flags = { noTools: false, isolated: false };
  if (!contextCell) return flags;
  try {
    const ctx = JSON.parse(String(contextCell));
    if (!ctx) return flags;
    flags.noTools = ctx.noTools === true;
    flags.isolated = ctx.isolated === true;
    if (ctx.noLocalFallback === true) flags.noLocalFallback = true;
    if (typeof ctx.expiresAt === 'string') flags.expiresAt = ctx.expiresAt;
  } catch (_) {
    // Not JSON: no flags.
  }
  return flags;
}

module.exports = { buildClaudeArgs, rowFlags };

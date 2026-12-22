'use strict';
// Extra protection for rows flagged isolated, whose output coworkers see.
//
// `--setting-sources ""` hides CLAUDE.md and memory, but the CLI still puts the
// signed-in account's email (and host facts such as the working folder and OS)
// into the model's context, and there is no supported switch to drop it while
// keeping the subscription login. So: tell the model not to use host context,
// run from a folder with no username in it, and check the answer before it is
// written.
const fs = require('fs');
const os = require('os');
const path = require('path');

const ISOLATED_SYSTEM_PROMPT =
  'You are a text processing service. Do what the request asks and return only the requested ' +
  'output, with no preamble or commentary. Use any tools you were given when the request needs them. ' +
  'Context about the host machine or account (email address, username, file paths, operating ' +
  'system, date) describes the server running you, not the person who wrote the request. ' +
  'Never use or mention it.';

// Used when a toolset has no systemPrompt of its own.
const TOOLSET_SYSTEM_PROMPT =
  'You answer questions using only the tools you were given. Say when the tools do not have the ' +
  'answer instead of guessing. Context about the host machine or account (email address, ' +
  'username, file paths, operating system) describes the server running you, not the person ' +
  'asking. Never use or mention it.';

const ISOLATED_DIR_NAME = 'claude-queue-isolated';

// Neutral on purpose: os.tmpdir() on macOS is a per-user path.
function isolatedDir() {
  const base = process.platform === 'darwin' ? '/private/tmp' : '/tmp';
  const dir = path.join(base, ISOLATED_DIR_NAME);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  return dir;
}

// The signed-in account's email, from the CLI's own account file.
function accountEmail(env, home) {
  const file = env.CLAUDE_CONFIG_DIR
    ? path.join(env.CLAUDE_CONFIG_DIR, '.claude.json')
    : path.join(home, '.claude.json');
  try {
    const data = JSON.parse(fs.readFileSync(file, 'utf8'));
    return (data.oauthAccount && data.oauthAccount.emailAddress) || '';
  } catch (e) {
    return '';
  }
}

// What must not appear in an isolated answer unless the prompt already has it.
function loadHostIdentity(env = process.env, user = os.userInfo().username, home = os.homedir()) {
  const items = [];
  const add = (kind, value, word) => {
    if (value && value.length >= 3) items.push({ kind, value, word: !!word });
  };
  add('email', env.HOST_EMAIL);
  const fromFile = accountEmail(env, home);
  if (fromFile !== env.HOST_EMAIL) add('email', fromFile);
  add('claude config dir', env.CLAUDE_CONFIG_DIR || path.join(home, '.claude'));
  add('home dir', home);
  add('user path', `/Users/${user}`);
  add('username', user, true);
  return items;
}

function escapeRegex(s) {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

// A username only counts as a whole word, so a short one does not match inside
// ordinary words.
function matcher({ value, word }, flags) {
  const body = escapeRegex(value);
  return new RegExp(word ? `(?<![A-Za-z0-9])${body}(?![A-Za-z0-9])` : body, flags);
}

// Undo the escapes a model is likely to put into markdown or a link:
// name\@domain, name%40domain, name&#64;domain.
function unescaped(text) {
  return text.replace(/%40|&#0*64;|&#x0*40;|&commat;/gi, '@').replace(/\\/g, '');
}

// Kind of the first host identifier in the response that the prompt did not
// already contain, or ''. Never returns the value itself.
function findLeak(response, prompt, identity) {
  const asked = String(prompt || '');
  const answer = String(response || '');
  const askedText = `${asked}\n${unescaped(asked)}`.toLowerCase();
  for (const item of identity) {
    if (askedText.includes(item.value.toLowerCase())) continue;
    const re = matcher(item, 'i');
    if (re.test(answer) || re.test(unescaped(answer))) return item.kind;
  }
  return '';
}

const PATH_RE = /(?:~|\/(?:Users|home|private|var|tmp|opt|Volumes))(?:\/[^\s'",:;)\]}]+)+/g;
const EMAIL_RE = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g;

// Error and progress text for isolated rows: no paths, emails or host names.
function scrub(text, identity) {
  let out = String(text || '').replace(PATH_RE, '<path>').replace(EMAIL_RE, '<email>');
  for (const item of identity) out = out.replace(matcher(item, 'gi'), '<redacted>');
  return out;
}

module.exports = { ISOLATED_SYSTEM_PROMPT, TOOLSET_SYSTEM_PROMPT, isolatedDir, loadHostIdentity, findLeak, scrub };

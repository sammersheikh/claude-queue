# claude-queue

A Google Sheet is the message queue. A local Node worker polls for pending rows, runs each prompt through `claude -p`, and writes the response back. Any [Google Apps Script](https://developers.google.com/apps-script) project can submit work with one helper call.

No public endpoints, no tunnels, no API keys in code. Auth happens through the `gws` CLI OAuth session and Apps Script's native Sheet access.

```
GAS web app  ──append row──▶  Queue sheet  ◀──poll / update──  worker (your machine)
     ▲                              │                                  │
     └──────── poll status ─────────┘                                  └── claude -p
```

## Why

Apps Script can call cloud LLM APIs, but that means keys in Script Properties, per-token billing, and another vendor to manage. If you already pay for Claude Code (or Claude CLI) on a laptop that stays online, this queue lets internal tools reuse that session: submit a prompt from GAS, get a response when the worker finishes.

Good for: summarization, email drafts, classification, structured extraction.  
Not for: interactive chat, streaming UIs, or high-QPS production traffic.

## Pieces

| Path | What it is |
|------|-----------|
| `worker/worker.js` | Node process that polls the sheet and runs `claude -p` |
| `worker/submit.js` | CLI to submit a prompt and wait for the response (smoke test) |
| `worker/engine.js` | Runs a prompt on `claude -p` or the local model |
| `worker/guard.js` | Extra checks for isolated rows |
| `worker/archive.js` | Moves old finished rows to the `Archive` tab |
| `worker/image.js` | Fetches the picture for a picture row |
| `worker/gws.js` | Thin wrapper around the `gws` CLI for Sheets and Drive calls |
| `gas-library/ClaudeQueue.gs` | Drop-in Apps Script helper: `submit` / `status` / `poll` / `ask` / `cancel` |

## Sheet schema

Create a Google Sheet with a tab named `Queue` and this header row (freeze row 1):

| A | B | C | D | E | F | G | H | I | J | K | L |
|---|---|---|---|---|---|---|---|---|---|---|---|
| id | prompt | status | created_at | response | completed_at | claimed_by | model | error_message | tools | progress | context |

Status values: `pending` → `processing` → `done` | `error`.

## First-time setup

### Prerequisites

- Node.js 18+
- [Claude Code CLI](https://docs.anthropic.com/en/docs/claude-code) (`claude`) on `PATH`, authenticated
- [Google Workspace CLI (`gws`)](https://github.com/googleworkspace/cli) on `PATH`, authenticated to a Google account that can edit the queue sheet

### Worker

```sh
git clone https://github.com/sammersheikh/claude-queue.git
cd claude-queue/worker
cp .env.example .env
# Edit .env and set SHEET_ID to your queue spreadsheet ID
npm install
npm start
```

Leave the worker running. It polls every 2 seconds and runs up to 3 rows at once.

### Smoke test

In another terminal:

```sh
cd claude-queue/worker
node submit.js "say hi in one word"
```

The worker should pick up the row within a few seconds and print the response.

### Use from a GAS project

1. Copy `gas-library/ClaudeQueue.gs` into your Apps Script project.
2. In **Project Settings → Script Properties**, set:
   - `CLAUDE_QUEUE_SHEET_ID` = your queue spreadsheet ID
3. First call triggers an OAuth consent prompt for that sheet; once accepted it is silent.

```javascript
// Synchronous (blocks until done or timeout; default 2 min)
const result = ClaudeQueue.ask("summarize this: " + text);
if (result.status === 'done') Logger.log(result.response);
if (result.status === 'error') throw new Error(result.error);

// Async (preferred for web apps under the 6-minute execution cap)
const id = ClaudeQueue.submit(prompt);
// return id to the client; client polls ClaudeQueue.status(id)
```

### Waiting, giving up and expiry

`status(id)` reads column A to find the row, then that one row. It calls `SpreadsheetApp.flush()` first, because Apps Script caches reads within one run. Never remove it. `poll` checks every second. A job that times out stays queued unless you say otherwise:

```javascript
// The answer is useless after 60s: expire the row and cancel it on timeout.
ClaudeQueue.ask(prompt, { timeoutMs: 60000, expireOnTimeout: true });
ClaudeQueue.submit(prompt, { expiresAt: new Date(Date.now() + 600000) });
ClaudeQueue.cancel(id); // only a still-pending row
```

## Row flags (column L)

All opt-in. The switches count only as a literal `true`.

| Key | Effect |
|-----|--------|
| `noTools` | No built-in tools and no MCP servers |
| `isolated` | No setting sources, a replacement system prompt, a neutral working folder, and the answer is checked for host details |
| `fullSettings` | A row without `tools` runs with the host user's own Claude Code settings, tools and MCP servers. Without it such a row gets none of them. Never set it on text from outside. If the host signs in to Claude through `settings.json` rather than `claude login` or environment variables, plain rows do not see that sign-in |
| `noLocalFallback` | A claude failure errors the row instead of going to the local model |
| `expiresAt` | ISO time; a row still pending after it is errored without running |
| `imageFileId` | Drive file id of a picture the prompt is about (see Picture rows) |
| `toolset` | Name (`a-z 0-9 -`, up to 40) of a host-registered toolset. Not a literal `true` flag, see below |

**Picture rows.** The client uploads the picture to Drive as a file whose name starts with `claude-queue-image-`, readable by the worker's `gws` account, and puts its file id in `imageFileId`. The worker accepts only jpeg, png, webp or gif of at most 5 MB, downloads it to a private temp file that is removed right after reading, and sends it to `claude -p` on stdin with the prompt:

```text
claude -p --tools "" --strict-mcp-config --input-format stream-json \
  --output-format stream-json --verbose
```

(plus `--model`, and the isolated flags when set). No tools are ever enabled, so a row with both `tools` and `imageFileId` errors. There is no local fallback, and a local model name errors, because that model cannot see. A row never runs without its picture: a missing file, a wrong name, type, content or size errors it, with a message that carries no path or id. The worker does not delete the Drive file: the client owns it and should trash it once the row is finished or given up on. Update the worker before sending picture rows: an older one ignores the key and answers from the prompt alone.

**Isolated rows.** The CLI still puts the signed-in account's email, the working folder and the OS into the model's context, and there is no supported switch that removes the email while keeping a subscription login. The system prompt tells the model never to use them, and before writing, the worker looks for the account email, OS username, home folder and claude config folder in the answer. A match that was not already in the prompt is retried once (tool-use rows are not re-run), then the row errors with `blocked: response contained host details`. This is a literal text match: it does not catch a detail the model rewrites or encodes.

## Toolsets

A row that needs live data names a toolset in its context (`{"toolset": "my-app"}`). Everything else comes from `worker/toolsets.json` on the worker machine (gitignored; copy `toolsets.example.json`, or point `TOOLSETS_FILE` elsewhere): the MCP server to start (`command`, `args`), the tools it may call (`allow`), and optionally `systemPrompt`, `effort` and `timeoutSec` (default 120). The file is read for every job, so edits need no restart.

Such a row runs `claude -p` with no built-in tools (`--tools ""`), no other MCP servers, no setting sources and no `bypassPermissions`, from the neutral folder, with the isolated output guard. The worker also reads the session's start event and errors the row if any tool outside the toolset is offered or the server did not start. An unknown toolset, an invalid name or a `tools` value on the same row errors the row. There is no local model fallback.

While it runs, column K holds `{"v":1,"steps":[{"tool","label"}],"text":"..."}` (the partial answer of the current message), written at once and then at most every 1.5 s. Keep the toolset's tools read-only: these rows are handed back and re-run like plain rows.

A worker without this feature ignores `toolset`, so callers that send it should also send `noTools: true` (column J empty).

## Tool-using prompts (v2)

Callers may include a `tools` value (column J) listing a Claude Code allowlist, for example `Bash(gws sheets values get:*)`. When present, the worker invokes:

```text
claude -p --allowed-tools <tools> --permission-mode bypassPermissions \
  --output-format stream-json --verbose <prompt>
```

and streams parsed progress events into column K so callers can show live status. The final text comes from the `result` stream event and lands in column E like plain-mode responses.

Column L (`context`) is an optional JSON blob the caller can use to keep the prompt DRY (for example, a sheet ID the prompt can reference).

Tool-use prompts are still single-turn and stateless from Claude's side.

**Security:** `--permission-mode bypassPermissions` auto-approves every tool call Claude emits. Safety depends entirely on the `tools` allowlist the caller supplies. Keep it narrow (e.g. `Bash(gws sheets values get:*)`). Broad patterns like `Bash(*)` grant Claude arbitrary shell access on the worker machine. Anyone with write access to the queue sheet can enqueue work, so do not widen the sheet's share scope beyond trusted callers.

## Local model (optional)

The worker can also run prompts on a local OpenAI-compatible server instead of `claude -p`. This is useful for offline work, for prompts you would rather not send to a hosted API, and as a second engine so a row only fails when both are down.

The intended server is [PrismML's Bonsai 2 27B](https://github.com/PrismML-Eng/Bonsai-demo) on `llama-server`, but anything exposing `POST /v1/chat/completions` works.

### Routing

A row routes local when the **model** column (H) holds one of:

- `local`
- `bonsai`, `bonsai2`, `bonsai-27b`, `bonsai2-27b`, `ternary-bonsai`
- anything prefixed `local:` (e.g. `local:bonsai-27b`)

Any other value, including an empty cell, goes to `claude -p` as before.

### Fallback

Both directions are on by default, so a row errors only when both engines are unavailable:

| Direction | Env var | Behavior |
|-----------|---------|----------|
| claude to local | `LOCAL_FALLBACK_FROM_CLAUDE` | `claude -p` fails or times out, retry on the local server |
| local to claude | `LOCAL_FALLBACK_TO_CLAUDE` | local server down or errors, retry on `claude -p` |

Set either to `0` to disable. Each response is logged with the engine that produced it, so `worker.log` shows which path ran.

**Tool-use rows are claude-only.** The local path here has no tool loop, so a row with a `tools` value and a local model name is rejected rather than silently run without the allowlist. A claude tool row that fails does not fall back to local for the same reason.

### Running the server

```sh
cd ~/Projects/bonsai-demo
PORT=8091 BONSAI_CTX=32768 ./scripts/start_llama_server.sh
```

Port 8091 is the convention here because 8080 is often taken. The worker defaults to `http://127.0.0.1:8091`.

On an M5 Mac the Metal tensor-API probe can fail to compile against the OS headers. The server still runs at full Metal speed, but set `GGML_METAL_TENSOR_DISABLE=1` to skip the probe and avoid the error. `scripts/` in the demo repo and the launchd unit below both set it.

To keep the server always up, install a launchd unit (see `com.bonsai.llama-server.plist` in `~/Library/LaunchAgents/`), which starts it at login and restarts it if it dies.

### Latency expectations

On an M5 with 24 GB, Bonsai 2 27B decodes at roughly 13 tok/s. Fine for background queue work, not for interactive chat. The model thinks by default, and thinking consumes the `max_tokens` budget, so `LOCAL_MODEL_REASONING_BUDGET=0` is the default here: it is much faster and is the right setting for classification, extraction, and short answers. Raise it for prompts that need reasoning.

## Operational notes

- **Run one worker at a time** for a given sheet. The claim step is verify-after-write, not atomic; two workers can race the same row.
- On `SIGTERM` the worker stops claiming and waits up to `SHUTDOWN_GRACE_SEC` (20s). Unfinished plain rows return to `pending`; tool-use rows become `error` because they may have had side effects. launchd kills a job after `ExitTimeOut` (a few seconds unless set), so add `<key>ExitTimeOut</key><integer>40</integer>` to the plist.
- A row left in `processing` by a worker that died becomes `error` once it is 15 minutes old. The running worker also settles its own rows that have no job behind them (after a lost or late write).
- A result that cannot be written is kept and retried on every poll until the sheet is reachable.
- To re-run a finished row by hand, clear `completed_at` as well as setting `status` to `pending`; a row with `completed_at` filled is put back to `done` or `error`, not run.
- The sheet has no TTL. `node archive.js` shows what would move to the `Archive` tab, `node archive.js --apply` moves it (worker stopped), and `AUTO_ARCHIVE=1` lets the running worker do it once a day. Only the unbroken run of finished rows older than 30 days at the top is moved, copied and verified before deletion. An automatic run moves at most 200 rows; a manual one has no limit. `status(id)` reports an archived id as `missing`. **Do not archive until every client that waits inside one Apps Script execution (`ask`, or a loop around `status`) has the library version that calls `SpreadsheetApp.flush()` before reading.** On a small queue sheet Apps Script serves repeated reads from a cache, so older copies never see the answer and time out. A large sheet hides this.
- If the machine sleeps, the worker pauses. On wake it continues; nothing is lost, only delayed.
- `claude -p` starts a fresh session per row. No conversation memory across rows unless you bake prior turns into the prompt.
- Typical end-to-end latency is about 5-15 seconds. Not suitable for interactive chat.

## Environment variables

See `worker/.env.example`. Required:

| Variable | Description |
|----------|-------------|
| `SHEET_ID` | Google Spreadsheet ID of the queue |

Optional: `SHEET_NAME` (default `Queue`), `POLL_INTERVAL` (ms), `MAX_CONCURRENT`, `SHUTDOWN_GRACE_SEC`, `AUTO_ARCHIVE`, `HOST_EMAIL`, `DEFAULT_MODEL`, `CLAUDE_TIMEOUT_SEC`, `GWS_BIN`.

Local model: `LOCAL_MODEL_ENABLED`, `LOCAL_MODEL_URL`, `LOCAL_MODEL_NAME`, `LOCAL_MODEL_TIMEOUT_SEC`, `LOCAL_MODEL_MAX_TOKENS`, `LOCAL_MODEL_REASONING_BUDGET`, `LOCAL_FALLBACK_FROM_CLAUDE`, `LOCAL_FALLBACK_TO_CLAUDE`. See `.env.example` for the full list and defaults.

## License

MIT

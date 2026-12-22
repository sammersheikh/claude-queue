# CLAUDE.md - claude-queue

## What this is

A Google-Sheet-backed job queue. Callers (typically Google Apps Script projects) write a row with a prompt; a local Node worker polls, runs `claude -p`, and writes the response back. Lets internal tools use Claude Code without putting API keys in cloud projects or exposing a public endpoint.

## Architecture

```
Caller (GAS / CLI)  ──append──▶  Queue sheet  ◀──poll/update──  worker.js
       ▲                              │                              │
       └──────── poll status ─────────┘                              └── claude -p
```

Auth:
- **Worker:** shells out to `gws` (OAuth session on the host machine).
- **GAS callers:** native `SpreadsheetApp`; first access prompts for sheet auth.

## Sheet

Create your own spreadsheet. Put the ID only in `worker/.env` (`SHEET_ID`) and in each caller's Script Property `CLAUDE_QUEUE_SHEET_ID`. Do not commit real IDs.

- **Tab:** `Queue`
- **Headers (row 1):** `id, prompt, status, created_at, response, completed_at, claimed_by, model, error_message, tools, progress, context`

## Key files

- `worker/worker.js` - polling, claims, concurrency, writeback, stale rows, shutdown (`createWorker`, requireable)
- `worker/engine.js` - spawns `claude -p` or the local model, fallback policy
- `worker/guard.js` - isolated rows: system prompt, neutral cwd, output guard, error scrubbing
- `worker/toolsets.js`, `worker/toolsetRun.js` - rows with `{"toolset": "<name>"}`: read-only agent with only that toolset's MCP tools, streamed to column K as JSON (README "Toolsets"; host file `worker/toolsets.json`, gitignored)
- `worker/image.js` - picture rows (`{"imageFileId"}` in context): checks and downloads the Drive file
- `worker/archive.js` - moves old finished rows to the `Archive` tab (dry run unless `--apply`)
- `worker/testing/fakeSheet.js` - in-memory sheet for `npm test`
- `worker/localModel.js` - HTTP client for a local OpenAI-compatible server (llama-server)
- `worker/gws.js` - wrapper for `gws sheets` and `gws drive` calls
- `worker/submit.js` - CLI smoke test
- `gas-library/ClaudeQueue.gs` - `submit` / `status` / `poll` / `ask` / `cancel` (vendored into other projects)

## Local model engine (Bonsai 2 27B)

Optional second engine, so a row only errors when both engines are down. Configured in `worker/.env`.

- Routes local when the model column (H) is `local` / `bonsai` / `bonsai2` / `bonsai-27b` / `bonsai2-27b` / `ternary-bonsai`, or anything prefixed `local:`. Everything else goes to `claude -p`.
- Fallback both ways: `LOCAL_FALLBACK_FROM_CLAUDE` (claude fails, retry local) and `LOCAL_FALLBACK_TO_CLAUDE` (local down, retry claude), both default on.
- Tool-use rows are claude-only; a local model name with a `tools` value is rejected, not silently run without the allowlist.
- Server: PrismML's Bonsai-demo at `~/Projects/bonsai-demo`, `PORT=8091` (8080 is taken by xteink-x3). Managed by launchd unit `com.bonsai.llama-server` so it starts at login and restarts on crash.
- On M5 Macs set `GGML_METAL_TENSOR_DISABLE=1` (in the plist) to skip a Metal tensor-API probe that fails to compile on macOS 26 headers; full Metal speed is kept.
- `LOCAL_MODEL_REASONING_BUDGET=0` by default. The model thinks by default and thinking eats the `max_tokens` budget; at ~13 tok/s on an M5 that is most of the wall time.
- ~13 tok/s decode on an M5 with 24 GB. Background queue work only, not interactive.

## Running

```sh
cd worker
cp .env.example .env   # set SHEET_ID
npm install
npm start              # polls every POLL_INTERVAL ms (default 2000), MAX_CONCURRENT rows (default 3)
npm test
```

## Gotchas

- Only one worker at a time per sheet. Two workers can race the non-atomic claim.
- `claude -p` spin-up is ~1-3s; end-to-end is often 5-15s.
- GAS web apps cap at 6 minutes. Prefer async submit + client poll over `ClaudeQueue.ask` on long prompts.
- Callers run old copies of the library: keep columns, status values and the meaning of absent context flags.
- Rows move when archived, so never write by a remembered row number without checking column A holds the id.
- Poll only the status column. Sheets allows about 60 reads and 60 writes a minute per user.
- A timed out `gws` write may still have landed. Never trade an answer for an error on a timeout, and never start a job whose id is already held.
- A row with `completed_at` filled is never run; clear it to re-run by hand.
- Archive with `node archive.js` (dry run), `--apply` with the worker stopped, or `AUTO_ARCHIVE=1`.
- launchd needs `ExitTimeOut` above `SHUTDOWN_GRACE_SEC` or a stop kills the worker before it hands rows back.
- Picture rows: only files named `claude-queue-image-*` are ever read, claude gets no tools, there is no local fallback, and the client deletes the file. Do not loosen the name check: it is what stops a queue row from reading any file in the worker's Drive.
- `gws` writes a download only inside its working folder, so pass `cwd` and a relative `-o`.
- Tool-use mode uses `--permission-mode bypassPermissions`. Keep the `tools` allowlist narrow.
- Toolset rows must stay read-only and never use `bypassPermissions`: they are re-run after a shutdown, and their text comes from coworkers.

## Status values

- `pending` - submitted
- `processing` - claimed, `claude -p` running
- `done` - response column set
- `error` - error_message column set

# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## What this is

A **meta-tool for Claude Code and Antigravity**: a local web app to browse `~/.claude/projects` and Antigravity stores (`~/.t3/userdata/providers/antigravity/*/antigravity-acp`, `~/.gemini/antigravity-cli`, `~/.gemini/antigravity`) and edit **every file in them** — Claude session transcripts (`<project>/<UUID>.jsonl`) and sibling `<UUID>/` folders, plus Antigravity SQLite/protobuf conversations (`conversations/<UUID>.db`) and `brain/<UUID>/` files, and project-level files such as `memory/*.md`.

## Commands

```bash
npm install && npm start  # desktop app (Electron); the main way to run it
npm run dist              # installers via electron-builder (CI does this, see below)
node server.js            # browser version on http://localhost:4517, no npm install needed
npm run web               # same
node server.js --port 5000   # or PORT=5000 node server.js
node server.js --no-open  # don't auto-open a browser
node -c server.js         # syntax-check backend
node -e "new Function(require('fs').readFileSync('public/app.js','utf8'))"  # syntax-check frontend
```

The browser version has **no build step and no runtime dependencies**; the desktop app's only dependencies are `electron` and `electron-builder` (dev). There's no test suite. **Don't build installers on swiss** — `.github/workflows/build.yml` syntax-checks, runs a core smoke test, and builds Linux/macOS/Windows installers on push, PR or `workflow_dispatch`. Verify changes by smoke-testing the HTTP API with `curl` against a *throwaway* session you create under `~/.claude/projects/ZZ-test/`, then delete it — never mutate a real session for testing.

**Editing `public/*` (HTML/CSS/JS) needs only a refresh** (Ctrl+R in the desktop app, Cmd+R on macOS; it asks before discarding unsaved edits) — both versions read files from disk per request with `Cache-Control: no-store`. **Editing `core/`, `server.js` or `electron/` requires a restart.**

## Architecture

No framework anywhere:

- **`core/lobotomy-core.js`** — every filesystem read/write, as `dispatch({method, path, query, headers, body}) -> {status, headers, body}`. Node built-ins only. **Put API changes here**; everything else is a transport around it.
- **`server.js`** — browser version: an `http` server on 127.0.0.1 that serves `public/` and hands `/api/*` to the core.
- **`electron/`** — desktop app. `main.js` serves `public/` on a custom `lobotomy://` scheme and answers `lobotomy://app/m/<machine>/api/*`: machine `local` calls the core in-process, any other id goes to a `RemoteMachine`. Nothing listens on a port. `preload.js` exposes only sign-in and machine-list IPC; file traffic is plain `fetch`. Settings (Clerk client token, DPoP key, environment sessions) live in `userData/state.bin`, encrypted with `safeStorage`.
- **`electron/t3.js`** — T3 Connect client, ported from `some-du6e/tern` (`poc/public/t3.js`; protocol in its `docs/t3-connect.md`): Clerk email-code/password sign-in, DPoP key, relay, environment sessions, Effect RPC over WebSocket. Also accepts a `t3 pair` link (30-day bearer session) as a fallback.
- **`electron/remote.js`** — how a remote machine is edited. T3's own file RPCs can't do it (`projects.readFile` caps at 1 MiB, `writeFile` only inside registered projects, no delete, no mtime check), so it opens a private T3 terminal, types a quote-free one-line `node -e` loader, sends the core as one gzip+base64 line, and calls `serveStdio()`. From then on it's base64 lines only (protocol documented above `serveStdio` in the core), with chunked, acked responses so T3's 8 MiB terminal buffer never overflows. **The remote side needs `node` on PATH.** The browser version is local-only.
- **`public/`** — a vanilla-JS single-page app shared by both. All UI state lives in one `state` object in `app.js`; rendering is direct DOM construction via the `el()` helper. Every API URL goes through `A()`, which prefixes `/m/<machine>` in the desktop app (`DESKTOP` is true when `window.lobotomy` exists).

### Data model (read a real `.jsonl` before touching this)

A session file is **JSONL**: one JSON object per line, no wrapping array. Each object has a `type` (`user`, `assistant`, `system`, `mode`, `permission-mode`, `attachment`, `file-history-snapshot`, `last-prompt`, `summary`, …). For `user`/`assistant`, `message.content` is **either a string or an array of blocks** (`text`, `tool_use`, `tool_result`, `thinking`, `image`). `extractText()`/`summarize()` (duplicated in `core/lobotomy-core.js` and `app.js`) exist to derive a human preview from these shapes — keep the two copies in sync if you change one.

### Big sessions

Real sessions reach 500 MB. Anything over `WINDOW_THRESHOLD` (24 MB) is served in windows of `WINDOW_LINES` (1500) events (`?start=&limit=`), and saving a window sends `range: {start, end}` so `spliceFile` (which also re-points later lines whose parent the window deleted) streams the rest of the file through to a temp file and swaps only that slice. Windows also stop at `?bytes=`, which the page sends for remote machines (4 MB, since terminal transfers are slow), so page lengths vary: go back with `?before=<line>`, not by subtracting a page size. Session list metadata comes from `summarizeSessionFile`, which streams the file and caches by (path, size, mtime). Don't go back to `readFile` on whole sessions in list routes.

### Save semantics

`PUT /api/sessions/:name/:id` accepts **two payload shapes**: `{events: [obj, …]}` (each object re-serialized to one line) or `{raw: "full jsonl text"}` (every non-empty line validated). Writes are atomic (temp file + `rename`) via `atomicWrite`/`spliceFile`, which keep the original file mode (sessions are 0600). **Optimistic locking:** the client sends `expectedMtime` from load time; if the file changed on disk the server returns **409**. `expectedMtime` is **required** (or `force: true`) — omitting both returns **428** so a caller can't silently skip the check. **There are no backups — saves are destructive and irreversible.**

**Network hardening** (this tool touches private files): the server binds to `127.0.0.1` only, rejects any non-loopback `Host` header (DNS-rebinding guard), and blocks cross-origin non-GET requests via an `Origin` check (CSRF guard). Keep all three if you touch the request path.

### Security invariant

The desktop window runs with `contextIsolation` and `sandbox`, blocks navigation off `lobotomy://`, and opens only `https://` links externally. Keep it that way: the page renders text from session files.


Every filesystem path derived from a request MUST go through `safeJoin(root, ...parts)`. It rejects segments containing `/`, `\`, `..`, `.`, or NUL, then resolves and confirms the result stays inside `root` (`PROJECTS_ROOT` or `PUBLIC_DIR`). Any new route in the core that reads/writes files must reuse it — do not build paths by hand.

### Routes

| Method | Route | Purpose |
| --- | --- | --- |
| GET | `/api/projects` | project folders (with session count, mtime, prettified path) |
| GET | `/api/projects/:name/sessions` | sessions in a project (first prompt, model, event count) |
| GET | `/api/sessions/:name/:id` | parsed events (`{parsed, raw, parseError}` per line) |
| PUT | `/api/sessions/:name/:id` | save (`{events}` or `{raw}`, `expectedMtime`, optional `range`) |
| GET/PUT | `/api/jsonl/:name/...path` | same event view/save for any `.jsonl` (subagents, workflow journals) |
| GET | `/api/files/:name[/...prefix]` | recursive file listing (`{path, size, mtime}`) |
| GET | `/api/t3` | T3 Code's projects and Claude threads (title, session id, folder), from its DB's small tables; `{available:false}` without T3 |
| GET | `/api/stat/:name/...path` | `{exists, mtime, size}`, plus `appendOnly` with `?mtime&size&hash`; polled for live refresh |
| GET | `/api/file/:name/...path` | raw bytes; headers `X-Mtime`, `X-Kind` (`jsonl`/`json`/`text`/`image`/`pdf`/`binary`), sandbox CSP |
| PUT | `/api/file/:name/...path` | raw body; `X-Expected-Mtime` or `X-Force: 1`; `X-Create: 1` for a new file (parent must exist). `.json`/`.jsonl` are validated |
| DELETE | `/api/file/:name/...path` | delete one file; same mtime/force headers |

The `/api/file` routes take and return the file's bytes, not JSON, so a big file isn't escaped and re-wrapped. There is deliberately no mkdir or directory-delete route.

The sidebar shows a project's real path from the `cwd` field at the top of one of its sessions (`projectCwd`, cached); `prettifyProject()` is only the fallback. `GET /api/jsonl` takes `?start=end` to open the last window of a huge session, which is where a chat's latest messages are.

`prettifyProject()` turns encoded folder names into readable paths (`C--Users-kewld` → `C:/Users/kewld`, `-Users-alice-code` → `/Users/alice/code`). It is **lossy and display-only** — a literal `-` in a real path also renders as `/`. All file operations use the real folder name, never the prettified string.

### Antigravity harness

Antigravity stores each conversation in `<appDataDir>/conversations/<UUID>.db` (SQLite, `steps` table with protobuf-encoded `step_payload` blobs) plus per-conversation artifacts/logs in `<appDataDir>/brain/<UUID>/` and a `conversation_summaries.db` index. `core/lobotomy-core.js` discovers stores under `~/.t3/userdata/providers/antigravity/*/antigravity-acp`, `~/.gemini/antigravity-cli`, `~/.gemini/antigravity` (and `LOBOTOMY_ANTIGRAVITY_ROOT`) and exposes each as a virtual project (`agy~...`):

- `pbDecode`/`pbEncode` round-trip protobuf wire format losslessly so unknown fields (thought signatures, safety checks, metadata) survive edits untouched.
- `steps` (`14` user_input, `15` planner_response, `132` tool_execution, `101` system/notification) map to and from standard Lobotomy events (`user`, `assistant`, `system` with `text`, `thinking`, `tool_use`, `tool_result` blocks) with `_agy: {idx, stepType, status}`.
- `<store>/<UUID>/<...path>` maps to `<appDataDir>/brain/<UUID>/<...path>` via `safeJoin` + `contained(..., store.root)`.
- T3 Code sync handles `driver = 'antigravity'` (`provider-instance:<instanceId>:<convId>:turn:<turn>:assistant:<n>`), and `restartT3Antigravity` finds the idle `agy acp` PID holding `<UUID>.db` open (via `/proc/<pid>/fd` on Linux, `lsof` on macOS) and SIGTERMs it so T3 starts a fresh process that reads the edited DB.

### T3 Code sync

When a top-level session saved through `saveJsonl` belongs to a T3 Code thread (found via `orchestration_v2_projection_provider_threads.payload_json.nativeThreadRef.nativeId` in `~/.t3/userdata/statev2.sqlite`, opened with `node:sqlite`), the core does two things, and the save still succeeds if either fails:

- `syncToT3` rewrites changed assistant text in `orchestration_v2_projection_messages` and `..._turn_items` (ids `message:provider:claudeAgent:native-item:<encodeURIComponent(msgId:text:n)>`, n counting text blocks per `message.id`) and appends matching `message.updated` / `turn-item.updated` events so replay agrees. Clients see it on reopen. **Never `LIKE`-scan the messages or turn_items tables** — the DB is tens of GB; look rows up by id + thread_id.
- Deletions: `saveJsonl` reads the old user/assistant lines (`before`) and `syncToT3` deletes T3 rows for assistant text blocks that are gone, and for typed prompts by text (T3 gives prompts its own ids; `turn-item:message:<encodeURIComponent(message_id)>`). T3 has no delete event, so only projection rows go; a full projection rebuild from `orchestration_events` would bring them back.
- `restartT3Claude` SIGTERMs the thread's `claude ... --input-format stream-json --resume|--session-id=<id>` process when the thread has no live run (`orchestration_v2_projection_runs.status`). The CLI only reads the JSONL at start, so without this Claude keeps answering from the old text. T3 treats an idle exit as a normal stop and resumes on the next message (tested on T3 Code 0.1.x). Not on Windows.

Test this with a throwaway thread (`t3 thread start . "Reply with exactly: ALPHA" --provider claudeAgent --model claude-haiku-5-5 --wait`), then archive it.

## Frontend gotchas

- **`[hidden]` must stay `!important`.** The global `[hidden] { display: none !important; }` in `styles.css` is load-bearing: class rules like `.raw-view { display: flex }` have equal specificity to the UA `[hidden]` rule and win by source order, so without it the hidden Raw-JSONL textarea leaks into the Events view. Any element toggled via the `hidden` attribute depends on this.
- **List entrance animations use the `.enter` class + `playEnter()`.** It's added only on *navigation* (open project/session), not on filter re-renders, so typing in a filter box doesn't replay/flicker the stagger. Don't move the animation onto the items unconditionally.
- **Sidebar home** (`loadHome`): the T3 view (`state.view === 't3'`, `renderT3Home`, from `/api/t3`) unless T3 isn't there or the user picked **All folders** (`lob.home`), which is the old `loadProjects`/`openProject` folder browser. `openThread` opens a T3 chat by setting `state.currentProject = {name: folder, t3: true}` and `state.currentSession`, so everything downstream works the same.
- **Three JSONL views** (`state.editorView`): `chat` (`renderChat`, bubbles edited in place through `editableText`, which mutates `ev.obj` and calls `markEventDirty`), `structured` (Events, `renderEvents`) and `raw`. `renderView()` re-renders whichever of the first two is showing. The detail slider (`state.detail[view]`, 0–4, `DETAIL_LEVELS`) filters by `chatLevel(obj)`; dirty or invalid events always show in Events so edits can't hide. The chosen view and chat detail are remembered in `localStorage` (`lob.*`).
- **Deleting** in the chat goes through `deleteBlock` (a `tool_use` and its `tool_result` together; an emptied event is removed), `deleteFrom` (truncate; refused on a windowed session unless on its last page) and `removeEvents`, which re-points `parentUuid`/`logicalParentUuid` of children past removed lines. Claude Code walks `parentUuid` back from the last line, so a dangling parent silently drops everything before it.
- **Live refresh.** `pollOpenFile` asks `GET /api/stat/<project>/<path>` every 2 s (6 s remote). Unchanged: nothing. Changed with no unsaved edits and no focused field: `liveReload` reloads in place, keeping scroll and open cards. Changed with edits: the `#stale-bar` banner. `stat` with `?mtime&size&hash` (sha1 of the bytes the page loaded) reports `appendOnly`; a save sends the same `base: {size, hash}`, and when the file only grew the core appends the new lines after the edits instead of returning 409 (`merged` in the reply). Anything else still 409s.
- `state.doc` is the open file (`{rel: [...segments], kind}`); `state.currentSession` is set only when the file belongs to a session, which drives the session-files strip (`renderFileBar`). `state.win` is the loaded window of a JSONL file. Non-JSONL files render into `#file-view` (`loadPlainFile`): a textarea for text/JSON, a preview plus Download / Replace for images, PDFs and binaries.
- Each event in `state.events` is `{uid, obj, text, collapsed, dirty, error, editMode}` (+ transient `_node`/`_wrap`/`_built` DOM refs). On save, `obj` (the parsed object) is serialized — `text` is the raw-JSON editing buffer. `dirty`/`_structurallyDirty` drive the Save button and `beforeunload` guard via `isDirty()`/`hasErrors()`.
- **Per-event editor has two modes** (`editMode`, default `'form'`): a **Form** — a recursive JSON-tree editor (`buildObject`/`buildArray`/`buildField`/`buildValue`) that mutates `ev.obj` in place — and raw **JSON** (`textarea` + `onEventEdit`). `renderEditor(ev, node)` renders whichever mode into `ev._wrap`. Editors are built **lazily** on first expand (`toggleEvent`) to keep large sessions fast. Two commit paths: `commitValue` (primitive edits — mutate + re-serialize, no re-render, preserves focus) and `commitStructural` (add/delete/rename/type-change — also re-renders the form). Form mode requires a valid object root, so parse-error events force JSON mode.

## Cross-platform

macOS/Linux/Windows all supported. The only OS-specific code is the browser-open block (`win32` → `start`, `darwin` → `open`, else `xdg-open`) and `prettifyProject`'s handling of Windows drive letters vs. POSIX roots.

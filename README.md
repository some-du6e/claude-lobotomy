# 🧠 Claude Lobotomy

> Rewrite what Claude Code remembers.

A **desktop app for [Claude Code](https://claude.com/claude-code) and Antigravity** that lets you
browse `~/.claude/projects` and Antigravity stores (`~/.gemini/antigravity-cli`, `~/.gemini/antigravity`, and T3 Code's Antigravity provider) and edit everything in them: every event of every
session, plus subagent transcripts, tool results, titles, `brain/` artifacts and memory notes. It
works on this computer, and on any other machine you reach through
**T3 Connect**.

Claude Code keeps each conversation as a JSONL log of events. Claude Lobotomy
opens that log and lets you operate on it: fix a prompt, delete a turn, rewrite
a tool result, splice in a new event. Change the memory, change the mind.

## 🚀 Run

```bash
npm install
npm start
```

Installers for macOS, Windows and Linux are built by GitHub Actions (the
**Build desktop app** workflow); grab them from the run's artifacts.

### Other machines (T3 Connect)

Click the machine name at the top left, sign in with your T3 Connect email
(you get a code by email, or use your password), and pick any machine linked
to your account. You can also paste a `t3 pair` link to add one machine
without signing in.

The other machine needs T3 Code running and `node` on its PATH. While you're
connected, Lobotomy runs a small helper there in a hidden T3 terminal, so
remote editing has the same limits and safety checks as local editing: no
1 MB cap, big sessions page, saves refuse to overwrite a file that changed.

### Finding chats

If T3 Code runs on the machine, the sidebar lists chats the way T3 does: by
T3 project, with T3's chat titles. Agent and archived chats are hidden unless
you tick the box at the bottom. **All folders** shows every folder in
`~/.claude/projects` instead, for chats T3 didn't start and for memory files.

### Chat view

Sessions open as a chat: your messages on the right, Claude's on the left.
Click any message to edit it. The slider sets how much you see, from just the
messages, through tool calls, thinking and system events, to everything. The
**Events** view has the same slider and edits every field of every line.

Hover a message or tool call for **Delete** (a tool call and its result go
together) or **Delete from here**, which rewinds the chat to just before it.
Nothing changes on disk until you save.

An open chat refreshes by itself when Claude adds to it. If you have unsaved
edits it shows a banner instead, and saving keeps both your edits and Claude's
new messages. If something else rewrote the file, the save is refused rather
than overwriting it.

### Chats started in T3 Code

T3 Code keeps its own copy of each chat, and its Claude keeps the chat in
memory. When you save a chat T3 started (it has a purple **T3 thread** chip),
Lobotomy also:

- updates Claude's replies in T3's database, so T3 shows your edits after you
  reopen the chat (an open chat doesn't refresh by itself);
- on macOS and Linux, stops that chat's idle Claude process, so T3 starts a
  fresh one on your next message and it reads the edited file. If Claude is
  mid-reply it's left alone, and keeps the old text until its process next
  restarts. To force that, wait for the reply to finish, then make your edit
  again (or any small edit) and save.
- on Windows, Claude isn't restarted automatically. Restart T3 Code (or switch
  the chat's model and back) after saving so Claude reads the edited file.

Deleted messages and replies disappear from T3 too, and Claude forgets them
once it restarts. Only Claude's reply text is copied into T3's database; edits to your own
messages, tool calls and thinking still reach Claude through the file. This
writes to T3's database directly, which T3 doesn't officially support.

### Browser version

No install, this computer only:

```bash
node server.js            # http://localhost:4517
```

| Flag / env    | Meaning                          |
| ------------- | -------------------------------- |
| `--port 5000` | Change the port (or `PORT=5000`) |
| `--no-open`   | Don't auto-open the browser      |

## ✨ What you can do

- 📁 **Pick a project** — every folder under `~/.claude/projects` that has sessions, most-recently-used first, with a best-effort readable path.
- 🗂 **Pick a session** — each `.jsonl`, previewed with its first prompt, model, event count, size and age.
- ✏️ **Edit events** — every event is a card with a colored type badge, a live summary and a timestamp. Expand one to edit it in either of two modes:
  - **Form** (default) — a visual JSON-tree editor. Strings become auto-growing text fields, numbers/booleans/null get typed inputs, nested objects and arrays are collapsible. Rename keys inline, change a value's type, add or remove fields/items. No raw JSON required.
  - **JSON** — the raw event as pretty-printed JSON, with live validation, for surgical edits.
- 📎 **Edit everything else Claude Code keeps** — each session's subagent transcripts and their `.meta.json`, workflow journals and scripts, saved tool results, custom titles, plus project-level files like `memory/*.md`. JSONL files get the event editor, text and JSON get a text editor, images and PDFs get a preview with replace-by-upload, and you can delete any single file or start a new memory note.
- 🐘 **Open huge sessions** — files over 24 MB (4 MB on a remote machine) load a page at a time with ‹ › paging, and saving rewrites only the window you edited.
- 🔀 **Restructure the session** — duplicate, delete, reorder (↑/↓) and add events, filter by type or text, or switch to a **Raw JSONL** view and edit it as one document (the whole file, or for a huge session, the page that's loaded).
- 💾 **Save** (`Ctrl/Cmd+S`) — writes the file atomically (temp file + rename).

## 🛡 Safety

Editing a session's history is exactly as powerful — and as destructive — as it
sounds. The guard rails:

- **Optimistic locking.** If the file changed on disk since you loaded it, the save is refused (HTTP 409) so you can't clobber a session Claude Code is actively writing. Close the session in Claude Code (or reload here) first.
- **Local-only by design.** The server binds to `127.0.0.1`, rejects non-loopback `Host` headers (DNS-rebinding guard) and blocks cross-origin non-GET requests (CSRF guard).
- **Path-traversal protection** on every request — it only ever touches files inside `~/.claude/projects`, on every machine.
- **Remote sign-in stays on your computer.** Your T3 Connect login and keys are stored encrypted by the OS keychain. Lobotomy talks to T3's servers only to find your machines; your files go straight to the machine over T3's own tunnel.
- **JSON validation** per event and per line — malformed JSONL cannot be saved.

> ⚠️ **There are no backups. Saves are irreversible.** Don't edit a session that
> Claude Code currently has open, and keep your own copy of anything you'd hate
> to lose before you start cutting.

## 🧱 Stack

- **Backend** — Node.js, zero dependencies (`http`, `fs`, `path`, `os`). One process serves both the JSON API and the static UI.
- **Frontend** — no build step: vanilla JS + modern CSS, served by the same process. All state lives in one object; the DOM is built directly.

Cross-platform: macOS, Linux and Windows. The only OS-specific code is the
browser-open call and the display-path decoder.

## 🔌 API (for scripting)

| Method | Route                          | Purpose                       |
| ------ | ------------------------------ | ----------------------------- |
| GET    | `/api/projects`                | list project folders          |
| GET    | `/api/projects/:name/sessions` | list sessions in a project    |
| GET    | `/api/sessions/:name/:id`      | parsed events of a session    |
| PUT    | `/api/sessions/:name/:id`      | save `{events}` or `{raw}`    |

`PUT` accepts `{events: [obj, …]}` (each object re-serialized to one JSONL line)
or `{raw: "full jsonl text"}`. It also requires `expectedMtime` (from the
matching `GET`) for the optimistic-lock check — or `force: true` to overwrite
without one.

---

Not affiliated with Anthropic. Operates only on your own local Claude Code
session files.

# clio

**[简体中文](README.md)** | English

**Claude Code Session Browser** — a read-only desktop viewer for local Claude Code conversation transcripts.

If you work with Claude Code daily, your sessions pile up as hundreds of JSONL files scattered under `~/.claude/projects/`. Scrolling through a terminal is the only way to look back. clio turns those records into a searchable, annotatable, navigable desktop experience: sessions listed by recency, messages rendered as Markdown, tool calls expanded into a real call tree, token usage visible at a glance. You can tag a session, rename it to something memorable, and copy the resume command back to your terminal when you want to continue.

> Built with Tauri 2 / Rust. The installer is ~1–2 MB — it uses the system WebView2 and ships no Chromium. No Node.js runtime, SQLite, or background service required.

![clio main window](docs/screenshot-main.png)

## Features

### Session list

The sidebar groups sessions by **last activity** (today / yesterday / this week / this month / older). Each row is two lines — title + relative time, working directory + start time — followed by git branch, tags, and an origin badge (`API` marks sessions that were not started by a human). Sessions modified within the last 60 seconds show a pulsing dot.

- The search box filters by name / directory, and can also full-text search session content; matching sessions show a content snippet
- The Session menu switches between **user-initiated only / all** and toggles **show archived**
- Context menu: open the working directory in Explorer, resume in a terminal, copy session ID / resume command, rename, tag, fork, archive, export
- Open several sessions in tabs and switch with `Ctrl+Shift+←/→`

### Message view

- Markdown rendered as written (tables, quotes, lists); code blocks are syntax highlighted with one-click copy
- Every message shows the full timestamp (year-month-day hh:mm:ss); hovering reveals Copy / Collapse, and a collapsed message keeps a one-line summary so you can skim
- **Clean / Full** view modes: clean shows user input and model replies only, with tool calls collapsed into badges (`Write` / `Edit` show the file and added/removed line counts and expand into a diff); full expands thinking, tool calls, and tool results
- Tool results are never shown as user messages — only real user input is labelled "user"
- `Ctrl+F` searches inside the session with previous / next navigation and highlighted matches; long sessions get per-day separators

### Call tree

The call tree reconstructs the real call structure of a session instead of a flat message timeline.

![Call tree](docs/screenshot-calltree.png)

- **Hierarchy**: turn (one user input) → assistant node → tool-call node → sub-agent (sidechain) threads; each level gets its own track column with connector lines showing parent/child relations
- **Overview**: turns, tool calls, failures, total duration, message count, and total tokens on a single row, with an input / output / cache-read / cache-write distribution bar underneath
- **Tool stats**: per-tool call count, total duration, average duration, and failures; the top 5 tools are shown by default and can be expanded, and clicking any row filters the tree by that tool
- **Filtering**: keyword search (tool name / arguments / results / body, with highlighted matches), failures only, and per-tool filter; filtering auto-expands the relevant turns
- **Collapsing**: only the last turn is expanded by default, with expand-all / collapse-all; each turn header carries a mini tool-sequence strip (width ≈ duration, red = failed)
- **Node details**: argument summary, paired result summary, duration bar, and success / failed / no-result badges
- **Jump to message**: click any node to jump to that message in the message view and highlight it (pages backwards automatically when the target is outside the loaded window)
- **Scale and semantics**: the whole session is loaded at once (up to 20,000 messages, with a notice when truncated); durations are only computed for entries with trustworthy timestamps — calls without a timestamp are reported as unknown instead of being counted

![Call tree overview and tool stats](docs/screenshot-calltree-stats.png)

### Organizing and export

- **Tag management** — attach one or more tags to a session (`rust`, `p0`, …); the tags panel lists every tag in use and filters on click; tags persist in a sidecar file, surviving reinstalls
- **Archive** — archive finished sessions so the default list shows only active ones; toggle "include archived" to look back, and unarchive at any time
- **Rename & fork** — give a session a custom title you will recognize (the original file is never touched); fork a browsing context from any session
- **Export** — export as a self-contained styled HTML (ready to share) or raw JSONL; the file is written to your system Downloads folder with a toast confirming the path

### Tray, i18n and hotkeys

- **System tray** — close hides to tray; left-click the tray icon to restore; tray menu provides Show / Quit
- **Internationalization** — Chinese / English, switch at runtime from the appearance settings popover
- **Hotkeys** — every shortcut is rebindable from the UI and persisted
- **Command palette** — `Ctrl+K` to jump to any session

## Architecture

Strictly layered, dependencies flow one way only (`ui → commands → core → adapters → storage`). Adding support for Codex or another AI CLI means writing a new adapter — the core model and UI stay untouched.

![Layered architecture](docs/architecture.svg)

| Layer | Path | Responsibility |
|-------|------|----------------|
| UI | `ui/src/` | TypeScript / Vite frontend: list, rendering, pagination, settings, i18n |
| Commands | `src-tauri/src/commands/` | Tauri commands: validation, delegation, export to disk |
| Core | `src-tauri/src/core/` | Unified data model + `SessionStore` trait (fully async) |
| Adapters | `src-tauri/src/adapters/` | `claude.rs` parses Claude JSONL; `codex.rs` reserved |
| Storage | `src-tauri/src/storage/` | `Storage` trait for cross-platform file access; remote impl reserved |

Custom titles, tags, and archive state are written to a `<sessionId>.clio.json` sidecar file alongside each JSONL — Claude's original session data is never touched, and no database is needed. See [ARCHITECTURE.md](ARCHITECTURE.md) for the full design.

## Install

Download the latest Windows installer (`clio-vX.Y.Z-setup.exe`) from the [Releases](../../releases) page. The NSIS installer registers a Start Menu entry and an uninstaller.

You can also run `clio.exe` directly from the release assets without installing — no Start Menu entry will be created, but everything else works.

## Build from source

**Prerequisites**

- Rust toolchain (MSVC on Windows)
- Node.js ≥ 18
- WebView2 runtime (pre-installed on Windows 10/11)

```bash
git clone https://github.com/echohlne/clio.git
cd clio
npm install
npm run dev          # dev mode (Vite on port 3080)
npm run tauri build  # production build → src-tauri/target/release/bundle/nsis/
```

> On Windows, invoke cargo through cmd.exe rather than Git Bash to avoid `/usr/bin/link` shadowing the MSVC linker.

## Repository layout

```
clio/
├── src-tauri/        Rust backend (Tauri 2 shell, commands, core, adapters, storage)
├── ui/src/           TypeScript frontend (Vite)
│   ├── app.ts        Entry point, session list, session header, tabs, export
│   ├── call-tree.ts  Call tree: tree model, filters, tool stats, rendering
│   ├── settings.ts   Settings popovers, hotkey rebinding
│   ├── i18n.ts       zh/en dictionary and runtime switcher
│   ├── pure.ts       DOM-free helpers (time formatting, content parts)
│   ├── message-render.ts  Rendering pipeline (markdown-it + hljs)
│   ├── session-view.ts    Pagination state machine (headOffset / tailAnchor cursors)
│   └── index.html    Single-file CSS + DOM skeleton
├── docs/             Screenshots and architecture diagram
├── scripts/          Tooling (icon generator, screenshot helper)
├── .github/          CI (tsc / clippy / fmt / test) and Release workflows
├── ARCHITECTURE.md   Detailed backend layer design
└── CHANGELOG.md      Version history
```

## Releasing a new version

```bash
# 1. Bump version in src-tauri/Cargo.toml and tauri.conf.json
# 2. Update CHANGELOG.md (move Unreleased → vX.Y.Z with date)
# 3. Commit, then push a tag — CI builds the installer and creates the Release

git tag v0.2.2
git push origin v0.2.2
```

Release assets are attached automatically: Windows NSIS installer + source archives (zip / tar.gz). Changelog follows [Keep a Changelog](https://keepachangelog.com/); versions follow [Semantic Versioning](https://semver.org/).

## License

[MIT](LICENSE)

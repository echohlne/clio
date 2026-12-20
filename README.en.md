# clio

**[简体中文](README.md)** | English

**Claude Code Session Browser** — a read-only desktop viewer for local Claude Code conversation transcripts.

Reads JSONL files from `~/.claude/projects/`, letting you browse session history, call trees, and token usage.

> Built with Tauri 2 / Rust. ~10–20 MB install, no Node.js or SQLite required.

---

## Features

- **Session list** — full-text search, filter by tag/origin, rename, archive, fork
- **Message view** — markdown rendering, syntax highlighting, collapsible messages, timestamps, side-by-side tabs
- **Call tree** — full tool-call chain: per-turn duration, token distribution, tool inputs & outputs, subagent threads, failed nodes highlighted in red
- **Export** — export as standalone HTML or raw JSONL, saved to your Downloads folder
- **System tray** — close hides to tray, click to restore
- **Internationalization** — Chinese / English, switch at runtime
- **Hotkeys** — all shortcuts rebindable from the UI

---

## Install

Download the latest Windows installer (`clio-vX.Y.Z-setup.exe`) from the [Releases](../../releases) page.

---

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
npm run tauri build  # production build → src-tauri/target/release/bundle/
```

---

## Repository layout

```
clio/
├── src-tauri/        Rust backend (Tauri 2 shell, commands, adapters, storage)
│   └── src/
│       ├── commands/ Tauri invoke command layer
│       ├── core/     Unified data model + SessionStore trait
│       ├── adapters/ Claude JSONL adapter (extensible to other tools)
│       └── storage/  Filesystem abstraction layer
├── ui/src/           TypeScript frontend (Vite)
│   ├── app.ts        Entry point, session list, export
│   ├── settings.ts   Settings popovers, hotkeys
│   ├── i18n.ts       zh/en translation dictionary
│   ├── message-render.ts  Message rendering pipeline
│   ├── session-view.ts    Pagination state machine
│   └── index.html    CSS + DOM skeleton
├── scripts/          Tooling (icon generator)
├── .github/          CI / Release workflows
├── ARCHITECTURE.md   Backend layered architecture
└── CHANGELOG.md      Version history
```

Backend layers: `ui → commands → core → adapters → storage`. Strictly one-directional. See [ARCHITECTURE.md](ARCHITECTURE.md) for details.

---

## Releasing a new version

```bash
# 1. Bump version in Cargo.toml and tauri.conf.json
# 2. Update CHANGELOG.md (move Unreleased → vX.Y.Z with date)
# 3. Push a tag — CI builds the installer and creates a GitHub Release automatically

git tag v0.2.0
git push origin v0.2.0
```

Release assets are attached automatically: Windows NSIS installer + source archives (zip / tar.gz).

---

## License

[MIT](LICENSE)

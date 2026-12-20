# clio

Claude Code session browser — a read-only desktop viewer for local Claude Code conversation transcripts (JSONL).

Tauri 2 / Rust backend + TypeScript / Vite frontend. Chinese & English UI.

## Features

- Session list with full-text search, tags, rename, archive, fork
- Message view with markdown rendering and syntax highlighting
- Call tree view: tool calls, results, subagent threads, per-turn token usage and duration
- Export sessions as standalone HTML or raw JSONL
- System tray (close hides to tray), customizable hotkeys, light/dark themes

## Repository layout

```
src-tauri/       Rust backend (Tauri 2 shell, commands, adapters, storage)
ui/              Frontend (Vite + TypeScript, single-file HTML shell)
scripts/         Build tooling (icon generator)
.github/         CI workflows (lint, build, release)
```

Layered backend architecture (see `ARCHITECTURE.md`):

```
ui (WebView) → commands/ → core/ → adapters/ → storage/
```

## Prerequisites

- Rust toolchain (MSVC on Windows)
- Node.js ≥ 18
- WebView2 runtime (preinstalled on Windows 10/11)

## Development

```bash
npm install            # root: install @tauri-apps/cli
npm run dev            # run Tauri dev shell (Vite on port 3080)
npm run tauri build    # production build + NSIS installer
```

Verification commands (used by CI):

```bash
npx tsc --noEmit                        # frontend typecheck (run inside ui/)
cargo build                             # backend build (run inside src-tauri/)
cargo clippy --all-targets -- -D warnings
cargo fmt --check
node scripts/genicon.js                 # regenerate icons
```

> Rust builds on Windows must use `cmd.exe` (Git Bash's `/usr/bin/link` overrides MSVC link.exe).

## Versioning & releases

- [Semantic versioning](https://semver.org/) — `MAJOR.MINOR.PATCH`
- `CHANGELOG.md` records user-visible changes per version
- Tag `vX.Y.Z` on `master` triggers the release workflow, which builds the
  Windows installer and attaches it (plus source archives) to a GitHub Release

## License

MIT (see LICENSE).

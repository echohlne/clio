# Changelog

All notable changes to clio are documented here. Format follows
[Keep a Changelog](https://keepachangelog.com/); versions follow
[Semantic Versioning](https://semver.org/).

## [Unreleased]

## [0.2.1] — 2026-12-20

### Fixed
- Export to HTML/JSONL wrote nothing when clicked — WebView blocked blob-URL
  downloads; exports are now written by the backend into the user's Downloads
  directory and confirmed with a toast notification.
- Session source filter (仅用户 / All) had no effect: `is_human_initiated`
  now keys off `promptSource == "typed"` / `origin.kind == "human"` instead of
  the previous prompt-exists fallback, which matched every session.
- Release workflow: fixed broken `Select-Object` invocation in artifact
  collection; MSI target removed (NSIS is the only bundler configured).

### Added
- Windows NSIS installer pipeline verified end-to-end locally.

## [0.2.0] — 2026-12-20

### Added
- Internationalization: Chinese and English UI, switchable at runtime from the
  appearance settings popover (`ui/src/i18n.ts`).
- Call tree view: real tree of message turns, tool-call nodes with paired
  results/errors, subagent (sidechain) threads nested under their parent call,
  token distribution bar, collapsible sections, full dates and per-turn durations.
- Session export as standalone HTML (styled, self-contained) and as raw JSONL.
- Customizable keyboard shortcuts with a rebinding UI persisted in localStorage,
  including tab navigation (`Ctrl+Shift+←/→`).
- System tray: close button hides to tray, tray menu with show/quit,
  left-click tray icon restores the window.
- Application icon (generated programmatically by `scripts/genicon.js`).
- Settings reorganized into per-category popovers (appearance, session, tags,
  service status, hotkeys) launched from the menubar.
- Expanded font selection (6 sans + 6 monospace families), lightened dark theme.

## [0.1.0] — 2026-12-19

### Added
- Initial release: read-only Claude Code session browser migrated from the
  Electron-based sesward project. Tauri 2 / Rust backend with layered
  architecture (commands / core / adapters / storage), session list with
  search and tags, paginated message rendering with markdown and syntax
  highlighting, tabs, command palette, session rename/archive/fork.

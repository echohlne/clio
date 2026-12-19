# clio

Claude Code 会话浏览器 — 只读查看本机 Claude Code 会话（JSONL 转录）。

Tauri 2 / Rust 后端 + 现有 renderer（HTML/TS）前端。目标安装包 ~10-20MB。

## 结构

```
src-tauri/   Rust 后端（Tauri 2 shell + commands）
ui/          前端（Vite + 从 sesward 迁移的 renderer）
```

## 前置

- Rust toolchain（rustup / MSVC）
- WebView2 runtime（Windows 系统自带）

## 状态

初始化中 — 由 Electron 版 sesward 逐步迁移功能，存量 Node 工程不再维护。

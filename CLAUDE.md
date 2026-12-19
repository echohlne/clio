# clio — Claude Code Instructions

Claude Code 会话浏览器（Rust/Tauri 2 只读版，替代已冻结的 sesward/Electron）。

## Auto-approve
All bash commands auto-approved. Commit + push after each verified point.

## Security
- Never commit `.claude/settings.local.json`
- Never commit `node_modules/`, `target/`, `src-tauri/gen/`
- No `git push --force`

## Build / verify commands
- Rust/cargo 构建必须走 cmd.exe（Git Bash 的 `/usr/bin/link` 会覆盖 MSVC link.exe）：
  `cmd //c "cd /d D:\workspaces\clio\src-tauri && C:\Users\admin\.cargo\bin\cargo.exe build"`
- 前端类型检查：`cmd //c "cd /d D:\workspaces\clio\ui && npx tsc --noEmit"`
- Vite 端口用 3080（1420/1421 被 Hyper-V/WSL 排除）

## Architecture（5 层）
- `ui/src/` — WebView 前端：app.ts（入口）、settings.ts（设置模型+面板）、pure.ts（纯函数）、session-view.ts（分页状态）、message-render.ts（消息渲染）
- `ui/src/index.html` — 全部 CSS + DOM 骨架（单文件）
- `src-tauri/src/commands/` — Tauri invoke 命令层
- `src-tauri/src/core/` — 领域模型 + SessionStore trait
- `src-tauri/src/adapters/claude.rs` — Claude JSONL 适配器
- `src-tauri/src/storage/` — 文件系统访问

## Known pitfalls
- Claude JSONL timestamp 是 RFC3339 字符串，用 chrono `parse_from_rfc3339` 解析（不是数字）
- Rust `Message.id` 序列化为 `uuid`（serde rename + alias "id"）——前端 ViewMessage.uuid 靠它去重/锚点
- 前端一律用 `invoke()`（@tauri-apps/api/core），不存在 `window.sesward` Electron 桥
- meta 行多个异步回调用 dataset 分段存值再统一重绘（renderMetaEl），避免互相覆写

## 用户偏好
- 只读浏览器定位（无输入框），消息显示完整时间戳与总条数，消息可折叠
- 配色：VS Code 风格蓝紫（accent #6366f1 indigo / sel #4493f8 蓝），不用绿色主题
- UI 文案用中文

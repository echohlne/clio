# clio

**[English](README.en.md)** | 简体中文

**Claude Code 会话浏览器** — 本地 Claude Code 对话记录的只读桌面查看器。

每天用 Claude Code 干活，会话散落在 `~/.claude/projects/` 下成百上千个 JSONL 文件里，只能靠终端往上翻。clio 把这些记录变成一个可检索、可标注、可回溯的桌面浏览体验：会话按时间归列，消息按 Markdown 原样渲染，工具调用以真实调用树展开，Token 消耗一目了然。你可以在回顾某次重构调研时给会话打上标签、改成好认的标题，需要续聊时一键复制 resume 命令回到终端。

> 基于 Tauri 2 / Rust 构建。安装包仅约 1–2 MB（依赖系统级 WebView2，无需自带 Chromium），不依赖 Node.js 运行时、SQLite 或后台服务。

![clio 主界面](docs/screenshot-main.png)

## 功能

- **会话列表** — 全文搜索、按来源过滤（仅用户发起 / 全部），显示每场会话的分支、Token 用量、消息数与最后活跃时间
- **标签管理** — 在会话上打一个或多个标签（如 `rust`、`p0`），标签面板集中查看已用标签并点击过滤；标签持久化在 sidecar 文件里，重装/换机后仍在
- **归档整理** — 把已完结的会话归档，默认列表只显示活跃会话；需要回看时一键切换「含已归档」视图，随时取消归档
- **重命名与分叉** — 给会话起好认的自定义标题（原始文件不动）；从任意会话分叉出新的浏览上下文，方便对照
- **消息视图** — Markdown 渲染、代码高亮、消息折叠、完整年月日时间戳、标签页并排对照两场会话
- **调用树** — 不只是消息流，而是真实调用结构：每轮耗时与 Token 分布、工具调用节点（参数摘要 + 配对结果）、子代理 sidechain 线程嵌套在父调用之下、失败节点红色标注
- **导出** — 导出为自包含 HTML（带样式，可直接分享）或原始 JSONL，写入系统「下载」目录并以 toast 反馈路径
- **系统托盘** — 点关闭按钮最小化到托盘，左键托盘图标恢复窗口，托盘菜单提供显示 / 退出
- **国际化** — 界面中文 / English 运行时即时切换，设置外观弹窗内即可完成
- **快捷键** — 全部快捷键支持在界面内重新绑定并持久化，默认含 `Ctrl+Shift+←/→` 标签页切换
- **命令面板** — `Ctrl+K` 快速跳转会话与执行动作

## 架构

分层设计，依赖严格单向（`ui → commands → core → adapters → storage`），接入 Codex 等其他 AI CLI 工具时只需新增适配器，不动核心与展示层：

![分层架构](docs/architecture.svg)

| 层 | 目录 | 职责 |
|----|------|------|
| 展示层 | `ui/src/` | TypeScript / Vite 前端：列表、渲染、分页、设置、i18n |
| 命令层 | `src-tauri/src/commands/` | Tauri commands：校验、委派、导出落盘 |
| 核心层 | `src-tauri/src/core/` | 统一数据模型 + `SessionStore` trait（全 async） |
| 适配层 | `src-tauri/src/adapters/` | `claude.rs` 解析 Claude JSONL；`codex.rs` 预留 |
| 存储层 | `src-tauri/src/storage/` | `Storage` trait 跨平台文件访问，远程实现预留 |

会话的自定义标题 / 标签 / 归档状态写入与 JSONL 同目录的 `<sessionId>.clio.json` sidecar 文件：不污染 Claude 原始会话数据，不需要数据库。详细设计见 [ARCHITECTURE.md](ARCHITECTURE.md)。

## 安装

前往 [Releases](../../releases) 下载最新版 Windows 安装包（`clio-vX.Y.Z-setup.exe`，NSIS 安装器），双击安装后自动注册开始菜单与卸载项。

也可以直接从 Release Assets 或本仓库 `src-tauri/target/release/bundle/nsis/` 取独立 `clio.exe` 运行（免安装，但不会有开始菜单条目）。

## 从源码构建

**前置依赖**

- Rust toolchain（Windows 上需 MSVC）
- Node.js ≥ 18
- WebView2 runtime（Windows 10/11 预装）

```bash
git clone https://github.com/echohlne/clio.git
cd clio
npm install
npm run dev          # 开发模式（Vite 端口 3080）
npm run tauri build  # 生产构建 → src-tauri/target/release/bundle/nsis/
```

> Windows 上 Rust 构建请通过 cmd.exe 而非 Git Bash 调用 cargo（避免 `/usr/bin/link` 覆盖 MSVC link.exe）。

## 目录结构

```
clio/
├── src-tauri/        Rust 后端（Tauri 2 shell、commands、core、adapters、storage）
├── ui/src/           TypeScript 前端（Vite）
│   ├── app.ts        入口、会话列表、调用树、导出
│   ├── settings.ts   设置弹窗、快捷键绑定
│   ├── i18n.ts       中英文字典与运行时切换
│   ├── message-render.ts  消息渲染管线（markdown-it + hljs）
│   ├── session-view.ts    分页状态机（headOffset / tailAnchor 游标）
│   └── index.html    单文件 CSS + DOM 骨架
├── docs/             截图与架构图
├── scripts/          工具脚本（图标生成器、截图）
├── .github/          CI（tsc / clippy / fmt / test）与 Release 工作流
├── ARCHITECTURE.md   后端分层架构详细说明
└── CHANGELOG.md      版本变更记录
```

## 发布新版本

```bash
# 1. 更新版本号（src-tauri/Cargo.toml + tauri.conf.json）
# 2. 更新 CHANGELOG.md（Unreleased → vX.Y.Z + 日期）
# 3. 提交后推送 tag，CI 自动构建并创建 GitHub Release

git tag v0.2.2
git push origin v0.2.2
```

Release Assets 由 GitHub Actions 自动附上：Windows NSIS 安装包 + 源码归档（zip / tar.gz）。CHANGELOG 遵循 [Keep a Changelog](https://keepachangelog.com/)，版本号遵循语义化版本。

## 许可证

[MIT](LICENSE)

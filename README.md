# clio

**[English](README.en.md)** | 简体中文

**Claude Code 会话浏览器** — 本地 Claude Code 对话记录的只读桌面查看器。

每天用 Claude Code 干活，会话散落在 `~/.claude/projects/` 下成百上千个 JSONL 文件里，只能靠终端往上翻。clio 把这些记录变成一个可检索、可标注、可回溯的桌面浏览体验：会话按时间归列，消息按 Markdown 原样渲染，工具调用以真实调用树展开，Token 消耗一目了然。你可以在回顾某次重构调研时给会话打上标签、改成好认的标题，需要续聊时一键复制 resume 命令回到终端。

> 基于 Tauri 2 / Rust 构建。安装包仅约 1–2 MB（依赖系统级 WebView2，无需自带 Chromium），不依赖 Node.js 运行时、SQLite 或后台服务。

![clio 主界面](docs/screenshot-main.png)

## 功能

### 会话列表

左侧按**最后活动时间**分组（今天 / 昨天 / 本周 / 本月 / 更早）。每条会话两行：标题 + 相对时间、工作目录 + 开始时间，下面是 Git 分支、标签与来源徽章（`API` 表示非用户直接发起的会话）；60 秒内还在改动的会话带脉冲圆点。

- 搜索框按名称 / 目录过滤，也可以全文搜索会话内容，命中的会话会显示内容片段
- 「会话」菜单可切换 **仅用户发起 / 全部** 与 **显示归档**
- 右键菜单：在资源管理器打开工作目录、在终端 resume、复制会话 ID / resume 命令、重命名、设置标签、分叉、归档、导出
- 多标签页同时打开多场会话，`Ctrl+Shift+←/→` 切换

### 消息视图

- Markdown 原样渲染（表格、引用、列表），代码块语法高亮并带一键复制
- 每条消息显示完整时间戳（年-月-日 时:分:秒），悬停出现「复制内容 / 折叠」；折叠后只留一行摘要，方便快速扫读
- **简洁 / 完整** 两种视图模式：简洁模式只显示用户输入与模型回复，工具调用收敛成徽章（`Write` / `Edit` 显示文件与增删行数，点开看 diff）；完整模式把 thinking、工具调用、工具结果全部展开
- 工具结果不会被当成用户消息 —— 只有真正的用户输入才显示为「用户」
- `Ctrl+F` 会话内搜索，上一个 / 下一个跳转并高亮命中；长会话按天插入日期分隔线

### 调用树

调用树把一场会话还原成真实的调用结构，而不是一条扁平的消息流。

![调用树](docs/screenshot-calltree.png)

- **层级**：轮次（一次用户输入）→ 助手节点 → 工具调用节点 → 子代理（sidechain）线程；每层一列轨道，用连线标出父子关系
- **概览**：轮次、工具调用、失败数、总时长、消息数、Token 总量一行看完，下面是输入 / 输出 / 缓存读 / 缓存写的分布条
- **工具统计**：按工具聚合次数、总耗时、平均耗时与失败数；默认只显示调用最多的前 5 种，可一键展开全部，点任意一行即按该工具过滤
- **筛选**：关键词搜索（工具名 / 参数 / 结果 / 正文，命中高亮）、仅失败、按工具过滤；筛选时自动展开相关轮次
- **折叠**：默认只展开最后一轮，可全部展开 / 折叠；每个轮次头部有一条迷你工具序列条（宽度≈耗时，红色 = 失败）
- **节点信息**：参数摘要、配对结果摘要、耗时条，以及 成功 / 失败 / 未返回 徽标
- **跳回消息**：点击任意节点跳到消息视图对应位置并高亮（目标不在当前窗口时自动向前翻页）
- **规模与口径**：整段会话一次加载（上限 20000 条，超出会提示）；耗时只统计时间戳可信的条目，缺失时间戳的调用记为「未知」而不参与计算

![调用树概览与工具统计](docs/screenshot-calltree-stats.png)

### 整理与导出

- **标签管理** — 在会话上打一个或多个标签（如 `rust`、`p0`），标签面板集中查看已用标签并点击过滤；标签持久化在 sidecar 文件里，重装 / 换机后仍在
- **归档整理** — 把已完结的会话归档，默认列表只显示活跃会话；需要回看时一键切换「含已归档」视图，随时取消归档
- **重命名与分叉** — 给会话起好认的自定义标题（原始文件不动）；从任意会话分叉出新的浏览上下文
- **导出** — 导出为自包含 HTML（带样式，可直接分享）或原始 JSONL，写入系统「下载」目录并以 toast 反馈路径

### 托盘、国际化与快捷键

- **系统托盘** — 点关闭按钮最小化到托盘，左键托盘图标恢复窗口，托盘菜单提供 显示 / 退出
- **国际化** — 界面中文 / English 运行时即时切换，设置外观弹窗内即可完成
- **快捷键** — 全部快捷键支持在界面内重新绑定并持久化
- **命令面板** — `Ctrl+K` 快速跳转会话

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
│   ├── app.ts        入口、会话列表、会话头、标签页、导出
│   ├── call-tree.ts  调用树：树模型、筛选、工具统计与渲染
│   ├── settings.ts   设置弹窗、快捷键绑定
│   ├── i18n.ts       中英文字典与运行时切换
│   ├── pure.ts       纯函数工具（无 DOM 依赖：时间格式化、内容分段）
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

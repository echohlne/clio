# clio

**[English](README.en.md)** | 简体中文

**Claude Code 会话浏览器** — 本地 Claude Code 对话记录的只读桌面查看器。

读取 `~/.claude/projects/` 下的 JSONL 文件，让你完整浏览历史会话、调用链路、Token 消耗。

> 使用 Tauri 2 / Rust 构建，安装包约 10–20 MB，不依赖 Node.js 或 SQLite。

---

## 功能

- **会话列表** — 全文搜索、按标签/来源过滤、重命名、归档、分叉
- **消息视图** — Markdown 渲染、代码高亮、折叠、时间戳、标签页并排
- **调用树** — 完整呈现工具调用链：每轮耗时、Token 分布、工具参数与结果、子代理线程、失败节点红色标注
- **导出** — 导出为独立 HTML 或原始 JSONL，保存到「下载」目录
- **系统托盘** — 关闭最小化到托盘，左键恢复窗口
- **国际化** — 中文 / English 实时切换
- **快捷键** — 全部可在 UI 内重新绑定

---

## 安装

前往 [Releases](../../releases) 下载最新版 Windows 安装包（`clio-vX.Y.Z-setup.exe`）。

---

## 从源码构建

**前置依赖**

- Rust toolchain（MSVC，Windows）
- Node.js ≥ 18
- WebView2 runtime（Windows 10/11 预装）

```bash
git clone https://github.com/echohlne/clio.git
cd clio
npm install
npm run dev          # 开发模式（Vite 端口 3080）
npm run tauri build  # 生产构建 → src-tauri/target/release/bundle/
```

---

## 目录结构

```
clio/
├── src-tauri/        Rust 后端（Tauri 2 shell、commands、adapters、storage）
│   └── src/
│       ├── commands/ Tauri invoke 命令层
│       ├── core/     统一数据模型 + SessionStore trait
│       ├── adapters/ Claude JSONL 适配器（可扩展其他工具）
│       └── storage/  文件系统抽象层
├── ui/src/           TypeScript 前端（Vite）
│   ├── app.ts        入口、会话列表、导出
│   ├── settings.ts   设置弹窗、快捷键
│   ├── i18n.ts       中英文字典
│   ├── message-render.ts  消息渲染管线
│   ├── session-view.ts    分页状态机
│   └── index.html    CSS + DOM 骨架
├── scripts/          工具脚本（图标生成器）
├── .github/          CI / Release 工作流
├── ARCHITECTURE.md   后端分层架构详细说明
└── CHANGELOG.md      版本变更记录
```

分层架构：`ui → commands → core → adapters → storage`，各层单向依赖，详见 [ARCHITECTURE.md](ARCHITECTURE.md)。

---

## 发布新版本

```bash
# 1. 更新版本号（Cargo.toml + tauri.conf.json）
# 2. 更新 CHANGELOG.md
# 3. 推送 tag，CI 自动构建并创建 Release

git tag v0.2.0
git push origin v0.2.0
```

Release Assets 由 GitHub Actions 自动构建附上：Windows 安装包（NSIS）+ 源码归档（zip / tar.gz）。

---

## 许可证

[MIT](LICENSE)

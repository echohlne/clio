# clio — 架构文档

**版本：** 0.1 · 2026-12-19  
**定位：** Claude Code 本机会话只读浏览器，Tauri 2 / Rust 重写版，替代 Electron 版 sesward。

---

## 1. 目标与约束

| 目标 | 说明 |
|------|------|
| 安装包 ≤ 20 MB | WebView2 系统级，不打包 Chromium |
| 只读浏览 | 不发 prompt、不调 Claude SDK；终端 resume 是唯一"写"操作 |
| 零额外运行时 | 不依赖 Node.js、named pipe server、SQLite |
| Windows 优先 | 目标平台 Windows 10+；macOS/Linux 后续再说 |

---

## 2. 整体架构

```
┌─────────────────────────────────────────────────────────┐
│  WebView2 窗口（系统级，不打包 Chromium）                │
│                                                          │
│  ┌────────────────────────────────────────────────────┐  │
│  │  前端（ui/）                                        │  │
│  │  HTML + TypeScript + Vite                           │  │
│  │                                                     │  │
│  │  app.ts           会话列表、消息区、标签页           │  │
│  │  pure.ts          纯函数（时间格式化、文字处理）      │  │
│  │  message-render.ts 消息气泡渲染（highlight.js）      │  │
│  │  settings.ts      设置面板、主题、字体               │  │
│  │  session-view.ts  SessionViewState（消息窗口状态）   │  │
│  │                                                     │  │
│  │  invoke('list_sessions', ...)  ←─ Tauri IPC         │  │
│  └───────────────────┬────────────────────────────────┘  │
│                      │ Tauri IPC（无 HTTP，无 WebSocket）  │
│  ┌───────────────────▼────────────────────────────────┐  │
│  │  Rust 后端（src-tauri/）                             │  │
│  │                                                     │  │
│  │  commands.rs      Tauri command 入口（11 个）        │  │
│  │  session.rs       JSONL 读取、目录扫描、全文搜索      │  │
│  │  lib.rs           Tauri Builder 配置                 │  │
│  │  main.rs          进程入口                           │  │
│  └───────────────────┬────────────────────────────────┘  │
└─────────────────────-│─────────────────────────────────-─┘
                       │ std::fs / BufReader
              %USERPROFILE%\.claude\projects\
              └── <cwd-encoded>/
                  └── <sessionId>.jsonl
```

---

## 3. 目录结构

```
clio/
├── README.md
├── .gitignore
│
├── src-tauri/                  Rust 后端
│   ├── Cargo.toml              依赖声明（tauri 2、serde、walkdir、notify、memmap2）
│   ├── Cargo.lock
│   ├── build.rs                tauri-build 构建脚本
│   ├── tauri.conf.json         Tauri 应用配置（窗口、bundle、CSP）
│   ├── capabilities/
│   │   └── default.json        Tauri 2 权限声明
│   └── src/
│       ├── main.rs             进程入口（windows_subsystem = "windows"）
│       ├── lib.rs              Tauri Builder + command 注册
│       ├── session.rs          JSONL 读取核心逻辑
│       └── commands.rs         前端可调用的 Tauri commands
│
└── ui/                         前端
    ├── package.json            Vite + TypeScript + @tauri-apps/api
    ├── vite.config.ts          构建配置（outDir → ../dist）
    ├── tsconfig.json
    └── src/
        ├── index.html          主 HTML（待从 sesward 迁移）
        ├── app.ts              主逻辑（待迁移）
        ├── pure.ts             纯函数（待迁移）
        ├── message-render.ts   消息渲染（待迁移）
        ├── settings.ts         设置面板（待迁移）
        └── session-view.ts     状态机（待迁移）
```

---

## 4. 前后端接口（Tauri Commands）

前端通过 `invoke(name, args)` 调用，对应 sesward 的 `window.sesward.*` bridge。

| Command | 参数 | 返回 | 说明 |
|---------|------|------|------|
| `list_sessions` | `includeArchived?`, `search?` | `SessionSummary[]` | 扫描 JSONL 目录，按 lastModified 降序 |
| `get_messages` | `sessionId`, `cursor?`, `pageSize?` | `MessagePage` | offset 分页读取消息 |
| `get_last_messages` | `sessionId`, `count?` | `MessagePage` | 从文件末尾反向读最新 N 条 |
| `get_usage` | `sessionId` | `TokenUsage` | 累加 input/output/cache token 用量 |
| `search_messages` | `query`, `limit?` | `SearchHit[]` | 跨会话全文搜索（JSONL 行扫描） |
| `rename_session` | `sessionId`, `title` | `bool` | 写 JSON sidecar（待实现） |
| `tag_session` | `sessionId`, `tag?` | `bool` | 写 JSON sidecar（待实现） |
| `archive_session` | `sessionId`, `archived` | `bool` | 写 JSON sidecar（待实现） |
| `open_path` | `dirPath` | `bool` | 在资源管理器打开目录 |
| `resume_command` | `sessionId` | `String` | 返回 `claude --resume <id>` 字符串 |
| `open_in_terminal` | `sessionId`, `cwd` | `bool` | 打开 cmd.exe 并执行 resume |

---

## 5. 数据流

### 5.1 会话列表加载

```
前端 app.ts                   Rust session.rs
─────────────────────────────────────────────────────
invoke('list_sessions')  →    WalkDir(%USERPROFILE%/.claude/projects)
                              对每个 .jsonl：
                                fs::metadata → file_size, last_modified
                                BufReader 扫描 → cwd, first_prompt, created_at
                              sort by last_modified desc
                         ←    Vec<SessionSummary>
```

### 5.2 消息加载（尾页优先）

```
前端 app.ts                   Rust session.rs
─────────────────────────────────────────────────────
invoke('get_last_messages',
  { sessionId, count: 200 })  →  find_session_path(sessionId)
                                  BufReader 顺序读全部消息行
                                  取末尾 200 条
                              ←  MessagePage { messages, hasMore, totalCount }

// 滚动到顶部时加载更早消息
invoke('get_messages',
  { sessionId, cursor })      →  decode base64 cursor → offset
                                  跳过 offset 行，取 pageSize 条
                              ←  MessagePage
```

### 5.3 全文搜索

```
前端                          Rust session.rs
─────────────────────────────────────────────────────
invoke('search_messages',
  { query, limit: 30 })       →  WalkDir 遍历所有 .jsonl
                                  每行 to_lowercase().contains(query)
                                  命中则截取前 200 字符作 snippet
                              ←  Vec<SearchHit>
```

---

## 6. JSONL 格式说明

Claude Code 写入的每行 JSON 有以下关键字段：

```jsonc
{
  "type": "summary" | "message",   // summary = 会话头部信息
  "uuid": "...",
  "sessionId": "...",
  "timestamp": 1234567890123,       // Unix ms
  "cwd": "/path/to/project",        // 仅出现在 summary 行
  "gitBranch": "main",
  "message": {
    "role": "user" | "assistant",
    "content": "..." | [{"type":"text","text":"..."}],
    "usage": {
      "input_tokens": 100,
      "output_tokens": 200,
      "cache_read_input_tokens": 50,
      "cache_creation_input_tokens": 0
    }
  }
}
```

工具调用（`tool_use` / `tool_result`）在 content 数组里，`session.rs` 目前只提取 `type=text` 的部分。完整工具调用展示需要在 `extract_text` 里处理 `tool_use` / `tool_result` 条目（后续迭代）。

---

## 7. 元数据持久化（待实现）

rename / tag / archive 目前是 no-op stub。计划存为每个会话的 JSON sidecar：

```
%USERPROFILE%\.claude\projects\<dir>\<sessionId>.clio.json
{
  "customTitle": "...",
  "tags": ["foo", "bar"],
  "archived": false
}
```

这样不污染 Claude Code 的 JSONL，也不需要额外数据库。

---

## 8. 与 sesward（Electron 版）的对比

| 维度 | sesward (Electron) | clio (Tauri 2) |
|------|--------------------|----------------|
| 安装包 | ~90 MB（已瘦身）| ~10–20 MB（预估）|
| 运行时 | Chromium + Node.js | WebView2（系统级）|
| 后端进程 | Node server（named pipe） | 无独立进程 |
| 读写能力 | 有输入框、turn runner、SDK | 纯只读（resume 在终端） |
| 数据存储 | SQLite + JSONL | 纯 JSONL + sidecar JSON |
| 状态 | 生产可用 | 开发中（骨架阶段） |

---

## 9. 下一步迭代

| 阶段 | 任务 |
|------|------|
| P0 | `cargo check` 通过，`cargo tauri dev` 能启动（需安装 Tauri CLI） |
| P1 | 迁移前端：复制 sesward renderer，`window.sesward.*` → `invoke(...)` |
| P2 | 实现元数据 sidecar（rename / tag / archive） |
| P3 | 实现 file watcher（`notify` crate），会话列表自动刷新 |
| P4 | `cargo tauri build` 出 `.msi`，对比体积 |

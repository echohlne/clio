# clio — 架构文档

**版本：** 0.3 · 2026-12-26  
**定位：** AI CLI 会话浏览器（Claude Code 优先，Gemini/Codex 等后续接入），Tauri 2 / Rust 实现，替代 Electron 版 sesward。

---

## 1. 目标与约束

| 目标 | 说明 |
|------|------|
| 安装包 ≤ 20 MB | WebView2（Windows）/ WKWebView（macOS）/ WebKitGTK（Linux）系统级，不打包 |
| 只读浏览 | 不发 prompt、不调 SDK；终端 resume 是唯一交互出口 |
| 多工具适配 | 统一数据模型 + 适配器模式，接入 Codex 等新工具不改核心与展示层 |
| 未来远程能力 | 所有接口 async 签名，本地文件实现可平滑替换为远程/同步实现 |
| 零额外运行时 | 不依赖 Node.js、named pipe server、SQLite |

---

## 2. 分层总览

```
┌─────────────────────────────────────────────────────────┐
│  Layer 1 · 展示层  (ui/ — TypeScript / Vite)             │
│  会话列表、消息气泡、标签页、搜索、主题/字体/过滤设置     │
│  只知道统一接口，不知道数据来自哪个工具                   │
└──────────────────┬──────────────────────────────────────┘
                   │ invoke(command, args)
┌──────────────────▼──────────────────────────────────────┐
│  Layer 2 · 命令层  (src-tauri/src/commands/)             │
│  Tauri commands：参数校验、错误转 String、类型序列化     │
│  不含业务逻辑，只做委派                                  │
└──────────────────┬──────────────────────────────────────┘
                   │ 函数调用
┌──────────────────▼──────────────────────────────────────┐
│  Layer 3 · 核心逻辑层  (src-tauri/src/core/)            │
│  统一数据模型：Session / Message / SearchHit / TokenUsage│
│  业务接口：SessionStore trait（async）                   │
│  业务规则：分页游标、排序、过滤、sidecar 元数据           │
└──────────────────┬──────────────────────────────────────┘
                   │ trait SessionStore 实现
┌──────────────────▼──────────────────────────────────────┐
│  Layer 4 · 模型适配层  (src-tauri/src/adapters/)        │
│  ClaudeAdapter   — 读 ~/.claude/projects/*.jsonl        │
│  CodexAdapter   — （未来）                               │
│  每个适配器把工具私有格式翻译成统一模型                   │
└──────────────────┬──────────────────────────────────────┘
                   │ trait Storage 实现
┌──────────────────▼──────────────────────────────────────┐
│  Layer 5 · 系统适配层  (src-tauri/src/storage/)         │
│  Storage trait（async）：read/write/list/meta/watch     │
│  LocalStorage — std::fs，跨平台路径（dirs crate）        │
│  RemoteStorage — （未来）HTTP/WebSocket/云同步           │
└─────────────────────────────────────────────────────────┘
```

**依赖方向自上而下单向**：展示层 → 命令层 → 核心层 → 适配层 → 存储层。反向依赖为零；核心层不 `use` 任何适配器具体类型，只通过 `Arc<dyn SessionStore>` 与 `Arc<dyn Storage>` 组合。

---

## 3. 目录结构

```
clio/
├── ARCHITECTURE.md
├── src-tauri/
│   ├── Cargo.toml
│   ├── tauri.conf.json
│   ├── capabilities/default.json
│   └── src/
│       ├── main.rs               进程入口
│       ├── lib.rs                 Tauri Builder + 依赖注入
│       ├── commands/mod.rs        Layer 2 — Tauri commands
│       ├── core/
│       │   ├── mod.rs
│       │   ├── model.rs           Layer 3 — 统一数据模型
│       │   └── store.rs           Layer 3 — SessionStore trait
│       ├── adapters/
│       │   ├── mod.rs
│       │   └── claude.rs          Layer 4 — Claude JSONL 适配器
│       └── storage/
│           ├── mod.rs             Layer 5 — Storage trait
│           └── local.rs           LocalStorage 实现
└── ui/
    ├── package.json               Vite + TS + @tauri-apps/api
    ├── vite.config.ts
    ├── tsconfig.json
    └── src/                       Layer 1 —（迁移中）
```

---

## 4. 关键接口

### 4.1 统一数据模型（core/model.rs）— 分层模型策略

核心模型 = 最小公约数字段 + `extra` 扩展字段：

```rust
pub struct Session {
    pub id: String,                 // "claude:<sessionId>" — 全局唯一
    pub source: String,             // "claude" / "codex" / ...
    pub native_id: String,          // 工具原始 id
    pub cwd: String,
    pub first_prompt: Option<String>,
    pub last_modified: u64,         // Unix ms
    pub created_at: u64,
    pub archived: bool,
    pub tags: Vec<String>,
    pub custom_title: Option<String>,
    pub file_size: u64,
    pub is_human_initiated: bool,
    pub extra: HashMap<String, serde_json::Value>,
    //     ^ Claude 放 gitBranch/tokenUsage；Codex 放 model/cost…
}

pub enum MessageContent {
    Text(String),                   // 大多数消息
    Blocks(Vec<ContentBlock>),      // tool_use / tool_result / thinking
}
```

展示层根据 `session.source` 决定如何解读 `extra`（如 Claude 的 gitBranch 徽章）。新增工具不需要动核心模型。

### 4.2 SessionStore trait（core/store.rs）

```rust
#[async_trait]
pub trait SessionStore: Send + Sync {
    fn source(&self) -> &'static str;
    async fn list_sessions(&self, opts: &ListOpts) -> Result<Vec<Session>>;
    async fn get_messages(&self, native_id: &str, cursor: Option<&str>, page_size: usize)
        -> Result<MessagePage>;
    async fn get_last_messages(&self, native_id: &str, count: usize) -> Result<MessagePage>;
    async fn get_usage(&self, native_id: &str) -> Result<TokenUsage>;
    async fn search(&self, query: &str, limit: usize) -> Result<Vec<SearchHit>>;
    fn sidecar_path(&self, native_id: &str) -> Result<PathBuf>;
    fn resume_command(&self, native_id: &str) -> Option<String>;   // 可选能力
}
```

全 async：当前实现是同步文件 I/O 包在 async 签名里，未来接远程会话不需要改接口。

### 4.3 Storage trait（storage/mod.rs）

```rust
#[async_trait]
pub trait Storage: Send + Sync {
    async fn read_lines(&self, path: &Path) -> Result<Vec<String>>;
    async fn write_file(&self, path: &Path, content: &[u8]) -> Result<()>;  // 原子写
    async fn read_file(&self, path: &Path) -> Result<Vec<u8>>;
    async fn exists(&self, path: &Path) -> bool;
    async fn list_dir(&self, path: &Path) -> Result<Vec<PathBuf>>;
    async fn file_meta(&self, path: &Path) -> Result<FileMeta>;
    fn home_dir(&self) -> PathBuf;             // dirs::home_dir() 跨平台
    fn app_data_dir(&self, app: &str) -> PathBuf;
}
```

`LocalStorage` 用 `dirs` crate 解决 Windows/macOS/Linux 的 home 与 data 目录差异；写入走 tmp→rename 原子操作。远程/云同步未来在 Layer 5 增加实现即可。

---

## 5. 前后端接口（Tauri Commands）

| Command | 参数 | 返回 |
|---------|------|------|
| `list_sessions` | `includeArchived?`, `search?`, `humanOnly?` | `{ sessions: Session[], total: number }` |
| `get_session` | `sessionId` | `Session` |
| `get_messages` | `sessionId`, `cursor?`, `pageSize?` | `MessagePage` |
| `get_last_messages` | `sessionId`, `count?` | `MessagePage` |
| `get_tree_messages` | `sessionId`, `limit?` | `MessagePage`（含子代理消息） |
| `get_usage` | `sessionId` | `TokenUsage` |
| `search_messages` | `query`, `limit?` | `{ hits: SearchHit[] }` |
| `search_session_messages` | `sessionId`, `query`, `limit?` | `SearchHit[]` |
| `export_session_html` | `sessionId`, `html` | `{ ok, path }` |
| `export_session_jsonl` | `sessionId` | `{ ok, path }` |
| `rename_session` | `sessionId`, `title` | `{ ok }` |
| `tag_session` | `sessionId`, `tag?` | `{ ok }` |
| `archive_session` | `sessionId`, `archived` | `{ ok }` |
| `pin_session` | `sessionId`, `pinned` | `{ ok }` |
| `fork_session` | `sessionId` | `{ ok, newId }` |
| `get_tag_registry` | — | `TagDef[]` |
| `set_tag_registry` | `tags` | `{ ok }` |
| `open_path` | `dirPath` | `{ ok }` |
| `resume_command` | `sessionId` | `String` |
| `open_in_terminal` | `sessionId`, `cwd` | `{ ok }` |
| `claude_get_path` | — | `string \| null` |
| `claude_set_path` | `path` | `{ ok }` |

依赖注入：`lib.rs` 里 `tauri::Builder::manage(AppState { store, storage })`，commands 通过 `State<AppState>` 取 `Arc<dyn SessionStore>`。换适配器只改这一处组装代码。

---

## 6. 数据流示例（会话列表）

```
invoke('list_sessions')
  → commands::list_sessions(state, opts)     Layer 2 校验/委派
  → store.list_sessions(&opts)               dyn SessionStore 分发
  → ClaudeAdapter::list_sessions             Layer 4 翻译 Claude 私有格式
      storage.file_meta(path)                Layer 5 跨平台元数据
      storage.read_lines(path)               Layer 5 读 JSONL
      read_sidecar_meta(native_id)           Layer 4 读 .clio.json
      → 组装统一 Session（extra 放 gitBranch…）
  ← Vec<Session> → serde 序列化 → 前端 JSON
```

---

## 7. 元数据持久化

rename / tag / archive 写到与 JSONL 同目录的 sidecar：

```
<home>/.claude/projects/<dir>/<sessionId>.clio.json
{
  "customTitle": "重构调研",
  "tags": ["rust", "p0"],
  "archived": false
}
```

不污染 Claude Code 的 JSONL，不需要数据库；核心层 `write_sidecar_field` 读-改-写，适配器只需提供路径。

---

## 8. 扩展路径

| 需求 | 改动范围 |
|------|---------|
| 接入 Codex | 新增 `adapters/codex.rs` 实现 `SessionStore`；组装处（lib.rs）注册 |
| 多工具同显 | `AppState.store` 改为 `Vec<Arc<dyn SessionStore>>`，核心层聚合排序 |
| 远程会话/同步 | `storage/` 新增 `RemoteStorage` 实现 `Storage` trait |
| macOS/Linux | Layer 5 的 `dirs` 已跨平台；Layer 1 CSS 兼容 WKWebView；构建走对应平台 |
| 文件监听自动刷新 | Layer 5 增加 `watch()` + notify crate，命令层发 Tauri event |

---

## 9. 与 sesward（Electron 版）的对比

| 维度 | sesward | clio |
|------|---------|------|
| 安装包 | ~90 MB | ~10–20 MB（预估） |
| 渲染引擎 | 自带 Chromium | 系统级 WebView（跨平台） |
| 后端进程 | Node server（named pipe） | 同进程 Rust |
| 数据访问 | SQLite + JSONL 双写 | 纯 JSONL + sidecar |
| 多工具支持 | 无（Claude 专用，格式耦合） | 适配器模式，核心层工具无关 |
| 远程能力 | 无 | 接口层已留 async 扩展位 |
| 状态 | 生产可用（存量冻结） | 开发中 |

---

## 10. 迭代路线

| 阶段 | 任务 |
|------|------|
| P0 | `cargo check` 通过；`cargo tauri dev` 启动占位窗口 |
| P1 | 迁移前端：sesward renderer → ui/src，`window.sesward.*` → `invoke(...)`，DTO 对齐统一模型 |
| P2 | `MessageContent::Blocks` 完整渲染（tool_use / thinking / diff） |
| P3 | Storage trait 增加 watch + notify，会话列表与打开会话自动刷新 |
| P4 | `cargo tauri build` 出 `.msi`，对比体积 |
| P5 | CodexAdapter 调研与实现 |

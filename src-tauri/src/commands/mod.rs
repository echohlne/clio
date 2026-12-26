// commands — 展示层入口（Tauri commands，Layer 2 命令层）
//
// 职责：参数校验、错误转 String、把 Rust 类型序列化成前端可用 JSON。
// 不含业务逻辑，只做委派。

use std::sync::Arc;

use serde::Serialize;
use tauri::State;

use crate::core::model::{MessagePage, Session, TokenUsage};
use crate::core::store::{ListOpts, SessionStore};
use crate::storage::Storage;

// ── 应用状态（注入 Tauri manage）────────────────────────────────────────────

pub struct AppState {
    pub store: Arc<dyn SessionStore>,
    pub storage: Arc<dyn Storage>,
}

// ── 握手 ──────────────────────────────────────────────────────────────────────

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct HelloResult {
    pub ok: bool,
    pub client: String,
    pub version: String,
}

#[tauri::command]
pub fn hello(app: tauri::AppHandle) -> HelloResult {
    HelloResult {
        ok: true,
        client: "clio".to_string(),
        version: app.package_info().version.to_string(),
    }
}

// ── 会话 ──────────────────────────────────────────────────────────────────────

#[tauri::command]
pub async fn list_sessions(
    state: State<'_, AppState>,
    include_archived: Option<bool>,
    search: Option<String>,
    human_only: Option<bool>,
) -> Result<serde_json::Value, String> {
    let opts = ListOpts {
        include_archived: include_archived.unwrap_or(false),
        search,
        human_only: human_only.unwrap_or(false),
    };
    let sessions = state
        .store
        .list_sessions(&opts)
        .await
        .map_err(|e| e.to_string())?;
    let total = sessions.len();
    Ok(serde_json::json!({ "sessions": sessions, "total": total }))
}

#[tauri::command]
pub async fn get_session(
    state: State<'_, AppState>,
    session_id: String,
) -> Result<Session, String> {
    state
        .store
        .get_session(&session_id)
        .await
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn get_messages(
    state: State<'_, AppState>,
    session_id: String,
    cursor: Option<String>,
    page_size: Option<usize>,
) -> Result<MessagePage, String> {
    state
        .store
        .get_messages(&session_id, cursor.as_deref(), page_size.unwrap_or(50))
        .await
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn get_last_messages(
    state: State<'_, AppState>,
    session_id: String,
    count: Option<usize>,
) -> Result<MessagePage, String> {
    state
        .store
        .get_last_messages(&session_id, count.unwrap_or(200))
        .await
        .map_err(|e| e.to_string())
}

/// 调用树用：整段会话消息 + 归属到具体工具调用的子代理（sidechain）线程
#[tauri::command]
pub async fn get_tree_messages(
    state: State<'_, AppState>,
    session_id: String,
    count: Option<usize>,
) -> Result<MessagePage, String> {
    state
        .store
        .get_tree_messages(&session_id, count.unwrap_or(200))
        .await
        .map_err(|e| e.to_string())
}

/// 会话内全文搜索：返回命中的 messageId + 上下文片段（覆盖整段会话，不只是已加载窗口）
#[tauri::command]
pub async fn search_session_messages(
    state: State<'_, AppState>,
    session_id: String,
    query: String,
    limit: Option<usize>,
) -> Result<serde_json::Value, String> {
    let limit = limit.unwrap_or(500);
    // 多要一条用来判断是否被截断，前端据此提示「只显示前 N 条」
    let mut hits = state
        .store
        .search_in_session(&session_id, &query, limit.saturating_add(1))
        .await
        .map_err(|e| e.to_string())?;
    let truncated = hits.len() > limit;
    if truncated {
        hits.truncate(limit);
    }
    Ok(serde_json::json!({ "hits": hits, "truncated": truncated }))
}

#[tauri::command]
pub async fn get_usage(
    state: State<'_, AppState>,
    session_id: String,
) -> Result<TokenUsage, String> {
    state
        .store
        .get_usage(&session_id)
        .await
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn search_messages(
    state: State<'_, AppState>,
    query: String,
    limit: Option<usize>,
) -> Result<serde_json::Value, String> {
    let hits = state
        .store
        .search(&query, limit.unwrap_or(30))
        .await
        .map_err(|e| e.to_string())?;
    // 对齐 list_sessions 的返回形状：前端统一读 { hits }
    Ok(serde_json::json!({ "hits": hits }))
}

// ── 导出（写入用户「下载」目录，绕过 WebView 的 Blob 下载限制）───────────────

/// 会话 id → 文件名安全前缀（uuid 截前 8 位；非 uuid 时整体清洗）
fn export_stem(session_id: &str) -> String {
    let cleaned: String = session_id
        .chars()
        .filter(|c| c.is_ascii_alphanumeric() || *c == '-')
        .collect();
    let stem: String = cleaned.chars().take(8).collect();
    if stem.is_empty() {
        "session".to_string()
    } else {
        stem
    }
}

fn downloads_dir() -> Result<std::path::PathBuf, String> {
    dirs::download_dir().ok_or_else(|| "cannot resolve downloads directory".to_string())
}

/// 导出文件路径：带时间戳，避免重复导出 / 同前缀会话静默覆盖已有文件
fn export_path(session_id: &str, ext: &str) -> Result<std::path::PathBuf, String> {
    let stamp = chrono::Local::now().format("%Y%m%d-%H%M%S").to_string();
    let dir = downloads_dir()?;
    let stem = export_stem(session_id);
    // 秒级时间戳仍可能撞名（同一秒导出两次），撞名时追加序号，绝不覆盖已有文件
    for n in 0..100u32 {
        let name = if n == 0 {
            format!("clio-{}-{}.{}", stem, stamp, ext)
        } else {
            format!("clio-{}-{}-{}.{}", stem, stamp, n, ext)
        };
        let path = dir.join(name);
        if !path.exists() {
            return Ok(path);
        }
    }
    Err("cannot find a free export file name".to_string())
}

/// 导出 HTML：前端渲染好的完整 HTML 字符串由后端落盘，返回绝对路径
#[tauri::command]
pub async fn export_session_html(
    session_id: String,
    html: String,
) -> Result<serde_json::Value, String> {
    let path = export_path(&session_id, "html")?;
    std::fs::write(&path, html.into_bytes()).map_err(|e| e.to_string())?;
    Ok(serde_json::json!({ "ok": true, "path": path.display().to_string() }))
}

/// 导出原始 JSONL：复制会话源文件到「下载」目录，返回绝对路径
#[tauri::command]
pub async fn export_session_jsonl(
    state: State<'_, AppState>,
    session_id: String,
) -> Result<serde_json::Value, String> {
    let src = state
        .store
        .session_file_path(&session_id)
        .map_err(|e| e.to_string())?;
    let bytes = state
        .storage
        .read_file(&src)
        .await
        .map_err(|e| e.to_string())?;
    let path = export_path(&session_id, "jsonl")?;
    std::fs::write(&path, bytes).map_err(|e| e.to_string())?;
    Ok(serde_json::json!({ "ok": true, "path": path.display().to_string() }))
}

// ── 元数据写入 ────────────────────────────────────────────────────────────────

#[tauri::command]
pub async fn rename_session(
    state: State<'_, AppState>,
    session_id: String,
    title: String,
) -> Result<serde_json::Value, String> {
    write_sidecar_field(&state, &session_id, "customTitle", serde_json::json!(title)).await?;
    Ok(serde_json::json!({ "ok": true }))
}

#[tauri::command]
pub async fn tag_session(
    state: State<'_, AppState>,
    session_id: String,
    tag: Option<String>,
) -> Result<serde_json::Value, String> {
    let val = match tag {
        // 逗号只是批量输入的分隔符：空段直接丢弃（"a,,b" → ["a","b"]），
        // 并保留段内空格修剪；全部为空则视为清除标签
        Some(t) if !t.is_empty() => {
            let tags: Vec<String> = t
                .split(',')
                .map(|s| s.trim().to_string())
                .filter(|s| !s.is_empty())
                .collect();
            if tags.is_empty() {
                serde_json::Value::Null
            } else {
                serde_json::json!(tags)
            }
        }
        _ => serde_json::Value::Null,
    };
    write_sidecar_field(&state, &session_id, "tags", val).await?;
    Ok(serde_json::json!({ "ok": true }))
}

#[tauri::command]
pub async fn archive_session(
    state: State<'_, AppState>,
    session_id: String,
    archived: bool,
) -> Result<serde_json::Value, String> {
    write_sidecar_field(&state, &session_id, "archived", serde_json::json!(archived)).await?;
    Ok(serde_json::json!({ "ok": true }))
}

async fn write_sidecar_field(
    state: &State<'_, AppState>,
    native_id: &str,
    field: &str,
    value: serde_json::Value,
) -> Result<(), String> {
    let path = state
        .store
        .sidecar_path(native_id)
        .map_err(|e| e.to_string())?;
    // 读-改-写整份 sidecar 是非原子的：改名 / 打标签 / 置顶并发时各自读旧值
    // 再整份写回，后写的会覆盖先写的。写入是低频操作，全局互斥即可，
    // 不必按路径分片
    let _guard = SIDECAR_WRITE_LOCK.lock().await;
    let mut obj: serde_json::Map<String, serde_json::Value> = if state.storage.exists(&path).await {
        let bytes = state
            .storage
            .read_file(&path)
            .await
            .map_err(|e| e.to_string())?;
        match serde_json::from_slice(&bytes) {
            Ok(v) => v,
            // 损坏（写到一半被 kill / 磁盘满）时不能静默清空整份元数据——
            // 否则下一次写入就把标题 / 标签 / 归档全部丢掉且无提示。
            // 保留现场到 *.bad 备份后向前端报错，由用户决定是否重写
            Err(_) => {
                let bad = path.with_extension("json.bad");
                let _ = std::fs::copy(&path, &bad);
                return Err(format!(
                    "sidecar 文件损坏，已备份到 {}；请手工修复后再试",
                    bad.display()
                ));
            }
        }
    } else {
        serde_json::Map::new()
    };
    if value.is_null() {
        obj.remove(field);
    } else {
        obj.insert(field.to_string(), value);
    }
    if let Some(parent) = path.parent() {
        state
            .storage
            .create_dir_all(parent)
            .await
            .map_err(|e| e.to_string())?;
    }
    let content = serde_json::to_vec_pretty(&obj).map_err(|e| e.to_string())?;
    state
        .storage
        .write_file(&path, &content)
        .await
        .map_err(|e| e.to_string())?;
    Ok(())
}

/// sidecar 读-改-写的进程内互斥（见 write_sidecar_field 注释）。
/// 用 tokio 异步锁：guard 要跨 .await 持有，std 锁不满足 Send
static SIDECAR_WRITE_LOCK: std::sync::LazyLock<tokio::sync::Mutex<()>> =
    std::sync::LazyLock::new(|| tokio::sync::Mutex::new(()));

// ── Fork ──────────────────────────────────────────────────────────────────────

#[tauri::command]
pub async fn fork_session(
    state: State<'_, AppState>,
    session_id: String,
) -> Result<serde_json::Value, String> {
    let new_id = state
        .store
        .fork(&session_id)
        .await
        .map_err(|e| e.to_string())?;
    Ok(serde_json::json!({ "sessionId": new_id }))
}

// ── 标签注册表（持久化到文件，不依赖 WebView localStorage origin）────────────

/// 注册表新位置：应用自身数据目录（app_data_dir），
/// 不再把应用状态写进 Claude Code 的数据目录（N-13①）
fn tag_registry_path(storage: &Arc<dyn Storage>) -> std::path::PathBuf {
    storage.app_data_dir("clio").join("tag-registry.json")
}

/// 旧位置（v0.3.x 之前写到 ~/.claude/projects/）：只读迁移用
fn tag_registry_legacy_path(storage: &Arc<dyn Storage>) -> std::path::PathBuf {
    storage
        .home_dir()
        .join(".claude")
        .join("projects")
        .join("clio-tag-registry.json")
}

#[tauri::command]
pub async fn get_tag_registry(state: State<'_, AppState>) -> Result<serde_json::Value, String> {
    let path = tag_registry_path(&state.storage);
    // 自动迁移：旧位置（~/.claude/projects/clio-tag-registry.json）→ 新位置（app_data_dir）
    // 仅在新位置不存在且旧位置存在时执行一次；迁移后旧文件保留（Claude Code 不会被影响）
    if !state.storage.exists(&path).await {
        let legacy = tag_registry_legacy_path(&state.storage);
        if state.storage.exists(&legacy).await {
            if let Ok(bytes) = state.storage.read_file(&legacy).await {
                if let Some(parent) = path.parent() {
                    let _ = state.storage.create_dir_all(parent).await;
                }
                let _ = state.storage.write_file(&path, &bytes).await;
            }
        }
    }
    if !state.storage.exists(&path).await {
        return Ok(serde_json::json!([]));
    }
    let bytes = state
        .storage
        .read_file(&path)
        .await
        .map_err(|e| e.to_string())?;
    let val: serde_json::Value = serde_json::from_slice(&bytes).unwrap_or(serde_json::json!([]));
    Ok(val)
}

#[tauri::command]
pub async fn set_tag_registry(
    state: State<'_, AppState>,
    tags: serde_json::Value,
) -> Result<serde_json::Value, String> {
    let path = tag_registry_path(&state.storage);
    if let Some(parent) = path.parent() {
        state
            .storage
            .create_dir_all(parent)
            .await
            .map_err(|e| e.to_string())?;
    }
    let bytes = serde_json::to_vec_pretty(&tags).map_err(|e| e.to_string())?;
    state
        .storage
        .write_file(&path, &bytes)
        .await
        .map_err(|e| e.to_string())?;
    Ok(serde_json::json!({ "ok": true }))
}

#[tauri::command]
pub async fn pin_session(
    state: State<'_, AppState>,
    session_id: String,
    pinned: bool,
) -> Result<serde_json::Value, String> {
    write_sidecar_field(&state, &session_id, "pinned", serde_json::json!(pinned)).await?;
    Ok(serde_json::json!({ "ok": true }))
}

// ── Claude Code 可执行文件探测 ────────────────────────────────────────────────

/// 用户手动指定路径的持久化文件（app_data_dir/claude_path.txt）
fn claude_path_file(storage: &Arc<dyn Storage>) -> std::path::PathBuf {
    storage.app_data_dir("clio").join("claude_path.txt")
}

/// 探测本机 claude 可执行文件：优先用户手动指定，其次 PATH/常见安装位置
#[tauri::command]
pub async fn claude_get_path(state: State<'_, AppState>) -> Result<Option<String>, String> {
    // 1. 用户手动指定的路径（通过 storage 读，不直接用 std::fs）
    let stored = claude_path_file(&state.storage);
    if state.storage.exists(&stored).await {
        if let Ok(bytes) = state.storage.read_file(&stored).await {
            let p = String::from_utf8_lossy(&bytes).trim().to_string();
            if !p.is_empty() && std::path::Path::new(&p).exists() {
                return Ok(Some(p));
            }
        }
    }

    // 2. PATH 上的 claude（Windows: where；Unix: which）
    // process::Command 的子进程调用是同步的，但很快（只是路径查询），
    // 且没有 async API；用 spawn_blocking 让它不阻塞 tokio worker
    let finder = if cfg!(windows) { "where" } else { "which" };
    let found = tokio::task::spawn_blocking(move || {
        std::process::Command::new(finder)
            .arg("claude")
            .output()
            .ok()
    })
    .await
    .ok()
    .flatten();
    if let Some(out) = found {
        if out.status.success() {
            let s = String::from_utf8_lossy(&out.stdout);
            if let Some(first) = s.lines().map(str::trim).find(|l| !l.is_empty()) {
                return Ok(Some(first.to_string()));
            }
        }
    }

    // 3. 常见安装位置（npm 全局 / volta / fnm / native installer）
    let home = state.storage.home_dir();
    let mut candidates: Vec<std::path::PathBuf> = Vec::new();
    if let Ok(appdata) = std::env::var("APPDATA") {
        candidates.push(
            std::path::PathBuf::from(&appdata)
                .join("npm")
                .join("claude.cmd"),
        );
    }
    if let Ok(local) = std::env::var("LOCALAPPDATA") {
        candidates.push(
            std::path::PathBuf::from(&local)
                .join("volta")
                .join("bin")
                .join("claude.exe"),
        );
        candidates.push(
            std::path::PathBuf::from(&local)
                .join("Programs")
                .join("claude")
                .join("claude.exe"),
        );
    }
    candidates.push(home.join(".volta").join("bin").join("claude.exe"));
    candidates.push(home.join(".local").join("bin").join("claude"));
    candidates.push(home.join(".claude").join("local").join("claude.exe"));
    for c in candidates {
        if c.exists() {
            return Ok(Some(c.display().to_string()));
        }
    }
    Ok(None)
}

/// 保存/清除用户手动指定的 claude 路径（空字符串 = 清除，恢复自动探测）
#[tauri::command]
pub async fn claude_set_path(
    state: State<'_, AppState>,
    path: String,
) -> Result<serde_json::Value, String> {
    let p = path.trim().to_string();
    if !p.is_empty() && !std::path::Path::new(&p).exists() {
        return Err(format!("文件不存在: {}", p));
    }
    let file = claude_path_file(&state.storage);
    if let Some(parent) = file.parent() {
        state
            .storage
            .create_dir_all(parent)
            .await
            .map_err(|e| e.to_string())?;
    }
    state
        .storage
        .write_file(&file, p.as_bytes())
        .await
        .map_err(|e| e.to_string())?;
    Ok(serde_json::json!({ "ok": true }))
}

// ── Shell ─────────────────────────────────────────────────────────────────────

#[tauri::command]
pub fn open_path(dir_path: String) -> Result<serde_json::Value, String> {
    std::process::Command::new("explorer.exe")
        .arg(&dir_path)
        .spawn()
        .map_err(|e| e.to_string())?;
    Ok(serde_json::json!({ "ok": true }))
}

#[tauri::command]
pub fn resume_command(state: State<'_, AppState>, session_id: String) -> String {
    state
        .store
        .resume_command(&session_id)
        .unwrap_or_else(|| format!("# {} does not support resume", state.store.source()))
}

#[tauri::command]
pub fn open_in_terminal(
    state: State<'_, AppState>,
    session_id: String,
    cwd: String,
) -> Result<serde_json::Value, String> {
    let cmd = state
        .store
        .resume_command(&session_id)
        .ok_or_else(|| "this adapter does not support terminal resume".to_string())?;
    std::process::Command::new("cmd.exe")
        .args(["/c", "start", "cmd", "/k", &cmd])
        .current_dir(&cwd)
        .spawn()
        .map_err(|e| e.to_string())?;
    Ok(serde_json::json!({ "ok": true }))
}

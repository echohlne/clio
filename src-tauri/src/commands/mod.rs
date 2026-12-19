// commands — 展示层入口（Tauri commands，Layer 1 ↔ Layer 2 边界）
//
// 职责：参数校验、错误转 String、把 Rust 类型序列化成前端可用 JSON。
// 不包含业务逻辑，只做委派。

use std::sync::Arc;

use tauri::State;

use crate::core::model::{MessagePage, SearchHit, Session, TokenUsage};
use crate::core::store::{ListOpts, SessionStore};

// ── 应用状态（注入 Tauri manage）────────────────────────────────────────────

pub struct AppState {
    /// 当前激活的 SessionStore（单适配器，后续可改为 Vec<Arc<dyn SessionStore>>）
    pub store: Arc<dyn SessionStore>,
    /// 本地文件系统适配器（写 sidecar 用）
    pub storage: Arc<dyn crate::storage::Storage>,
}

// ── 命令实现 ──────────────────────────────────────────────────────────────────

#[tauri::command]
pub async fn list_sessions(
    state: State<'_, AppState>,
    include_archived: Option<bool>,
    search: Option<String>,
    human_only: Option<bool>,
) -> Result<Vec<Session>, String> {
    let opts = ListOpts {
        include_archived: include_archived.unwrap_or(false),
        search,
        human_only: human_only.unwrap_or(false),
    };
    state.store.list_sessions(&opts).await.map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn get_messages(
    state: State<'_, AppState>,
    native_id: String,
    cursor: Option<String>,
    page_size: Option<usize>,
) -> Result<MessagePage, String> {
    state.store
        .get_messages(&native_id, cursor.as_deref(), page_size.unwrap_or(50))
        .await
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn get_last_messages(
    state: State<'_, AppState>,
    native_id: String,
    count: Option<usize>,
) -> Result<MessagePage, String> {
    state.store
        .get_last_messages(&native_id, count.unwrap_or(200))
        .await
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn get_usage(
    state: State<'_, AppState>,
    native_id: String,
) -> Result<TokenUsage, String> {
    state.store.get_usage(&native_id).await.map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn search_messages(
    state: State<'_, AppState>,
    query: String,
    limit: Option<usize>,
) -> Result<Vec<SearchHit>, String> {
    state.store.search(&query, limit.unwrap_or(30)).await.map_err(|e| e.to_string())
}

// ── 元数据写入（读 sidecar → 修改 → 写回）───────────────────────────────────

#[tauri::command]
pub async fn rename_session(
    state: State<'_, AppState>,
    native_id: String,
    title: String,
) -> Result<bool, String> {
    write_sidecar_field(&state, &native_id, "customTitle", serde_json::json!(title)).await
}

#[tauri::command]
pub async fn tag_session(
    state: State<'_, AppState>,
    native_id: String,
    tag: Option<String>,
) -> Result<bool, String> {
    let val = match tag {
        Some(t) if !t.is_empty() => serde_json::json!(t.split(',').map(|s| s.trim()).collect::<Vec<_>>()),
        _ => serde_json::json!(null),
    };
    write_sidecar_field(&state, &native_id, "tags", val).await
}

#[tauri::command]
pub async fn archive_session(
    state: State<'_, AppState>,
    native_id: String,
    archived: bool,
) -> Result<bool, String> {
    write_sidecar_field(&state, &native_id, "archived", serde_json::json!(archived)).await
}

async fn write_sidecar_field(
    state: &State<'_, AppState>,
    native_id: &str,
    field: &str,
    value: serde_json::Value,
) -> Result<bool, String> {
    let path = state.store.sidecar_path(native_id).map_err(|e| e.to_string())?;
    // 读现有 sidecar（若无则从空对象开始）
    let mut obj: serde_json::Map<String, serde_json::Value> =
        if state.storage.exists(&path).await {
            let bytes = state.storage.read_file(&path).await.map_err(|e| e.to_string())?;
            serde_json::from_slice(&bytes).unwrap_or_default()
        } else {
            serde_json::Map::new()
        };
    // 更新字段
    if value.is_null() {
        obj.remove(field);
    } else {
        obj.insert(field.to_string(), value);
    }
    let content = serde_json::to_vec_pretty(&obj).map_err(|e| e.to_string())?;
    // 确保父目录存在
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent).map_err(|e| e.to_string())?;
    }
    state.storage.write_file(&path, &content).await.map_err(|e| e.to_string())?;
    Ok(true)
}

// ── Shell 操作 ────────────────────────────────────────────────────────────────

#[tauri::command]
pub fn open_path(dir_path: String) -> Result<bool, String> {
    std::process::Command::new("explorer.exe")
        .arg(&dir_path)
        .spawn()
        .map_err(|e| e.to_string())?;
    Ok(true)
}

#[tauri::command]
pub fn resume_command(
    state: State<'_, AppState>,
    native_id: String,
) -> String {
    state.store.resume_command(&native_id)
        .unwrap_or_else(|| format!("# {} does not support resume", state.store.source()))
}

#[tauri::command]
pub fn open_in_terminal(
    state: State<'_, AppState>,
    native_id: String,
    cwd: String,
) -> Result<bool, String> {
    let cmd = state.store.resume_command(&native_id)
        .ok_or_else(|| "this adapter does not support terminal resume".to_string())?;
    std::process::Command::new("cmd.exe")
        .args(["/c", "start", "cmd", "/k", &cmd])
        .current_dir(&cwd)
        .spawn()
        .map_err(|e| e.to_string())?;
    Ok(true)
}

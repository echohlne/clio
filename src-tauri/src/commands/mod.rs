// commands — 展示层入口（Tauri commands，Layer 2 命令层）
//
// 职责：参数校验、错误转 String、把 Rust 类型序列化成前端可用 JSON。
// 不含业务逻辑，只做委派。

use std::sync::Arc;

use serde::Serialize;
use tauri::State;

use crate::core::model::{MessagePage, SearchHit, Session, TokenUsage};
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
    let sessions = state.store.list_sessions(&opts).await.map_err(|e| e.to_string())?;
    let total = sessions.len();
    Ok(serde_json::json!({ "sessions": sessions, "total": total }))
}

#[tauri::command]
pub async fn get_session(
    state: State<'_, AppState>,
    session_id: String,
) -> Result<Session, String> {
    state.store.get_session(&session_id).await.map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn get_messages(
    state: State<'_, AppState>,
    session_id: String,
    cursor: Option<String>,
    page_size: Option<usize>,
) -> Result<MessagePage, String> {
    state.store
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
    state.store
        .get_last_messages(&session_id, count.unwrap_or(200))
        .await
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn get_usage(
    state: State<'_, AppState>,
    session_id: String,
) -> Result<TokenUsage, String> {
    state.store.get_usage(&session_id).await.map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn search_messages(
    state: State<'_, AppState>,
    query: String,
    limit: Option<usize>,
) -> Result<Vec<SearchHit>, String> {
    state.store.search(&query, limit.unwrap_or(30)).await.map_err(|e| e.to_string())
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
        Some(t) if !t.is_empty() => serde_json::json!(
            t.split(',').map(|s| s.trim().to_string()).collect::<Vec<_>>()
        ),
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
    let path = state.store.sidecar_path(native_id).map_err(|e| e.to_string())?;
    let mut obj: serde_json::Map<String, serde_json::Value> =
        if state.storage.exists(&path).await {
            let bytes = state.storage.read_file(&path).await.map_err(|e| e.to_string())?;
            serde_json::from_slice(&bytes).unwrap_or_default()
        } else {
            serde_json::Map::new()
        };
    if value.is_null() {
        obj.remove(field);
    } else {
        obj.insert(field.to_string(), value);
    }
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent).map_err(|e| e.to_string())?;
    }
    let content = serde_json::to_vec_pretty(&obj).map_err(|e| e.to_string())?;
    state.storage.write_file(&path, &content).await.map_err(|e| e.to_string())?;
    Ok(())
}

// ── Fork ──────────────────────────────────────────────────────────────────────

#[tauri::command]
pub async fn fork_session(
    state: State<'_, AppState>,
    session_id: String,
) -> Result<serde_json::Value, String> {
    let new_id = state.store.fork(&session_id).await.map_err(|e| e.to_string())?;
    Ok(serde_json::json!({ "sessionId": new_id }))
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
pub fn resume_command(
    state: State<'_, AppState>,
    session_id: String,
) -> String {
    state.store.resume_command(&session_id)
        .unwrap_or_else(|| format!("# {} does not support resume", state.store.source()))
}

#[tauri::command]
pub fn open_in_terminal(
    state: State<'_, AppState>,
    session_id: String,
    cwd: String,
) -> Result<serde_json::Value, String> {
    let cmd = state.store.resume_command(&session_id)
        .ok_or_else(|| "this adapter does not support terminal resume".to_string())?;
    std::process::Command::new("cmd.exe")
        .args(["/c", "start", "cmd", "/k", &cmd])
        .current_dir(&cwd)
        .spawn()
        .map_err(|e| e.to_string())?;
    Ok(serde_json::json!({ "ok": true }))
}

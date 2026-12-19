// commands.rs — Tauri commands（前端 invoke 入口）
//
// 对应 Electron 版 preload bridge 的只读子集。

use crate::session::{self, MessagePage, SessionSummary, TokenUsage};

#[tauri::command]
pub fn list_sessions(include_archived: Option<bool>, search: Option<String>) -> Result<Vec<SessionSummary>, String> {
    session::list_sessions(include_archived.unwrap_or(false), search.as_deref())
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub fn get_messages(session_id: String, cursor: Option<String>, page_size: Option<usize>) -> Result<MessagePage, String> {
    let offset = cursor
        .and_then(|c| decode_offset(&c))
        .unwrap_or(0);
    session::get_messages(&session_id, offset, page_size.unwrap_or(50))
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub fn get_last_messages(session_id: String, count: Option<usize>) -> Result<MessagePage, String> {
    session::get_last_messages(&session_id, count.unwrap_or(200))
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub fn get_usage(session_id: String) -> Result<TokenUsage, String> {
    session::get_usage(&session_id).map_err(|e| e.to_string())
}

#[tauri::command]
pub fn search_messages(query: String, limit: Option<usize>) -> Result<Vec<SearchHit>, String> {
    crate::session::search(&query, limit.unwrap_or(30))
        .map_err(|e| e.to_string())
}

#[derive(serde::Serialize)]
pub struct SearchHit {
    pub message_id: String,
    pub session_id: String,
    pub snippet: String,
}

#[tauri::command]
pub fn rename_session(session_id: String, title: String) -> Result<bool, String> {
    // TODO: sidecar 元数据存储（title 写入 JSON sidecar）
    let _ = (session_id, title);
    Ok(true)
}

#[tauri::command]
pub fn tag_session(session_id: String, tag: Option<String>) -> Result<bool, String> {
    let _ = (session_id, tag);
    Ok(true)
}

#[tauri::command]
pub fn archive_session(session_id: String, archived: bool) -> Result<bool, String> {
    let _ = (session_id, archived);
    Ok(true)
}

#[tauri::command]
pub fn open_path(dir_path: String) -> Result<bool, String> {
    // 用 shell 插件在资源管理器打开
    std::process::Command::new("explorer.exe")
        .arg(&dir_path)
        .spawn()
        .map_err(|e| e.to_string())?;
    Ok(true)
}

#[tauri::command]
pub fn resume_command(session_id: String) -> String {
    format!("claude --resume {}", session_id)
}

#[tauri::command]
pub fn open_in_terminal(session_id: String, cwd: String) -> Result<bool, String> {
    std::process::Command::new("cmd.exe")
        .args(["/c", "start", "cmd", "/k", &format!("claude --resume {}", session_id)])
        .current_dir(&cwd)
        .spawn()
        .map_err(|e| e.to_string())?;
    Ok(true)
}

fn decode_offset(cursor: &str) -> Option<usize> {
    let bytes = base64_decode(cursor.as_bytes())?;
    let json = String::from_utf8(bytes).ok()?;
    let v: serde_json::Value = serde_json::from_str(&json).ok()?;
    v.get("offset").and_then(|o| o.as_u64()).map(|n| n as usize)
}

fn base64_decode(input: &[u8]) -> Option<Vec<u8>> {
    const CHARS: &[u8] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    let mut out = Vec::new();
    let mut buf = 0u32;
    let mut bits = 0u32;
    for &b in input {
        let ch = b as char;
        if ch == '=' || ch == '\n' || ch == '\r' { continue; }
        let idx = CHARS.iter().position(|&c| c == b)?;
        buf = (buf << 6) | idx as u32;
        bits += 6;
        if bits >= 8 {
            bits -= 8;
            out.push(((buf >> bits) & 0xff) as u8);
        }
    }
    Some(out)
}

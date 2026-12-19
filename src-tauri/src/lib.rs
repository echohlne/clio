// clio — Tauri 2 library root
// 四层架构：展示层(前端) ↔ 命令层 ↔ 核心逻辑层 ↔ 模型适配层 ↔ 系统适配层

pub mod adapters;
pub mod commands;
pub mod core;
pub mod storage;

use std::sync::Arc;

use adapters::ClaudeAdapter;
use commands::AppState;
use storage::LocalStorage;

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let storage: Arc<dyn storage::Storage> = Arc::new(LocalStorage);
    let store: Arc<dyn core::store::SessionStore> =
        Arc::new(ClaudeAdapter::new(Arc::clone(&storage)));

    tauri::Builder::default()
        .manage(AppState { store, storage })
        .invoke_handler(tauri::generate_handler![
            commands::hello,
            commands::list_sessions,
            commands::get_session,
            commands::get_messages,
            commands::get_last_messages,
            commands::get_usage,
            commands::search_messages,
            commands::get_session_raw,
            commands::rename_session,
            commands::tag_session,
            commands::archive_session,
            commands::fork_session,
            commands::open_path,
            commands::resume_command,
            commands::open_in_terminal,
            commands::claude_get_path,
            commands::claude_set_path,
        ])
        .run(tauri::generate_context!())
        .expect("error while running clio");
}

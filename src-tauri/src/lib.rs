// clio — Tauri 2 library root
// 后端逻辑：JSONL 读取、会话列表、全文搜索

pub mod commands;
pub mod session;

use tauri::Manager;

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .plugin(tauri_plugin_shell::init())
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_fs::init())
        .invoke_handler(tauri::generate_handler![
            commands::list_sessions,
            commands::get_messages,
            commands::get_last_messages,
            commands::search_messages,
            commands::rename_session,
            commands::tag_session,
            commands::archive_session,
            commands::open_path,
            commands::resume_command,
            commands::open_in_terminal,
            commands::get_usage,
        ])
        .run(tauri::generate_context!())
        .expect("error while running clio");
}

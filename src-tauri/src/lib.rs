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

use tauri::{
    menu::{MenuBuilder, MenuItemBuilder},
    tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent},
    Manager,
};

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let storage: Arc<dyn storage::Storage> = Arc::new(LocalStorage);
    let store: Arc<dyn core::store::SessionStore> =
        Arc::new(ClaudeAdapter::new(Arc::clone(&storage)));

    tauri::Builder::default()
        .plugin(tauri_plugin_single_instance::init(|app, _argv, _cwd| {
            // 第二个实例启动时：把已有窗口拉到前台，新实例自动退出
            show_window(app);
        }))
        .manage(AppState { store, storage })
        .invoke_handler(tauri::generate_handler![
            commands::hello,
            commands::list_sessions,
            commands::get_session,
            commands::get_messages,
            commands::get_last_messages,
            commands::get_tree_messages,
            commands::get_usage,
            commands::search_messages,
            commands::search_session_messages,
            commands::get_session_raw,
            commands::export_session_html,
            commands::export_session_jsonl,
            commands::rename_session,
            commands::tag_session,
            commands::archive_session,
            commands::pin_session,
            commands::fork_session,
            commands::open_path,
            commands::resume_command,
            commands::open_in_terminal,
            commands::claude_get_path,
            commands::claude_set_path,
            commands::get_tag_registry,
            commands::set_tag_registry,
        ])
        .setup(|app| {
            // ── 系统托盘 ──────────────────────────────────────────────────────
            let show_item = MenuItemBuilder::with_id("show", "显示 clio").build(app)?;
            let quit_item = MenuItemBuilder::with_id("quit", "退出").build(app)?;
            let tray_menu = MenuBuilder::new(app)
                .item(&show_item)
                .separator()
                .item(&quit_item)
                .build()?;

            let _tray = TrayIconBuilder::new()
                .icon(app.default_window_icon().unwrap().clone())
                .menu(&tray_menu)
                .tooltip("clio — 会话浏览器")
                .show_menu_on_left_click(false)
                .on_menu_event(|app, event| match event.id().as_ref() {
                    "show" => show_window(app),
                    "quit" => app.exit(0),
                    _ => {}
                })
                .on_tray_icon_event(|tray, event| {
                    // 左键单击托盘图标 → 切换窗口显示
                    if let TrayIconEvent::Click {
                        button: MouseButton::Left,
                        button_state: MouseButtonState::Up,
                        ..
                    } = event
                    {
                        let app = tray.app_handle();
                        show_window(app);
                    }
                })
                .build(app)?;

            // ── 关闭按钮：最小化到托盘而非退出 ──────────────────────────────
            let win = app.get_webview_window("main").unwrap();
            let win_clone = win.clone();
            win.on_window_event(move |event| {
                if let tauri::WindowEvent::CloseRequested { api, .. } = event {
                    api.prevent_close();
                    let _ = win_clone.hide();
                }
            });

            Ok(())
        })
        .run(tauri::generate_context!())
        .expect("error while running clio");
}

fn show_window(app: &tauri::AppHandle) {
    if let Some(win) = app.get_webview_window("main") {
        let _ = win.show();
        let _ = win.set_focus();
        let _ = win.unminimize();
    }
}

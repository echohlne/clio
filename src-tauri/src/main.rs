// Clio — Tauri 2 entry point
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

fn main() {
    clio_lib::run();
}

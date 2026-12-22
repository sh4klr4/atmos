#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

fn main() {
    atmos_tauri_lib::run();
}
// Prevents additional console window on Windows in release, DO NOT REMOVE!!
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

/// Debug builds keep the console subsystem so the CLI bootstrap can write to a
/// terminal. When the GUI is started by double-click (Explorer) Windows hands us
/// a brand-new console window, which shows up as a stray black log window. Hide
/// it — but only when we own a fresh console, never a terminal the user is using.
#[cfg(all(windows, debug_assertions))]
fn hide_fresh_console() {
    use std::ffi::c_void;

    extern "system" {
        fn GetConsoleWindow() -> *mut c_void;
        fn GetConsoleProcessList(list: *mut u32, count: u32) -> u32;
        fn ShowWindow(hwnd: *mut c_void, cmd_show: i32) -> i32;
    }

    const SW_HIDE: i32 = 0;

    let mut pids = [0u32; 8];
    // SAFETY: fixed-size buffer, length passed explicitly.
    let attached = unsafe { GetConsoleProcessList(pids.as_mut_ptr(), pids.len() as u32) };
    if attached != 1 {
        // Shared console (launched from a terminal) — leave it alone.
        return;
    }

    // SAFETY: window handle is only used for ShowWindow; null is checked.
    unsafe {
        let hwnd = GetConsoleWindow();
        if !hwnd.is_null() {
            ShowWindow(hwnd, SW_HIDE);
        }
    }
}

fn main() {
    let args: Vec<String> = std::env::args().skip(1).collect();

    // CLI mode: the canonical HOME launcher supplies a private marker; known
    // app-binary subcommands/flags remain backwards-compatible.
    // This avoids starting the GUI, running cleanup_stale_sidecars (which kills
    // running sidecars), and triggering the single-instance window focus.
    if app_lib::is_cli_mode(&args) {
        std::process::exit(app_lib::run_cli(&args));
    }

    // GUI mode: normal Tauri app
    #[cfg(all(windows, debug_assertions))]
    hide_fresh_console();
    app_lib::run();
}

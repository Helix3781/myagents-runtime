// Global shortcut: summon-or-toggle MyAgents from anywhere on the OS.
//
// Behaviour:
//   window visible + focused  →  hide to tray (Raycast-style toggle)
//   otherwise                 →  show + unminimize + focus
//
// Deliberately does NOT auto-create a Launcher tab or move keyboard focus —
// the user found that surprising in dogfooding (PRD revision 2026-05-15).
// The shortcut is now purely a window visibility toggle; whichever tab was
// active before stays active.
//
// Pit-of-success: we DO NOT reimplement show + unminimize + set_focus here.
// `tray::show_main_window` is the single canonical "raise window" entry point
// (lib.rs:185, tray.rs:111). Tray click / single-instance / toast click / global
// shortcut all funnel through it. If you find yourself duplicating those three
// calls, you forgot why.
//
// Two independent actions share this single plugin:
//   Summon      → CmdOrCtrl+Shift+M → window visibility toggle (above)
//   Screenshot  → CmdOrCtrl+Shift+X → `screenshot::start_capture`
// The plugin owns ONE handler for every registered chord, so `build_plugin`
// dispatches by comparing the pressed `Shortcut` against the accelerators we
// currently hold. Each action keeps its own registration slot, so changing one
// key never touches the other's OS registration.

use serde::{Deserialize, Serialize};
use std::path::PathBuf;
use std::sync::Mutex;
use std::time::{Duration, Instant};
use tauri::{AppHandle, Manager, Runtime};
use tauri_plugin_global_shortcut::{Code, GlobalShortcutExt, Modifiers, Shortcut, ShortcutState};

use crate::{ulog_error, ulog_info, ulog_warn};

/// Canonical default; M = MyAgents, three-platform-safe.
pub const DEFAULT_ACCELERATOR: &str = "CmdOrCtrl+Shift+M";

/// AppConfig.globalSummonShortcut shape — mirror of TS type in shared/config-types.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GlobalSummonConfig {
    pub enabled: bool,
    pub accelerator: String,
}

impl Default for GlobalSummonConfig {
    fn default() -> Self {
        Self {
            enabled: true,
            accelerator: DEFAULT_ACCELERATOR.to_string(),
        }
    }
}

/// Canonical default for the screenshot action; X = capture screen.
pub const DEFAULT_SCREENSHOT_ACCELERATOR: &str = "CmdOrCtrl+Shift+X";

/// config.json key for the screenshot action (mirror of TS type in
/// shared/config-types, same shape as `globalSummonShortcut`).
const SCREENSHOT_CONFIG_KEY: &str = "globalScreenshotShortcut";

/// AppConfig.globalScreenshotShortcut shape — mirror of TS type in shared/config-types.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ScreenshotShortcutConfig {
    pub enabled: bool,
    pub accelerator: String,
}

impl Default for ScreenshotShortcutConfig {
    fn default() -> Self {
        Self {
            enabled: true,
            accelerator: DEFAULT_SCREENSHOT_ACCELERATOR.to_string(),
        }
    }
}

/// Which global action an accelerator drives. One plugin, two actions: the
/// handler tells them apart by comparing the pressed `Shortcut`.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ShortcutAction {
    Summon,
    Screenshot,
}

impl ShortcutAction {
    fn label(self) -> &'static str {
        match self {
            ShortcutAction::Summon => "summon",
            ShortcutAction::Screenshot => "screenshot",
        }
    }

    fn other(self) -> ShortcutAction {
        match self {
            ShortcutAction::Summon => ShortcutAction::Screenshot,
            ShortcutAction::Screenshot => ShortcutAction::Summon,
        }
    }

    const ALL: [ShortcutAction; 2] = [ShortcutAction::Summon, ShortcutAction::Screenshot];
}

/// Track the currently-registered accelerator PER ACTION so toggling
/// enabled/changing a key knows what to unregister — and only that one action
/// is touched. Two separate statics (instead of a HashMap) so both are
/// const-constructible and the borrow never spans two actions' locks.
static SUMMON_ACCELERATOR: Mutex<Option<String>> = Mutex::new(None);
static SCREENSHOT_ACCELERATOR: Mutex<Option<String>> = Mutex::new(None);

fn slot(action: ShortcutAction) -> &'static Mutex<Option<String>> {
    match action {
        ShortcutAction::Summon => &SUMMON_ACCELERATOR,
        ShortcutAction::Screenshot => &SCREENSHOT_ACCELERATOR,
    }
}

fn current_accelerator(action: ShortcutAction) -> Option<String> {
    slot(action).lock().ok().and_then(|guard| guard.clone())
}

fn set_current_accelerator(action: ShortcutAction, value: Option<String>) {
    if let Ok(mut guard) = slot(action).lock() {
        *guard = value;
    }
}

/// Rate-limit for "no action matched this chord" logs: the plugin handler sees
/// every keystroke routed to it, so unconditional logging would spam.
static LAST_MISS_WARN: Mutex<Option<Instant>> = Mutex::new(None);
const MISS_WARN_INTERVAL: Duration = Duration::from_secs(10);

fn warn_unmatched_throttled(shortcut: &Shortcut) {
    let now = Instant::now();
    let due = match LAST_MISS_WARN.lock() {
        Ok(mut guard) => {
            let due = guard.map_or(true, |last| now.duration_since(last) >= MISS_WARN_INTERVAL);
            if due {
                *guard = Some(now);
            }
            due
        }
        Err(_) => false,
    };
    if due {
        ulog_warn!(
            "[global-shortcut] pressed {:?} matches no action, ignoring",
            shortcut
        );
    }
}

/// Map a pressed shortcut back to the action that owns it.
fn action_for_shortcut(shortcut: &Shortcut) -> Option<ShortcutAction> {
    for action in ShortcutAction::ALL {
        if let Some(accel) = current_accelerator(action) {
            if let Ok(parsed) = parse_accelerator(&accel) {
                if parsed == *shortcut {
                    return Some(action);
                }
            }
        }
    }
    None
}

fn config_path() -> Option<PathBuf> {
    crate::app_dirs::myagents_data_dir().map(|d| d.join("config.json"))
}

/// Read GlobalSummonConfig from config.json. Missing or malformed → defaults.
pub fn load_config() -> GlobalSummonConfig {
    let Some(path) = config_path() else {
        return GlobalSummonConfig::default();
    };
    let Ok(content) = std::fs::read_to_string(&path) else {
        return GlobalSummonConfig::default();
    };
    let Ok(cfg) = serde_json::from_str::<serde_json::Value>(crate::utils::bom::strip_bom(&content))
    else {
        return GlobalSummonConfig::default();
    };
    cfg.get("globalSummonShortcut")
        .and_then(|v| serde_json::from_value::<GlobalSummonConfig>(v.clone()).ok())
        .unwrap_or_default()
}

/// Persist GlobalSummonConfig back to config.json under the standard config lock.
fn save_config(cfg: &GlobalSummonConfig) -> Result<(), String> {
    let path = config_path().ok_or_else(|| "[global-shortcut] no data dir".to_string())?;
    let cfg = cfg.clone();
    crate::config_io::with_config_lock(&path, false, move |json| {
        if !json.is_object() {
            *json = serde_json::json!({});
        }
        let value = serde_json::to_value(&cfg)
            .map_err(|e| format!("[global-shortcut] serialize: {}", e))?;
        json.as_object_mut()
            .ok_or_else(|| "[global-shortcut] config root not an object".to_string())?
            .insert("globalSummonShortcut".to_string(), value);
        Ok(())
    })
    .map(|_| ())
}

/// Read ScreenshotShortcutConfig from config.json. Missing or malformed → defaults.
pub fn load_screenshot_config() -> ScreenshotShortcutConfig {
    let Some(path) = config_path() else {
        return ScreenshotShortcutConfig::default();
    };
    let Ok(content) = std::fs::read_to_string(&path) else {
        return ScreenshotShortcutConfig::default();
    };
    let Ok(cfg) = serde_json::from_str::<serde_json::Value>(crate::utils::bom::strip_bom(&content))
    else {
        return ScreenshotShortcutConfig::default();
    };
    cfg.get(SCREENSHOT_CONFIG_KEY)
        .and_then(|v| serde_json::from_value::<ScreenshotShortcutConfig>(v.clone()).ok())
        .unwrap_or_default()
}

/// Persist ScreenshotShortcutConfig back to config.json under the standard
/// config lock — same write path as the summon shortcut, different key.
fn save_screenshot_config(cfg: &ScreenshotShortcutConfig) -> Result<(), String> {
    let path = config_path().ok_or_else(|| "[global-shortcut] no data dir".to_string())?;
    let cfg = cfg.clone();
    crate::config_io::with_config_lock(&path, false, move |json| {
        if !json.is_object() {
            *json = serde_json::json!({});
        }
        let value = serde_json::to_value(&cfg)
            .map_err(|e| format!("[global-shortcut] serialize: {}", e))?;
        json.as_object_mut()
            .ok_or_else(|| "[global-shortcut] config root not an object".to_string())?
            .insert(SCREENSHOT_CONFIG_KEY.to_string(), value);
        Ok(())
    })
    .map(|_| ())
}

/// Parse a Tauri accelerator string ("CmdOrCtrl+Shift+M") into a `Shortcut`.
///
/// Tauri's `Shortcut::from_str` is platform-agnostic-ish but the version we
/// ship doesn't accept all the spellings users might type. We normalize a few
/// common aliases up-front, then defer to the plugin's parser.
fn parse_accelerator(input: &str) -> Result<Shortcut, String> {
    let normalized = input.trim();
    if normalized.is_empty() {
        return Err("[global-shortcut] empty accelerator".to_string());
    }

    let mut modifiers = Modifiers::empty();
    let mut key_code: Option<Code> = None;

    for part in normalized.split('+').map(str::trim) {
        if part.is_empty() {
            return Err(format!(
                "[global-shortcut] malformed accelerator: '{}'",
                normalized
            ));
        }
        let lower = part.to_ascii_lowercase();
        match lower.as_str() {
            "cmdorctrl" | "commandorcontrol" => {
                #[cfg(target_os = "macos")]
                modifiers.insert(Modifiers::SUPER);
                #[cfg(not(target_os = "macos"))]
                modifiers.insert(Modifiers::CONTROL);
            }
            "cmd" | "command" | "super" | "meta" | "win" => modifiers.insert(Modifiers::SUPER),
            "ctrl" | "control" => modifiers.insert(Modifiers::CONTROL),
            "alt" | "option" | "opt" => modifiers.insert(Modifiers::ALT),
            "shift" => modifiers.insert(Modifiers::SHIFT),
            _ => {
                if key_code.is_some() {
                    return Err(format!(
                        "[global-shortcut] multiple main keys in '{}'",
                        normalized
                    ));
                }
                key_code = Some(parse_code(&lower)?);
            }
        }
    }

    let code = key_code
        .ok_or_else(|| format!("[global-shortcut] missing main key in '{}'", normalized))?;

    Ok(Shortcut::new(Some(modifiers), code))
}

fn parse_code(s: &str) -> Result<Code, String> {
    // letters
    if s.len() == 1 {
        let c = s.chars().next().unwrap();
        if c.is_ascii_alphabetic() {
            let upper = c.to_ascii_uppercase();
            return match upper {
                'A' => Ok(Code::KeyA),
                'B' => Ok(Code::KeyB),
                'C' => Ok(Code::KeyC),
                'D' => Ok(Code::KeyD),
                'E' => Ok(Code::KeyE),
                'F' => Ok(Code::KeyF),
                'G' => Ok(Code::KeyG),
                'H' => Ok(Code::KeyH),
                'I' => Ok(Code::KeyI),
                'J' => Ok(Code::KeyJ),
                'K' => Ok(Code::KeyK),
                'L' => Ok(Code::KeyL),
                'M' => Ok(Code::KeyM),
                'N' => Ok(Code::KeyN),
                'O' => Ok(Code::KeyO),
                'P' => Ok(Code::KeyP),
                'Q' => Ok(Code::KeyQ),
                'R' => Ok(Code::KeyR),
                'S' => Ok(Code::KeyS),
                'T' => Ok(Code::KeyT),
                'U' => Ok(Code::KeyU),
                'V' => Ok(Code::KeyV),
                'W' => Ok(Code::KeyW),
                'X' => Ok(Code::KeyX),
                'Y' => Ok(Code::KeyY),
                'Z' => Ok(Code::KeyZ),
                _ => Err(format!("[global-shortcut] unsupported key '{}'", s)),
            };
        }
        if c.is_ascii_digit() {
            return match c {
                '0' => Ok(Code::Digit0),
                '1' => Ok(Code::Digit1),
                '2' => Ok(Code::Digit2),
                '3' => Ok(Code::Digit3),
                '4' => Ok(Code::Digit4),
                '5' => Ok(Code::Digit5),
                '6' => Ok(Code::Digit6),
                '7' => Ok(Code::Digit7),
                '8' => Ok(Code::Digit8),
                '9' => Ok(Code::Digit9),
                _ => unreachable!(),
            };
        }
    }
    match s {
        "space" => Ok(Code::Space),
        "enter" | "return" => Ok(Code::Enter),
        "tab" => Ok(Code::Tab),
        "esc" | "escape" => Ok(Code::Escape),
        "backspace" => Ok(Code::Backspace),
        "delete" | "del" => Ok(Code::Delete),
        "left" | "arrowleft" => Ok(Code::ArrowLeft),
        "right" | "arrowright" => Ok(Code::ArrowRight),
        "up" | "arrowup" => Ok(Code::ArrowUp),
        "down" | "arrowdown" => Ok(Code::ArrowDown),
        "comma" => Ok(Code::Comma),
        "period" | "." => Ok(Code::Period),
        "slash" | "/" => Ok(Code::Slash),
        "backslash" | "\\" => Ok(Code::Backslash),
        "semicolon" | ";" => Ok(Code::Semicolon),
        "quote" | "'" => Ok(Code::Quote),
        "bracketleft" | "[" => Ok(Code::BracketLeft),
        "bracketright" | "]" => Ok(Code::BracketRight),
        "minus" | "-" => Ok(Code::Minus),
        "equal" | "=" => Ok(Code::Equal),
        "f1" => Ok(Code::F1),
        "f2" => Ok(Code::F2),
        "f3" => Ok(Code::F3),
        "f4" => Ok(Code::F4),
        "f5" => Ok(Code::F5),
        "f6" => Ok(Code::F6),
        "f7" => Ok(Code::F7),
        "f8" => Ok(Code::F8),
        "f9" => Ok(Code::F9),
        "f10" => Ok(Code::F10),
        "f11" => Ok(Code::F11),
        "f12" => Ok(Code::F12),
        _ => Err(format!("[global-shortcut] unsupported key '{}'", s)),
    }
}

/// Handler fired on shortcut Pressed event — toggle or summon.
fn on_summon_pressed<R: Runtime>(app: &AppHandle<R>) {
    let Some(window) = app.get_window("main") else {
        ulog_warn!("[global-shortcut] no main window, ignoring");
        return;
    };

    // Determine current state; failures are non-fatal (default to summon).
    let visible = window.is_visible().unwrap_or(false);
    let focused = window.is_focused().unwrap_or(false);

    if visible && focused {
        ulog_info!("[global-shortcut] hide (already visible+focused)");
        if let Err(e) = crate::tray::hide_main_window(app) {
            ulog_error!("[global-shortcut] hide failed: {}", e);
        }
        return;
    }

    ulog_info!(
        "[global-shortcut] summon (visible={}, focused={})",
        visible,
        focused
    );
    crate::tray::show_main_window(app);
}

/// Register `accelerator` for one action and remember it for later unregister.
///
/// Returns Err with a user-friendly message if the OS refuses (already taken,
/// platform doesn't support the combo, etc.).
///
/// Atomicity contract (kept from the single-action version): we install the
/// NEW chord first and only tear the OLD one down after the OS accepted it.
/// Previously we unregistered-old THEN register-new; a failure mid-sequence
/// orphaned the user (old gone, new not installed) and the renderer's
/// optimistic settings UI reverted state but the OS state was "no shortcut".
pub fn register_action<R: Runtime>(
    app: &AppHandle<R>,
    action: ShortcutAction,
    accelerator: &str,
) -> Result<(), String> {
    let shortcut = parse_accelerator(accelerator)?;
    let gs = app.global_shortcut();

    // The two actions must not share a chord — the OS would reject the second
    // registration anyway, but a clear message beats an opaque backend error.
    if let Some(other_accel) = current_accelerator(action.other()) {
        let collides = parse_accelerator(&other_accel)
            .map(|parsed| parsed == shortcut)
            .unwrap_or(other_accel == accelerator.trim());
        if collides {
            return Err(format!(
                "快捷键已被{}动作占用: {}",
                action.other().label(),
                accelerator
            ));
        }
    }

    // Capture the action's previous accelerator BEFORE touching the OS — if
    // the new registration fails, we leave it untouched.
    let prev: Option<String> = current_accelerator(action);

    // Same chord re-register is a no-op at the OS level: unregister then
    // re-register so the duplicate-registration error doesn't propagate.
    if prev.as_deref() == Some(accelerator) {
        if let Ok(prev_shortcut) = parse_accelerator(accelerator) {
            let _ = gs.unregister(prev_shortcut);
        }
        gs.register(shortcut)
            .map_err(|e| format!("注册失败: {}", e))?;
        // The slot already points to this accel; no state change.
        ulog_info!(
            "[global-shortcut] re-registered {} '{}'",
            action.label(),
            accelerator
        );
        return Ok(());
    }

    // Different chord: install the new one first. Only on success do we tear
    // down the previous registration — that way a failed register leaves the
    // OS state unchanged and the renderer's "previous accel still works"
    // assumption holds.
    gs.register(shortcut)
        .map_err(|e| format!("注册失败: {}", e))?;

    if let Some(prev_str) = prev.as_deref() {
        if let Ok(prev_shortcut) = parse_accelerator(prev_str) {
            let _ = gs.unregister(prev_shortcut);
        }
    }

    set_current_accelerator(action, Some(accelerator.to_string()));
    ulog_info!(
        "[global-shortcut] registered {} '{}'",
        action.label(),
        accelerator
    );
    Ok(())
}

/// Unregister the currently-active shortcut of one action, if any. The other
/// action's registration is untouched.
pub fn unregister_action<R: Runtime>(
    app: &AppHandle<R>,
    action: ShortcutAction,
) -> Result<(), String> {
    let Some(accel) = current_accelerator(action) else {
        return Ok(());
    };
    match parse_accelerator(&accel) {
        Ok(shortcut) => {
            app.global_shortcut()
                .unregister(shortcut)
                .map_err(|e| format!("注销失败: {}", e))?;
        }
        Err(e) => ulog_warn!(
            "[global-shortcut] stored {} accelerator '{}' unparsable, dropping: {}",
            action.label(),
            accel,
            e
        ),
    }
    set_current_accelerator(action, None);
    ulog_info!(
        "[global-shortcut] unregistered {} '{}'",
        action.label(),
        accel
    );
    Ok(())
}

/// Register the summon accelerator (the original single-action entry point).
pub fn register<R: Runtime>(app: &AppHandle<R>, accelerator: &str) -> Result<(), String> {
    register_action(app, ShortcutAction::Summon, accelerator)
}

/// Unregister the summon shortcut, if any.
pub fn unregister<R: Runtime>(app: &AppHandle<R>) -> Result<(), String> {
    unregister_action(app, ShortcutAction::Summon)
}

/// Build the plugin with the press handler wired up. Call this when adding
/// the plugin to the Tauri builder (lib.rs). Registering the actual
/// accelerator happens later in `setup_on_startup` once config is readable.
pub fn build_plugin<R: Runtime>() -> tauri::plugin::TauriPlugin<R> {
    tauri_plugin_global_shortcut::Builder::new()
        .with_handler(move |app, shortcut, event| {
            // Only act on the press edge; release fires too and would
            // double-toggle.
            if event.state() != ShortcutState::Pressed {
                return;
            }
            // One handler serves every registered chord → dispatch by
            // comparing the pressed Shortcut against the accelerators we hold.
            let Some(action) = action_for_shortcut(shortcut) else {
                warn_unmatched_throttled(shortcut);
                return;
            };
            let app_for_handler = app.clone();
            // Tauri docs: window state queries are safest off the GS
            // worker thread. Bounce through main thread.
            let _ = app.run_on_main_thread(move || match action {
                ShortcutAction::Summon => on_summon_pressed(&app_for_handler),
                ShortcutAction::Screenshot => {
                    if let Err(e) = crate::screenshot::start_capture(&app_for_handler) {
                        ulog_warn!("[global-shortcut] screenshot capture failed: {}", e);
                    }
                }
            });
        })
        .build()
}

/// Read config and register the configured shortcuts on startup.
/// Failure → log + leave that action inactive (frontend will surface via the
/// settings panel; we don't want a one-time conflict to abort app boot).
/// The two actions are registered independently: one failing never disables
/// the other.
pub fn setup_on_startup<R: Runtime>(app: &AppHandle<R>) {
    let summon_cfg = load_config();
    if !summon_cfg.enabled {
        ulog_info!("[global-shortcut] summon disabled in config, skipping registration");
    } else if let Err(e) = register(app, &summon_cfg.accelerator) {
        ulog_warn!(
            "[global-shortcut] startup registration of summon '{}' failed: {} — leaving inactive",
            summon_cfg.accelerator,
            e
        );
    }

    let shot_cfg = load_screenshot_config();
    if !shot_cfg.enabled {
        ulog_info!(
            "[global-shortcut] screenshot shortcut disabled in config, skipping registration"
        );
    } else if let Err(e) = register_action(app, ShortcutAction::Screenshot, &shot_cfg.accelerator) {
        ulog_warn!(
            "[global-shortcut] startup registration of screenshot '{}' failed: {} — leaving inactive",
            shot_cfg.accelerator,
            e
        );
    }
}

/// Command: read current config from disk.
#[tauri::command]
pub async fn cmd_get_global_summon_shortcut() -> Result<GlobalSummonConfig, String> {
    Ok(load_config())
}

/// Command: persist new config + re-register/unregister.
///
/// Atomicity: we register/unregister FIRST. Only persist if the OS accepted
/// the change. This is the "fail loud, keep last working value" contract from
/// PRD 0.2.16 §3.3 — frontend stays on its old config on Err, no rollback
/// dance needed there.
#[tauri::command]
pub async fn cmd_set_global_summon_shortcut<R: Runtime>(
    app: AppHandle<R>,
    enabled: bool,
    accelerator: String,
) -> Result<(), String> {
    // Validate even when disabling, so users can't poison config.json with
    // garbage that future enable-toggle would choke on.
    let _ = parse_accelerator(&accelerator)?;

    if enabled {
        register(&app, &accelerator)?;
    } else {
        unregister(&app)?;
    }

    save_config(&GlobalSummonConfig {
        enabled,
        accelerator,
    })?;
    Ok(())
}

/// Command: read the screenshot shortcut config from disk.
#[tauri::command]
pub async fn cmd_get_screenshot_shortcut() -> Result<ScreenshotShortcutConfig, String> {
    Ok(load_screenshot_config())
}

/// Command: persist the screenshot shortcut config + re-register/unregister.
///
/// Same atomicity contract as `cmd_set_global_summon_shortcut`: register /
/// unregister FIRST, persist only if the OS accepted the change. Also note
/// this only ever touches the Screenshot registration — the summon key is
/// left exactly as it was.
#[tauri::command]
pub async fn cmd_set_screenshot_shortcut<R: Runtime>(
    app: AppHandle<R>,
    enabled: bool,
    accelerator: String,
) -> Result<(), String> {
    // Validate even when disabling, so users can't poison config.json with
    // garbage that a future enable-toggle would choke on.
    let _ = parse_accelerator(&accelerator)?;

    if enabled {
        register_action(&app, ShortcutAction::Screenshot, &accelerator)?;
    } else {
        unregister_action(&app, ShortcutAction::Screenshot)?;
    }

    save_screenshot_config(&ScreenshotShortcutConfig {
        enabled,
        accelerator,
    })?;
    Ok(())
}

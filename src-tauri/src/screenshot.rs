//! Screenshot capture + region crop (chat composer camera button / global shortcut).
//!
//! One shot, one overlay, one crop:
//!
//!   `start_capture`        grab the whole **virtual screen** at native physical
//!                          pixels into
//!                          `~/.myagents/cache/screenshot/shot-<uuid>.png`, then
//!                          create/position/show the overlay window on top of
//!                          the captured rect (physical pixels, never logical).
//!   `cmd_screenshot_frame` the overlay asks for `{ path, width, height }` after
//!                          mount and renders it with `convertFileSrc` (the
//!                          asset protocol scope already covers `~/.myagents`).
//!   `cmd_screenshot_crop`  the renderer hands over a selection in **overlay CSS
//!                          pixels**; we map it with `image_px / viewport_px`
//!                          (no DPI constants — ratio mapping is immune to
//!                          per-monitor scaling mixes), crop to PNG and return a
//!                          `data:image/png;base64,...` URL.
//!   `cmd_screenshot_cancel` drop the temp file and close the overlay.
//!
//! Platform notes:
//! - Windows: PowerShell + System.Drawing. The script flips the *PowerShell*
//!   process to per-monitor-DPI-aware **before** touching System.Windows.Forms;
//!   without it `CopyFromScreen` returns the DPI-virtualised (small) image on
//!   high-DPI displays. A freshly captured frame is always inspected — an
//!   all-black/transparent bitmap is rejected instead of being reported as a
//!   successful shot, and a second attempt with `CaptureBlt` is tried.
//! - macOS: `/usr/sbin/screencapture -x` on the main display.
//! - Other desktops return "unsupported" so Linux keeps compiling.

use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::time::{Duration, SystemTime};

#[cfg(target_os = "windows")]
use serde::Deserialize;
use serde::Serialize;
use tauri::{AppHandle, Manager, Runtime};

use crate::{ulog_error, ulog_info, ulog_warn};

#[cfg(any(target_os = "windows", target_os = "macos"))]
use tauri::{PhysicalPosition, PhysicalSize, WebviewUrl, WebviewWindowBuilder};

const OVERLAY_LABEL: &str = "screenshot-overlay";
/// Main window label — the overlay emits its result here (see `cmd_screenshot_crop`).
const MAIN_LABEL: &str = "main";
/// Event the chat composer listens for (mirrors `SCREENSHOT_CAPTURED_EVENT` in TS).
const CAPTURED_EVENT: &str = "screenshot:captured";
#[cfg(not(any(target_os = "windows", target_os = "macos")))]
const UNSUPPORTED: &str = "screenshot unsupported on this platform";
/// Shots older than this are garbage collected on the next capture.
const STALE_SHOT_AGE: Duration = Duration::from_secs(60 * 60);
/// Selections thinner than this (overlay CSS px) are treated as a mis-click.
const MIN_SELECTION_PX: f64 = 4.0;

/// One captured shot plus the physical-screen rect it covers.
#[derive(Clone, Debug)]
pub struct Shot {
    pub path: PathBuf,
    /// Captured image width in physical pixels.
    pub width: u32,
    /// Captured image height in physical pixels.
    pub height: u32,
    /// Virtual-screen origin X (physical px, may be negative).
    pub vx: i32,
    /// Virtual-screen origin Y (physical px, may be negative).
    pub vy: i32,
    /// Virtual-screen width (physical px).
    pub vw: u32,
    /// Virtual-screen height (physical px).
    pub vh: u32,
}

static LAST_SHOT: Mutex<Option<Shot>> = Mutex::new(None);

/// Payload of `cmd_screenshot_frame`.
#[derive(Clone, Debug, Serialize)]
pub struct ScreenshotFrame {
    pub path: String,
    pub width: u32,
    pub height: u32,
    /// Full-frame PNG as a `data:image/png;base64,...` URL. Same-origin data
    /// lets the annotation editor draw into a canvas WITHOUT tainting it —
    /// `convertFileSrc` (asset.localhost) is cross-origin on Windows and made
    /// `canvas.toDataURL` throw SecurityError on export.
    #[serde(rename = "dataUrl")]
    pub data_url: String,
}

/// Payload of `cmd_screenshot_crop`.
#[derive(Clone, Debug, Serialize)]
pub struct ScreenshotCrop {
    #[serde(rename = "dataUrl")]
    pub data_url: String,
    pub width: u32,
    pub height: u32,
}

fn lock_shot() -> std::sync::MutexGuard<'static, Option<Shot>> {
    LAST_SHOT
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
}

/// `~/.myagents/cache/screenshot`, created on demand.
fn screenshot_dir() -> Result<PathBuf, String> {
    let root = crate::app_dirs::myagents_data_dir()
        .ok_or_else(|| "cannot locate the MyAgents data directory".to_string())?;
    let dir = root.join("cache").join("screenshot");
    std::fs::create_dir_all(&dir).map_err(|e| format!("cannot create screenshot cache: {e}"))?;
    Ok(dir)
}

/// Best-effort sweep of leftover shots from crashed/abandoned captures.
fn cleanup_stale_shots(dir: &Path) {
    let Ok(entries) = std::fs::read_dir(dir) else {
        return;
    };
    let now = SystemTime::now();
    for entry in entries.flatten() {
        let path = entry.path();
        let is_shot = path
            .file_name()
            .and_then(|name| name.to_str())
            .map(|name| name.starts_with("shot-") && name.ends_with(".png"))
            .unwrap_or(false);
        if !is_shot {
            continue;
        }
        let stale = entry
            .metadata()
            .and_then(|meta| meta.modified())
            .ok()
            .and_then(|modified| now.duration_since(modified).ok())
            .map(|age| age > STALE_SHOT_AGE)
            .unwrap_or(false);
        if stale {
            let _ = std::fs::remove_file(&path);
        }
    }
}

// ---------------------------------------------------------------------------
// Capture validation
// ---------------------------------------------------------------------------

/// Statistics used to decide whether a capture is a real frame or a blank
/// (locked desktop / disconnected RDP / GDI composition failure) bitmap.
#[cfg(any(target_os = "windows", target_os = "macos"))]
struct FrameStats {
    width: u32,
    height: u32,
    max_luma: u8,
    visible: usize,
    samples: usize,
}

/// Sample a coarse grid of pixels out of the freshly written PNG. `image` is
/// already a dependency (used for cropping); decoding here lets Rust prove the
/// capture is not a "successful but all black" image.
#[cfg(any(target_os = "windows", target_os = "macos"))]
fn inspect_frame(path: &Path) -> Result<FrameStats, String> {
    use image::GenericImageView;
    let img = image::open(path).map_err(|e| format!("cannot read captured image: {e}"))?;
    let (width, height) = img.dimensions();
    if width == 0 || height == 0 {
        return Err("captured image has zero size".to_string());
    }
    let rgba = img.to_rgba8();
    let step_x = ((width / 24).max(1)) as usize;
    let step_y = ((height / 24).max(1)) as usize;
    let mut max_luma = 0u8;
    let mut visible = 0usize;
    let mut samples = 0usize;
    for y in (0..height as usize).step_by(step_y) {
        for x in (0..width as usize).step_by(step_x) {
            let p = rgba.get_pixel(x as u32, y as u32);
            let luma = ((p[0] as u32 * 299 + p[1] as u32 * 587 + p[2] as u32 * 114) / 1000) as u8;
            if luma > max_luma {
                max_luma = luma;
            }
            // Fully transparent or uniformly near-black counts as blank.
            if p[3] > 8 && luma > 8 {
                visible += 1;
            }
            samples += 1;
        }
    }
    Ok(FrameStats {
        width,
        height,
        max_luma,
        visible,
        samples,
    })
}

/// True when the captured pixels carry no usable image information.
#[cfg(any(target_os = "windows", target_os = "macos"))]
fn is_blank_frame(stats: &FrameStats) -> bool {
    stats.max_luma <= 8 || stats.visible == 0
}

// ---------------------------------------------------------------------------
// Capture
// ---------------------------------------------------------------------------

#[cfg(target_os = "windows")]
fn ps_single_quote(value: &str) -> String {
    value.replace('\'', "''")
}

/// `powershell -EncodedCommand` wants UTF-16LE + base64: no quoting/escaping
/// pitfalls with the C# / PowerShell payload below.
#[cfg(target_os = "windows")]
fn encode_powershell(script: &str) -> String {
    use base64::Engine;
    let mut utf16le = Vec::with_capacity(script.len() * 2);
    for unit in script.encode_utf16() {
        utf16le.extend_from_slice(&unit.to_le_bytes());
    }
    base64::engine::general_purpose::STANDARD.encode(utf16le)
}

#[cfg(target_os = "windows")]
fn powershell_path() -> PathBuf {
    if let Some(path) = crate::system_binary::find("powershell.exe")
        .or_else(|| crate::system_binary::find("powershell"))
    {
        return path;
    }
    let system_root = std::env::var_os("SystemRoot")
        .map(PathBuf::from)
        .unwrap_or_else(|| PathBuf::from(r"C:\Windows"));
    system_root
        .join("System32")
        .join("WindowsPowerShell")
        .join("v1.0")
        .join("powershell.exe")
}

#[cfg(target_os = "windows")]
fn truncate_process_output(bytes: &[u8]) -> String {
    const MAX_CHARS: usize = 1200;
    let text = String::from_utf8_lossy(bytes).trim().to_string();
    if text.chars().count() <= MAX_CHARS {
        return text;
    }
    let mut truncated = text.chars().take(MAX_CHARS).collect::<String>();
    truncated.push_str("...");
    truncated
}

/// Build the capture script. `Format32bppRgb` (not the default 32bppArgb)
/// keeps `CopyFromScreen` output fully opaque — the alpha channel of an ARGB
/// target is left at 0 by GDI and the PNG renders as a blank sheet.
///
/// `use_capture_blt` switches the GDI rop from `SourceCopy` to `CaptureBlt`;
/// the latter is the fallback for desktops where DWM compositing hides the
/// screen from a plain SRCCOPY BitBlt. DPI awareness is enabled (and its
/// resulting mode reported) before System.Windows.Forms is loaded, so
/// `VirtualScreen` / `CopyFromScreen` operate on real physical pixels.
#[cfg(target_os = "windows")]
fn build_capture_script(path: &str, use_capture_blt: bool) -> String {
    // NOTE: pass the bare enumerator name. `'[Type]::Name'` stays a literal
    // string in single quotes and PowerShell cannot coerce it to the enum.
    let copy_op = if use_capture_blt {
        "CaptureBlt"
    } else {
        "SourceCopy"
    };
    let mut script = String::new();
    script.push_str("$ErrorActionPreference = 'Stop'\n");
    script.push_str("$path = '__MYAGENTS_SHOT_PATH__'\n\n");
    script.push_str(
        r#"$dpiSource = @'
using System;
using System.Runtime.InteropServices;
public static class MyAgentsDpi {
  [DllImport("user32.dll", SetLastError = true)]
  public static extern bool SetProcessDpiAwarenessContext(IntPtr value);
  [DllImport("user32.dll", SetLastError = true)]
  public static extern bool SetProcessDPIAware();
  [DllImport("user32.dll")]
  public static extern IntPtr GetThreadDpiAwarenessContext();
  [DllImport("user32.dll")]
  public static extern int GetAwarenessFromDpiAwarenessContext(IntPtr value);
  public static int Enable() {
    try { if (SetProcessDpiAwarenessContext(new IntPtr(-4))) { } } catch (Exception) { }
    try { SetProcessDPIAware(); } catch (Exception) { }
    try { return GetAwarenessFromDpiAwarenessContext(GetThreadDpiAwarenessContext()); }
    catch (Exception) { return -1; }
  }
}
'@
Add-Type -TypeDefinition $dpiSource -Language CSharp | Out-Null
$awareness = [MyAgentsDpi]::Enable()

Add-Type -AssemblyName System.Windows.Forms | Out-Null
Add-Type -AssemblyName System.Drawing | Out-Null

$bounds = [System.Windows.Forms.SystemInformation]::VirtualScreen
if ([int]$bounds.Width -lt 1 -or [int]$bounds.Height -lt 1) {
  throw "invalid virtual screen bounds $($bounds.Width)x$($bounds.Height)"
}
$copyOp = '__MYAGENTS_COPY_OP__'
$bitmap = New-Object System.Drawing.Bitmap -ArgumentList @([int]$bounds.Width, [int]$bounds.Height, [System.Drawing.Imaging.PixelFormat]::Format32bppRgb)
$graphics = [System.Drawing.Graphics]::FromImage($bitmap)
try {
  $graphics.CopyFromScreen($bounds.Left, $bounds.Top, 0, 0, $bounds.Size, $copyOp)
  $bitmap.Save($path, [System.Drawing.Imaging.ImageFormat]::Png)
} finally {
  $graphics.Dispose()
  $bitmap.Dispose()
}

$fi = Get-Item -LiteralPath $path
if ($fi.Length -lt 1024) { throw "captured image suspiciously small: $($fi.Length) bytes" }

$payload = [ordered]@{
  path = $path
  imageWidth = $bounds.Width
  imageHeight = $bounds.Height
  x = $bounds.Left
  y = $bounds.Top
  width = $bounds.Width
  height = $bounds.Height
  dpiAwareness = [int]$awareness
  fileBytes = [int64]$fi.Length
}
[Console]::Out.Write((ConvertTo-Json -InputObject $payload -Compress))
"#,
    );
    // Single-quoted injections: the placeholders sit inside `'...'` in the
    // script above, so only embedded single quotes need doubling.
    let script = script.replace("__MYAGENTS_COPY_OP__", copy_op);
    script.replace("__MYAGENTS_SHOT_PATH__", &ps_single_quote(path))
}

#[cfg(target_os = "windows")]
#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct CaptureReport {
    path: String,
    image_width: u32,
    image_height: u32,
    x: i32,
    y: i32,
    width: u32,
    height: u32,
    #[serde(default)]
    dpi_awareness: i32,
    #[serde(default)]
    file_bytes: u64,
}

#[cfg(target_os = "windows")]
fn capture_full_screen_once<R: Runtime>(
    _app: &AppHandle<R>,
    path: &Path,
    use_capture_blt: bool,
) -> Result<(Shot, i32, u64), String> {
    let path_str = path
        .to_str()
        .ok_or_else(|| "screenshot path is not utf-8".to_string())?;
    let script = build_capture_script(path_str, use_capture_blt);
    let encoded = encode_powershell(&script);
    let shell = powershell_path();

    let output = crate::process_cmd::new(shell.as_os_str())
        .args([
            "-NoProfile",
            "-NonInteractive",
            "-ExecutionPolicy",
            "Bypass",
            "-EncodedCommand",
            encoded.as_str(),
        ])
        .output()
        .map_err(|e| format!("screen capture failed: {e}"))?;

    if !output.status.success() {
        let stderr = truncate_process_output(&output.stderr);
        let stdout = truncate_process_output(&output.stdout);
        return Err(format!(
            "screen capture failed: {}",
            if !stderr.is_empty() { stderr } else { stdout }
        ));
    }

    // `ConvertTo-Json` may be line-wrapped by the host formatter, so slice the
    // first `{`..last `}` and drop newlines before parsing.
    let raw = String::from_utf8_lossy(&output.stdout);
    let Some(start) = raw.find('{') else {
        return Err("screen capture failed: no output".to_string());
    };
    let Some(end) = raw.rfind('}') else {
        return Err("screen capture failed: no output".to_string());
    };
    let json: String = raw[start..end + 1]
        .chars()
        .filter(|c| *c != '\n' && *c != '\r')
        .collect();
    let report: CaptureReport = serde_json::from_str(&json)
        .map_err(|e| format!("screen capture failed: bad output ({e})"))?;

    if !Path::new(&report.path).exists() {
        return Err("screen capture failed: no image written".to_string());
    }
    // The PNG itself is the authority for pixel dimensions — never trust the
    // script's numbers for the crop mapping.
    let (width, height) = image::image_dimensions(path)
        .map_err(|e| format!("screen capture failed: cannot read image dimensions ({e})"))?;
    if width == 0 || height == 0 {
        return Err("screen capture failed: empty image".to_string());
    }
    if width != report.image_width || height != report.image_height {
        ulog_warn!(
            "[screenshot] reported size {}x{} differs from PNG {}x{}",
            report.image_width,
            report.image_height,
            width,
            height
        );
    }

    let shot = Shot {
        path: PathBuf::from(report.path),
        width,
        height,
        vx: report.x,
        vy: report.y,
        vw: report.width,
        vh: report.height,
    };
    Ok((shot, report.dpi_awareness, report.file_bytes))
}

#[cfg(target_os = "windows")]
fn capture_full_screen<R: Runtime>(app: &AppHandle<R>, path: &Path) -> Result<Shot, String> {
    // SourceCopy is the normal path; CaptureBlt is the fallback for desktops
    // where DWM composition makes a plain BitBlt return a black surface.
    let mut last_error = String::new();
    for (attempt, use_capture_blt) in [false, true].into_iter().enumerate() {
        match capture_full_screen_once(app, path, use_capture_blt) {
            Ok((shot, dpi_awareness, file_bytes)) => match inspect_frame(path) {
                Ok(stats) if !is_blank_frame(&stats) => {
                    ulog_info!(
                            "[screenshot] frame validated attempt={} dims={}x{} dpi_awareness={} bytes={} max_luma={} visible={}/{}",
                            attempt + 1,
                            stats.width,
                            stats.height,
                            dpi_awareness,
                            file_bytes,
                            stats.max_luma,
                            stats.visible,
                            stats.samples
                        );
                    return Ok(shot);
                }
                Ok(stats) => {
                    last_error = format!(
                        "captured frame is blank (max_luma={}, visible={}/{})",
                        stats.max_luma, stats.visible, stats.samples
                    );
                    ulog_warn!(
                            "[screenshot] blank frame rejected attempt={} max_luma={} visible={}/{} dims={}x{}",
                            attempt + 1,
                            stats.max_luma,
                            stats.visible,
                            stats.samples,
                            stats.width,
                            stats.height
                        );
                }
                Err(e) => {
                    last_error = e;
                    ulog_warn!(
                        "[screenshot] frame inspection failed attempt={} error={}",
                        attempt + 1,
                        last_error
                    );
                }
            },
            Err(e) => {
                last_error = e;
                ulog_warn!(
                    "[screenshot] capture attempt {} failed error={}",
                    attempt + 1,
                    last_error
                );
            }
        }
        let _ = std::fs::remove_file(path);
    }
    Err(format!(
        "screen capture failed after 2 attempts: {last_error}"
    ))
}

#[cfg(target_os = "macos")]
fn capture_full_screen<R: Runtime>(app: &AppHandle<R>, path: &Path) -> Result<Shot, String> {
    // Main display only (`screencapture` without -D), which is also the rect the
    // overlay covers.
    let status = crate::process_cmd::new("/usr/sbin/screencapture")
        .arg("-x") // no shutter sound
        .arg(path)
        .status()
        .map_err(|e| format!("screen capture failed: {e}"))?;
    if !status.success() {
        let _ = std::fs::remove_file(path);
        return Err("screen capture failed (screen recording permission?)".to_string());
    }

    let (width, height) = image::image_dimensions(path)
        .map_err(|e| format!("screen capture failed: cannot read image ({e})"))?;
    let stats = inspect_frame(path)?;
    if is_blank_frame(&stats) {
        let _ = std::fs::remove_file(path);
        return Err(format!(
            "screen capture failed: captured frame is blank (max_luma={}, visible={}/{})",
            stats.max_luma, stats.visible, stats.samples
        ));
    }

    let monitor = app
        .primary_monitor()
        .map_err(|e| format!("screen capture failed: cannot query display ({e})"))?
        .or_else(|| {
            app.available_monitors()
                .ok()
                .and_then(|monitors| monitors.into_iter().next())
        })
        .ok_or_else(|| "screen capture failed: no display".to_string())?;
    let position = monitor.position();
    let size = monitor.size();
    ulog_info!(
        "[screenshot] frame validated dims={}x{} max_luma={} visible={}/{}",
        width,
        height,
        stats.max_luma,
        stats.visible,
        stats.samples
    );

    Ok(Shot {
        path: path.to_path_buf(),
        width,
        height,
        vx: position.x,
        vy: position.y,
        vw: size.width,
        vh: size.height,
    })
}

#[cfg(not(any(target_os = "windows", target_os = "macos")))]
fn capture_full_screen<R: Runtime>(_app: &AppHandle<R>, _path: &Path) -> Result<Shot, String> {
    Err(UNSUPPORTED.to_string())
}

// ---------------------------------------------------------------------------
// Overlay window
// ---------------------------------------------------------------------------

/// Physical-pixel rect the overlay must cover: the last shot's virtual screen,
/// or the primary display when no shot is around (rebuild after a destroy).
#[cfg(any(target_os = "windows", target_os = "macos"))]
fn overlay_geometry<R: Runtime>(app: &AppHandle<R>) -> Result<(i32, i32, u32, u32), String> {
    if let Some(shot) = lock_shot().as_ref() {
        return Ok((shot.vx, shot.vy, shot.vw, shot.vh));
    }
    let monitor = app
        .primary_monitor()
        .map_err(|e| format!("cannot query display: {e}"))?
        .or_else(|| {
            app.available_monitors()
                .ok()
                .and_then(|monitors| monitors.into_iter().next())
        })
        .ok_or_else(|| "no display available".to_string())?;
    let position = monitor.position();
    let size = monitor.size();
    Ok((position.x, position.y, size.width, size.height))
}

#[cfg(any(target_os = "windows", target_os = "macos"))]
fn show_overlay_now<R: Runtime>(app: &AppHandle<R>) -> Result<(), String> {
    let (vx, vy, vw, vh) = overlay_geometry(app)?;

    // Always start from a fresh window: a reused overlay keeps its previous
    // React state (stale frame, stuck phase), which rendered as a frozen
    // fullscreen surface after a second capture trigger.
    if let Some(stale) = app.get_webview_window(OVERLAY_LABEL) {
        ulog_info!("[screenshot] destroying stale overlay before recapture");
        let _ = stale.destroy();
    }

    let window = WebviewWindowBuilder::new(app, OVERLAY_LABEL, WebviewUrl::default())
        .scroll_bar_style(crate::webview_policy::scroll_bar_style())
        .title("MyAgents Screenshot")
        .decorations(false)
        .resizable(false)
        .skip_taskbar(true)
        .always_on_top(true)
        .shadow(false)
        .visible(false)
        .build()
        .map_err(|e| format!("cannot create screenshot overlay: {e}"))?;

    // Physical pixels end to end: logical sizes/positions get rescaled per
    // monitor and land on the wrong screen in mixed-DPI setups.
    let _ = window.set_position(PhysicalPosition::new(vx, vy));
    let _ = window.set_size(PhysicalSize::new(vw, vh));
    // NOT shown here — the window stays hidden until the renderer requests
    // `cmd_screenshot_frame` (React has committed). Showing immediately painted
    // an empty black webview for a visible flash before the image arrived.
    ulog_info!(
        "[screenshot] overlay prepared rect=({},{}) {}x{}",
        vx,
        vy,
        vw,
        vh
    );
    Ok(())
}

/// macOS: WebView windows must be built on the main thread. Dispatch without
/// waiting — `start_capture` is also reachable from the global-shortcut handler,
/// which already runs on the main thread (a blocking join would deadlock).
#[cfg(target_os = "macos")]
fn ensure_overlay<R: Runtime>(app: &AppHandle<R>) -> Result<(), String> {
    let handle = app.clone();
    app.run_on_main_thread(move || {
        if let Err(e) = show_overlay_now(&handle) {
            ulog_error!("[screenshot] overlay failed error={e}");
        }
    })
    .map_err(|e| format!("cannot create screenshot overlay: {e}"))
}

/// Windows: WebView2 windows are not created through `run_on_main_thread`
/// (same note as floating_ball's `run_native_window_op`), so build inline.
#[cfg(target_os = "windows")]
fn ensure_overlay<R: Runtime>(app: &AppHandle<R>) -> Result<(), String> {
    show_overlay_now(app)
}

#[cfg(not(any(target_os = "windows", target_os = "macos")))]
fn ensure_overlay<R: Runtime>(_app: &AppHandle<R>) -> Result<(), String> {
    Err(UNSUPPORTED.to_string())
}

#[cfg(target_os = "macos")]
fn close_overlay<R: Runtime>(app: &AppHandle<R>) {
    let handle = app.clone();
    let _ = app.run_on_main_thread(move || destroy_overlay(&handle));
}

#[cfg(target_os = "windows")]
fn close_overlay<R: Runtime>(app: &AppHandle<R>) {
    destroy_overlay(app);
}

#[cfg(not(any(target_os = "windows", target_os = "macos")))]
fn close_overlay<R: Runtime>(_app: &AppHandle<R>) {}

#[cfg(any(target_os = "windows", target_os = "macos"))]
fn destroy_overlay<R: Runtime>(app: &AppHandle<R>) {
    if let Some(window) = app.get_webview_window(OVERLAY_LABEL) {
        let _ = window.hide();
        // Destroy (not hide) so the next capture remounts the webview and
        // re-fetches `cmd_screenshot_frame` instead of showing a stale shot.
        let _ = window.destroy();
    }
}

/// Capture the virtual screen into `LAST_SHOT` (dropping the previous shot's
/// file) and log the physical rect + timing.
fn capture_into_state<R: Runtime>(app: &AppHandle<R>) -> Result<(), String> {
    let dir = screenshot_dir()?;
    cleanup_stale_shots(&dir);
    let path = dir.join(format!("shot-{}.png", uuid::Uuid::new_v4()));

    let started = std::time::Instant::now();
    let shot = capture_full_screen(app, &path)?;
    let elapsed = started.elapsed().as_millis();
    ulog_info!(
        "[screenshot] captured image={}x{} virtual_rect=({},{}) {}x{} elapsed_ms={} path={}",
        shot.width,
        shot.height,
        shot.vx,
        shot.vy,
        shot.vw,
        shot.vh,
        elapsed,
        shot.path.display()
    );

    // Make sure `convertFileSrc(frame.path)` can serve the shot through the
    // asset protocol on every platform/build (capability scope is separate).
    if let Err(e) = app.asset_protocol_scope().allow_file(&shot.path) {
        ulog_warn!(
            "[screenshot] asset scope grant failed path={} error={e}",
            shot.path.display()
        );
    }

    let replaced = {
        let mut guard = lock_shot();
        guard.replace(shot.clone())
    };
    if let Some(previous) = replaced {
        if previous.path != shot.path {
            let _ = std::fs::remove_file(&previous.path);
        }
    }
    Ok(())
}

/// Capture the virtual screen and show the overlay on top of it.
pub fn start_capture<R: Runtime>(app: &AppHandle<R>) -> Result<(), String> {
    ulog_info!("[screenshot] start_capture begin");
    let result = capture_into_state(app).and_then(|()| ensure_overlay(app));
    match &result {
        Ok(()) => ulog_info!("[screenshot] start_capture done"),
        Err(e) => ulog_error!("[screenshot] start_capture failed error={e}"),
    }
    result
}

/// Show the existing overlay (rebuilding it on the current screen if it was
/// destroyed meanwhile). Used by re-show paths that do not re-capture.
pub fn open_overlay<R: Runtime>(app: &AppHandle<R>) -> Result<(), String> {
    ulog_info!("[screenshot] open_overlay begin");
    let result = ensure_overlay(app);
    if let Err(e) = &result {
        ulog_error!("[screenshot] open_overlay failed error={e}");
    }
    result
}

// ---------------------------------------------------------------------------
// Commands
// ---------------------------------------------------------------------------

/// Chat composer camera button / global shortcut: capture + show overlay.
#[tauri::command]
pub async fn cmd_screenshot_start<R: Runtime>(app: AppHandle<R>) -> Result<(), String> {
    ulog_info!("[screenshot] cmd_screenshot_start begin");
    let capture_app = app.clone();
    tauri::async_runtime::spawn_blocking(move || capture_into_state(&capture_app))
        .await
        .map_err(|e| format!("screen capture task failed: {e}"))??;

    // `capture_into_state` is awaited, so the frame is complete before the
    // overlay is created — no race where the overlay covers the capture.
    let result = ensure_overlay(&app).map_err(|e| {
        ulog_error!("[screenshot] overlay failed error={e}");
        e
    });
    if result.is_ok() {
        ulog_info!("[screenshot] cmd_screenshot_start done");
    }
    result
}

/// Overlay mount: hand the renderer the shot path plus its physical pixel size.
#[tauri::command]
pub fn cmd_screenshot_frame<R: Runtime>(app: AppHandle<R>) -> Result<ScreenshotFrame, String> {
    let guard = lock_shot();
    let shot = guard
        .as_ref()
        .ok_or_else(|| "no screenshot available".to_string())?;
    if !shot.path.exists() {
        return Err("screenshot is no longer available".to_string());
    }
    ulog_info!(
        "[screenshot] frame requested path={} dims={}x{}",
        shot.path.display(),
        shot.width,
        shot.height
    );

    // The renderer only calls this after React committed — the perfect signal
    // to reveal the overlay. Showing earlier painted an empty (black) webview
    // for a noticeable flash before the frame image arrived.
    if let Some(window) = app.get_webview_window(OVERLAY_LABEL) {
        if !window.is_visible().unwrap_or(true) {
            let _ = window.show();
            let _ = window.set_focus();
            ulog_info!("[screenshot] overlay revealed on frame request");
        }
    }

    let bytes =
        std::fs::read(&shot.path).map_err(|e| format!("cannot read screenshot file: {e}"))?;
    use base64::Engine as _;
    let data_url = format!(
        "data:image/png;base64,{}",
        base64::engine::general_purpose::STANDARD.encode(bytes)
    );
    Ok(ScreenshotFrame {
        path: shot.path.to_string_lossy().to_string(),
        width: shot.width,
        height: shot.height,
        data_url,
    })
}

/// Crop the selection (overlay CSS px) out of the last shot.
#[tauri::command(rename_all = "camelCase")]
pub async fn cmd_screenshot_crop<R: Runtime>(
    app: AppHandle<R>,
    x: f64,
    y: f64,
    width: f64,
    height: f64,
    viewport_width: f64,
    viewport_height: f64,
) -> Result<ScreenshotCrop, String> {
    if !x.is_finite()
        || !y.is_finite()
        || !width.is_finite()
        || !height.is_finite()
        || !viewport_width.is_finite()
        || !viewport_height.is_finite()
    {
        return Err("invalid selection".to_string());
    }
    if viewport_width <= 0.0 || viewport_height <= 0.0 {
        return Err("invalid overlay viewport".to_string());
    }
    if width < MIN_SELECTION_PX || height < MIN_SELECTION_PX {
        return Err("selection too small".to_string());
    }

    let shot = {
        let guard = lock_shot();
        guard
            .as_ref()
            .cloned()
            .ok_or_else(|| "no screenshot available".to_string())?
    };

    // Ratio mapping — the overlay CSS px space maps linearly onto the captured
    // image regardless of how many monitors/scales the virtual screen spans.
    let scale_x = shot.width as f64 / viewport_width;
    let scale_y = shot.height as f64 / viewport_height;
    let image_w = shot.width as f64;
    let image_h = shot.height as f64;
    if image_w < 1.0 || image_h < 1.0 {
        return Err("screenshot is empty".to_string());
    }

    let left = (x * scale_x).round().clamp(0.0, image_w - 1.0);
    let top = (y * scale_y).round().clamp(0.0, image_h - 1.0);
    let right = ((x + width) * scale_x).round().clamp(left + 1.0, image_w);
    let bottom = ((y + height) * scale_y).round().clamp(top + 1.0, image_h);
    let crop_w = (right - left) as u32;
    let crop_h = (bottom - top) as u32;
    let (left, top) = (left as u32, top as u32);

    ulog_info!(
        "[screenshot] crop selection=({:.1},{:.1}) {:.1}x{:.1} viewport={:.1}x{:.1} -> image=({},{}) {}x{} of {}x{}",
        x,
        y,
        width,
        height,
        viewport_width,
        viewport_height,
        left,
        top,
        crop_w,
        crop_h,
        shot.width,
        shot.height
    );

    let source = shot.path.clone();
    let encoded = tauri::async_runtime::spawn_blocking(move || {
        encode_crop_png(&source, left, top, crop_w, crop_h)
    })
    .await
    .map_err(|e| format!("crop task failed: {e}"))??;
    ulog_info!("[screenshot] crop encoded bytes={}", encoded.len());

    let data_url = format!("data:image/png;base64,{}", encoded);

    // Shot is consumed: drop state + temp file, then bring the chat window back.
    let current = lock_shot().take();
    if let Some(shot) = current {
        if let Err(e) = std::fs::remove_file(&shot.path) {
            ulog_warn!(
                "[screenshot] remove temp shot failed path={} error={e}",
                shot.path.display()
            );
        }
    }

    // The overlay emits `screenshot:captured` to the main window and closes
    // itself (see `capabilities/screenshot-overlay.json` for the ACL that makes
    // `emitTo` / `close` legal for that window). Do not emit or close from Rust
    // here — that would deliver the image twice.
    ulog_info!(
        "[screenshot] crop ready, overlay emits {} to {}; encoded_bytes={}",
        CAPTURED_EVENT,
        MAIN_LABEL,
        encoded.len()
    );

    crate::tray::show_main_window(&app);

    Ok(ScreenshotCrop {
        data_url,
        width: crop_w,
        height: crop_h,
    })
}

fn encode_crop_png(
    source: &Path,
    left: u32,
    top: u32,
    width: u32,
    height: u32,
) -> Result<String, String> {
    use base64::Engine;

    let shot_image = image::open(source).map_err(|e| format!("cannot open screenshot: {e}"))?;
    let cropped = shot_image.crop_imm(left, top, width, height);
    let mut cursor = std::io::Cursor::new(Vec::new());
    cropped
        .write_to(&mut cursor, image::ImageFormat::Png)
        .map_err(|e| format!("cannot encode crop: {e}"))?;
    Ok(base64::engine::general_purpose::STANDARD.encode(cursor.into_inner()))
}

/// Abort: drop the temp file and close the overlay.
///
/// `closeWindow=false` only drops the temp shot — used by the annotation
/// export path AFTER it has emitted the result: closing the overlay here
/// mid-flight destroyed the webview before `emitTo` could run, so the main
/// window never received the annotated image.
#[tauri::command]
pub fn cmd_screenshot_cancel<R: Runtime>(
    app: AppHandle<R>,
    close_window: Option<bool>,
) -> Result<(), String> {
    if close_window.unwrap_or(true) {
        close_overlay(&app);
    }
    let shot = lock_shot().take();
    if let Some(shot) = shot {
        let _ = std::fs::remove_file(&shot.path);
        ulog_info!(
            "[screenshot] cancelled path={} (window {})",
            shot.path.display(),
            if close_window.unwrap_or(true) {
                "closed"
            } else {
                "kept"
            }
        );
    } else {
        ulog_info!("[screenshot] cancelled (no active shot)");
    }
    Ok(())
}

/// Renderer diagnostics bridge: the overlay webview's console does NOT reach
/// the unified log, which blinded every frontend-failure investigation.
#[tauri::command]
pub fn cmd_screenshot_log(message: String) -> Result<(), String> {
    ulog_info!("[screenshot-overlay] {message}");
    Ok(())
}

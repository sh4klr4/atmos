use serde::{Deserialize, Serialize};
use std::fs;
use std::io::{BufRead, BufReader};
use std::path::PathBuf;
use std::process::{Child, Command, Stdio};
use std::sync::{
    atomic::{AtomicBool, AtomicUsize, Ordering},
    Arc, Mutex,
};
use std::thread;
use std::time::Duration;
use tauri::menu::{CheckMenuItem, Menu, MenuItem, PredefinedMenuItem};
use tauri::{AppHandle, Emitter, Manager, State};

#[cfg(target_os = "macos")]
use tauri_nspanel::{panel::NSWindowStyleMask, WebviewWindowExt};

#[cfg(target_os = "macos")]
tauri_nspanel::tauri_panel! {
    panel!(AtmosPanel {
        config: {
            can_become_key_window: false,
            can_become_main_window: false
        }
    })
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct AudioLevelsPayload {
    #[serde(default)]
    pub sub: f32,
    #[serde(default)]
    pub kick: f32,
    #[serde(default)]
    pub mid: f32,
    #[serde(default)]
    pub snare: f32,
    #[serde(default)]
    pub air: f32,
    #[serde(default)]
    pub energy: f32,
    #[serde(default)]
    pub rms: f32,
    #[serde(default)]
    pub bass: f32,
    #[serde(default)]
    pub treble: f32,
    #[serde(default)]
    pub transient: f32,
    #[serde(default)]
    pub source: String,
}

#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
pub struct NowPlayingPayload {
    pub active: bool,
    pub player: String,
    pub id: String,
    pub title: String,
    pub artist: String,
    pub album: String,
    pub artwork_url: String,
    pub is_playing: bool,
}

#[derive(Default)]
struct AudioTapState {
    child: Mutex<Option<Child>>,
    running: Arc<AtomicBool>,
}

struct MediaPollState {
    running: Arc<AtomicBool>,
    last_player: Arc<Mutex<String>>,
}

impl Default for MediaPollState {
    fn default() -> Self {
        Self {
            running: Arc::new(AtomicBool::new(false)),
            last_player: Arc::new(Mutex::new(String::new())),
        }
    }
}

#[derive(Default)]
struct NativeResizeState {
    active: Arc<AtomicBool>,
}

const NOW_PLAYING_JXA: &str = r#"
function safeStr(v) {
  try { return v ? String(v) : ""; } catch (e) { return ""; }
}

function readSpotify() {
  try {
    var sp = Application("Spotify");
    if (!sp.running()) return null;
    var st = safeStr(sp.playerState());
    if (st !== "playing" && st !== "paused") return null;
    var t = sp.currentTrack;
    var title = safeStr(t.name());
    if (!title) return null;
    return {
      active: true,
      player: "Spotify",
      id: safeStr(t.id()) || ("spotify:" + title + ":" + safeStr(t.artist())),
      title: title,
      artist: safeStr(t.artist()),
      album: safeStr(t.album()),
      artwork_url: safeStr(t.artworkUrl()),
      is_playing: st === "playing"
    };
  } catch (e) {
    return null;
  }
}

function readMusic() {
  try {
    var mu = Application("Music");
    if (!mu.running()) return null;
    var st = safeStr(mu.playerState());
    if (st !== "playing" && st !== "paused") return null;
    var t = mu.currentTrack;
    var title = safeStr(t.name());
    if (!title) return null;
    var pid = "";
    try { pid = safeStr(t.persistentID()); } catch (e) {}
    return {
      active: true,
      player: "Music",
      id: pid ? ("music:" + pid) : ("music:" + title + ":" + safeStr(t.artist())),
      title: title,
      artist: safeStr(t.artist()),
      album: safeStr(t.album()),
      artwork_url: "",
      is_playing: st === "playing"
    };
  } catch (e) {
    return null;
  }
}

function run() {
  var sp = readSpotify();
  var mu = readMusic();
  var chosen = null;

  if (sp && sp.is_playing) chosen = sp;
  else if (mu && mu.is_playing) chosen = mu;
  else if (sp) chosen = sp;
  else if (mu) chosen = mu;

  if (!chosen) {
    return JSON.stringify({
      active: false,
      player: "",
      id: "",
      title: "",
      artist: "",
      album: "",
      artwork_url: "",
      is_playing: false
    });
  }
  return JSON.stringify(chosen);
}
"#;

fn fetch_apple_music_artwork_data_url(track_id: &str) -> String {
    let safe_tag: String = track_id
        .chars()
        .filter(|c| c.is_ascii_alphanumeric())
        .collect();
    let tmp_path = std::env::temp_dir().join(format!("atmos_cover_{safe_tag}.bin"));
    let tmp_str = tmp_path.to_string_lossy().to_string();

    let script = format!(
        r#"
        tell application "Music"
            if not running then return ""
            if (count of artworks of current track) is 0 then return ""
            set rawBytes to raw data of artwork 1 of current track
        end tell
        set fRef to open for access POSIX file "{tmp_str}" with write permission
        try
            set eof fRef to 0
            write rawBytes to fRef
            close access fRef
        on error
            try
                close access fRef
            end try
            return ""
        end try
        return "ok"
        "#
    );

    let ok = Command::new("osascript")
        .arg("-e")
        .arg(&script)
        .output()
        .ok()
        .map(|o| String::from_utf8_lossy(&o.stdout).trim() == "ok")
        .unwrap_or(false);

    if !ok {
        return String::new();
    }

    let bytes = match fs::read(&tmp_path) {
        Ok(b) if !b.is_empty() => b,
        _ => return String::new(),
    };
    let _ = fs::remove_file(&tmp_path);

    let mime = if bytes.starts_with(&[0x89, b'P', b'N', b'G']) {
        "image/png"
    } else {
        "image/jpeg"
    };

    format!("data:{mime};base64,{}", base64_encode(&bytes))
}

fn base64_encode(input: &[u8]) -> String {
    const TABLE: &[u8; 64] =
        b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    let mut out = String::with_capacity((input.len() + 2) / 3 * 4);
    for chunk in input.chunks(3) {
        let b0 = chunk[0] as u32;
        let b1 = if chunk.len() > 1 { chunk[1] as u32 } else { 0 };
        let b2 = if chunk.len() > 2 { chunk[2] as u32 } else { 0 };
        let n = (b0 << 16) | (b1 << 8) | b2;

        out.push(TABLE[((n >> 18) & 0x3F) as usize] as char);
        out.push(TABLE[((n >> 12) & 0x3F) as usize] as char);
        if chunk.len() > 1 {
            out.push(TABLE[((n >> 6) & 0x3F) as usize] as char);
        } else {
            out.push('=');
        }
        if chunk.len() > 2 {
            out.push(TABLE[(n & 0x3F) as usize] as char);
        } else {
            out.push('=');
        }
    }
    out
}

fn query_now_playing(
    cached_music_art: &mut Option<(String, String)>,
    last_player: &Arc<Mutex<String>>,
) -> NowPlayingPayload {
    let output = Command::new("osascript")
        .args(["-l", "JavaScript", "-e", NOW_PLAYING_JXA])
        .output();

    let Ok(out) = output else {
        return NowPlayingPayload::default();
    };
    if !out.status.success() {
        return NowPlayingPayload::default();
    }

    let raw = String::from_utf8_lossy(&out.stdout);
    let mut payload =
        serde_json::from_str::<NowPlayingPayload>(raw.trim()).unwrap_or_default();

    if payload.active && !payload.player.is_empty() {
        if let Ok(mut lp) = last_player.lock() {
            *lp = payload.player.clone();
        }
    }

    if payload.active && payload.player == "Music" && payload.artwork_url.is_empty() {
        if let Some((cached_id, cached_url)) = cached_music_art {
            if cached_id == &payload.id {
                payload.artwork_url = cached_url.clone();
            }
        }
        if payload.artwork_url.is_empty() && !payload.id.is_empty() {
            let art = fetch_apple_music_artwork_data_url(&payload.id);
            *cached_music_art = Some((payload.id.clone(), art.clone()));
            payload.artwork_url = art;
        }
    }

    payload
}

fn start_now_playing_poller(app: AppHandle, poll_state: &MediaPollState) {
    if poll_state.running.swap(true, Ordering::SeqCst) {
        return;
    }
    let running = Arc::clone(&poll_state.running);
    let last_player = Arc::clone(&poll_state.last_player);

    thread::spawn(move || {
        let mut prev: Option<NowPlayingPayload> = None;
        let mut cached_music_art: Option<(String, String)> = None;

        while running.load(Ordering::Relaxed) {
            let current = query_now_playing(&mut cached_music_art, &last_player);
            if prev.as_ref() != Some(&current) {
                let _ = app.emit("now-playing", current.clone());
                prev = Some(current);
            }
            thread::sleep(Duration::from_millis(900));
        }
    });
}

#[tauri::command]
fn get_now_playing(poll_state: State<'_, MediaPollState>) -> NowPlayingPayload {
    let mut temp_cache = None;
    query_now_playing(&mut temp_cache, &poll_state.last_player)
}

#[tauri::command]
fn media_control(action: String, poll_state: State<'_, MediaPollState>) -> Result<(), String> {
    let preferred = poll_state
        .last_player
        .lock()
        .map(|g| g.clone())
        .unwrap_or_default();

    let apple_cmd = match action.as_str() {
        "toggle" => "playpause",
        "play" => "play",
        "pause" => "pause",
        "next" => "next track",
        "previous" => "previous track",
        _ => return Err(format!("Unsupported media action: {action}")),
    };

    let script = format!(
        r#"
        set targetApp to "{preferred}"
        if targetApp is "Spotify" then
            if application "Spotify" is running then
                tell application "Spotify" to {apple_cmd}
                return "ok"
            end if
        else if targetApp is "Music" then
            if application "Music" is running then
                tell application "Music" to {apple_cmd}
                return "ok"
            end if
        end if

        if application "Spotify" is running then
            tell application "Spotify"
                if player state is playing then
                    {apple_cmd}
                    return "ok"
                end if
            end tell
        end if

        if application "Music" is running then
            tell application "Music"
                if player state is playing then
                    {apple_cmd}
                    return "ok"
                end if
            end tell
        end if

        if application "Spotify" is running then
            tell application "Spotify" to {apple_cmd}
            return "ok"
        end if

        if application "Music" is running then
            tell application "Music" to {apple_cmd}
            return "ok"
        end if
        "#
    );

    Command::new("osascript")
        .arg("-e")
        .arg(&script)
        .output()
        .map_err(|e| format!("osascript failed: {e}"))?;

    Ok(())
}

fn kill_orphan_audio_taps() {
    #[cfg(target_os = "macos")]
    {
        let _ = Command::new("pkill")
            .args(["-9", "-f", "atmos-audio-tap"])
            .output();
    }
}

fn stop_child(state: &AudioTapState) -> Result<(), String> {
    state.running.store(false, Ordering::SeqCst);

    let child_opt = {
        let mut guard = state
            .child
            .lock()
            .map_err(|_| "Audio tap state lock poisoned".to_string())?;
        guard.take()
    };

    if let Some(mut child) = child_opt {
        let _ = child.kill();
        let _ = child.wait();
    }

    Ok(())
}

fn ensure_executable(path: &PathBuf) {
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        if let Ok(meta) = fs::metadata(path) {
            let mut perms = meta.permissions();
            if perms.mode() & 0o111 == 0 {
                perms.set_mode(perms.mode() | 0o755);
                let _ = fs::set_permissions(path, perms);
            }
        }
    }
}

fn resolve_audio_tap_binary(app: &AppHandle) -> Result<PathBuf, String> {
    if let Ok(resource_dir) = app.path().resource_dir() {
        let bundled = resource_dir.join("bin").join("atmos-audio-tap");
        if bundled.exists() {
            ensure_executable(&bundled);
            return Ok(bundled);
        }
        let bundled_flat = resource_dir.join("atmos-audio-tap");
        if bundled_flat.exists() {
            ensure_executable(&bundled_flat);
            return Ok(bundled_flat);
        }
    }

    let manifest_dir = PathBuf::from(env!("CARGO_MANIFEST_DIR"));
    let dev_bin = manifest_dir.join("bin").join("atmos-audio-tap");
    if dev_bin.exists() {
        ensure_executable(&dev_bin);
        return Ok(dev_bin);
    }

    Err(format!(
        "atmos-audio-tap binary not found at {:?}. Compile src-tauri/audio-tap/main.swift first.",
        dev_bin
    ))
}

#[tauri::command]
fn start_system_audio_tap(
    app: AppHandle,
    state: State<'_, AudioTapState>,
) -> Result<(), String> {
    stop_child(&state)?;
    kill_orphan_audio_taps();

    let bin_path = resolve_audio_tap_binary(&app)?;

    let mut child = Command::new(&bin_path)
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .map_err(|e| format!("Failed to spawn atmos-audio-tap ({:?}): {e}", bin_path))?;

    let stdout = child
        .stdout
        .take()
        .ok_or_else(|| "Failed to capture atmos-audio-tap stdout".to_string())?;

    let stderr = child.stderr.take();

    state.running.store(true, Ordering::SeqCst);
    let running_flag = Arc::clone(&state.running);
    let app_handle = app.clone();

    thread::spawn(move || {
        let reader = BufReader::new(stdout);
        for line in reader.lines() {
            if !running_flag.load(Ordering::Relaxed) {
                break;
            }
            let Ok(line) = line else { break };
            let trimmed = line.trim();
            if trimmed.is_empty() {
                continue;
            }
            if let Ok(payload) = serde_json::from_str::<AudioLevelsPayload>(trimmed) {
                let _ = app_handle.emit("audio-levels", payload);
            }
        }
        running_flag.store(false, Ordering::SeqCst);
    });

    if let Some(err_pipe) = stderr {
        thread::spawn(move || {
            let reader = BufReader::new(err_pipe);
            for line in reader.lines().map_while(Result::ok) {
                eprintln!("[atmos-audio-tap] {line}");
            }
        });
    }

    let mut guard = state
        .child
        .lock()
        .map_err(|_| "Audio tap state lock poisoned".to_string())?;
    *guard = Some(child);

    Ok(())
}

#[tauri::command]
fn stop_system_audio_tap(state: State<'_, AudioTapState>) -> Result<(), String> {
    stop_child(&state)
}

#[tauri::command]
fn set_widget_layer(window: tauri::WebviewWindow, mode: String) -> Result<(), String> {
    match mode.as_str() {
        "float" => {
            window.set_always_on_bottom(false).map_err(|e| e.to_string())?;
            window.set_always_on_top(true).map_err(|e| e.to_string())?;
        }
        "desktop" => {
            window.set_always_on_top(false).map_err(|e| e.to_string())?;
            window.set_always_on_bottom(true).map_err(|e| e.to_string())?;
        }
        _ => {
            window.set_always_on_top(false).map_err(|e| e.to_string())?;
            window.set_always_on_bottom(false).map_err(|e| e.to_string())?;
        }
    }
    Ok(())
}

#[tauri::command]
fn get_window_min_size(app: AppHandle) -> (f64, f64) {
    app.config()
        .app
        .windows
        .first()
        .map(|w| (w.min_width.unwrap_or(72.0), w.min_height.unwrap_or(44.0)))
        .unwrap_or((72.0, 44.0))
}

#[tauri::command]
fn show_context_menu(
    app: AppHandle,
    window: tauri::WebviewWindow,
    current_layer: String,
) -> Result<(), String> {
    let is_float = current_layer == "float";
    let is_normal = current_layer == "normal";
    let is_desktop = current_layer == "desktop";

    let float_item = CheckMenuItem::with_id(
        &app,
        "layer_float",
        "Always on Top",
        true,
        is_float,
        None::<&str>,
    )
    .map_err(|e| e.to_string())?;

    let normal_item = CheckMenuItem::with_id(
        &app,
        "layer_normal",
        "Normal Window",
        true,
        is_normal,
        None::<&str>,
    )
    .map_err(|e| e.to_string())?;

    let desktop_item = CheckMenuItem::with_id(
        &app,
        "layer_desktop",
        "Pin to Desktop",
        true,
        is_desktop,
        None::<&str>,
    )
    .map_err(|e| e.to_string())?;

    let sep = PredefinedMenuItem::separator(&app).map_err(|e| e.to_string())?;

    let quit_item = MenuItem::with_id(&app, "quit", "Quit", true, None::<&str>)
        .map_err(|e| e.to_string())?;

    let menu = Menu::with_items(
        &app,
        &[&float_item, &normal_item, &desktop_item, &sep, &quit_item],
    )
    .map_err(|e| e.to_string())?;

    window.popup_menu(&menu).map_err(|e| e.to_string())?;
    Ok(())
}

#[tauri::command]
fn quit_app(app: AppHandle) {
    if let Some(state) = app.try_state::<AudioTapState>() {
        let _ = stop_child(&state);
    }
    kill_orphan_audio_taps();
    app.exit(0);
}

#[cfg(target_os = "macos")]
static PILL_VIBRANCY_VIEW: AtomicUsize = AtomicUsize::new(0);
#[cfg(target_os = "macos")]
static PILL_GLASS_VIEW: AtomicUsize = AtomicUsize::new(0);
#[cfg(target_os = "macos")]
static PILL_TINT_LAYER: AtomicUsize = AtomicUsize::new(0);
#[cfg(target_os = "macos")]
static PILL_BEVEL_LAYER: AtomicUsize = AtomicUsize::new(0);
#[cfg(target_os = "macos")]
static PILL_RIM_GRAD_LAYER: AtomicUsize = AtomicUsize::new(0);
#[cfg(target_os = "macos")]
static PILL_RIM_MASK_LAYER: AtomicUsize = AtomicUsize::new(0);

#[cfg(target_os = "macos")]
#[repr(C)]
#[derive(Copy, Clone)]
struct CGRectRaw {
    x: f64,
    y: f64,
    w: f64,
    h: f64,
}

#[cfg(target_os = "macos")]
#[link(name = "CoreGraphics", kind = "framework")]
extern "C" {
    fn CGPathCreateWithRoundedRect(
        rect: CGRectRaw,
        corner_width: f64,
        corner_height: f64,
        transform: *const std::ffi::c_void,
    ) -> *mut std::ffi::c_void;
    fn CGPathRelease(path: *mut std::ffi::c_void);
}

#[cfg(target_os = "macos")]
unsafe fn make_pill_mask_image(size: cocoa::foundation::NSSize) -> cocoa::base::id {
    use cocoa::base::{id, nil, NO};
    use cocoa::foundation::{NSPoint, NSRect};
    use objc::{class, msg_send, sel, sel_impl};

    let w = size.width.max(2.0);
    let h = size.height.max(2.0);
    let r = (w.min(h) * 0.5).max(1.0);

    let img: id = msg_send![class!(NSImage), alloc];
    let img: id = msg_send![img, initWithSize: size];
    if img == nil {
        return nil;
    }

    let _: () = msg_send![img, lockFocus];
    let clear: id = msg_send![class!(NSColor), clearColor];
    let _: () = msg_send![clear, set];
    let rect = NSRect::new(NSPoint::new(0.0, 0.0), size);
    let full_path: id = msg_send![class!(NSBezierPath), bezierPathWithRect: rect];
    let _: () = msg_send![full_path, fill];

    let black: id = msg_send![class!(NSColor), blackColor];
    let _: () = msg_send![black, setFill];

    let path: id = msg_send![
        class!(NSBezierPath),
        bezierPathWithRoundedRect: rect
        xRadius: r
        yRadius: r
    ];
    let _: () = msg_send![path, fill];
    let _: () = msg_send![img, unlockFocus];
    let _: () = msg_send![img, setTemplate: NO];

    img
}

#[cfg(target_os = "macos")]
unsafe fn update_rim_mask_path(mask_layer: cocoa::base::id, bounds: cocoa::foundation::NSRect) {
    use objc::{msg_send, sel, sel_impl};

    if mask_layer == cocoa::base::nil {
        return;
    }
    let w = bounds.size.width.max(2.0);
    let h = bounds.size.height.max(2.0);
    let inset = 0.5_f64;
    let rw = (w - inset * 2.0).max(1.0);
    let rh = (h - inset * 2.0).max(1.0);
    let r = (rw.min(rh) * 0.5).max(0.5);

    let cg_rect = CGRectRaw {
        x: inset,
        y: inset,
        w: rw,
        h: rh,
    };
    let path = CGPathCreateWithRoundedRect(cg_rect, r, r, std::ptr::null());
    if !path.is_null() {
        let _: () = msg_send![mask_layer, setFrame: bounds];
        let _: () = msg_send![mask_layer, setPath: path as cocoa::base::id];
        CGPathRelease(path);
    }
}

#[cfg(target_os = "macos")]
unsafe fn sync_pill_layers_for_ns_window(ns_win: cocoa::base::id) {
    use cocoa::base::{id, nil, YES};
    use cocoa::foundation::NSRect;
    use objc::{class, msg_send, sel, sel_impl};

    if ns_win == nil {
        return;
    }

    let content_view: id = msg_send![ns_win, contentView];
    if content_view == nil {
        return;
    }

    let bounds: NSRect = msg_send![content_view, bounds];

    let ca_tx = class!(CATransaction);
    let _: () = msg_send![ca_tx, begin];
    let _: () = msg_send![ca_tx, setDisableActions: YES];

    let view_ptr = PILL_VIBRANCY_VIEW.load(Ordering::SeqCst);
    if view_ptr != 0 {
        let effect_view = view_ptr as id;
        let _: () = msg_send![effect_view, setFrame: bounds];
        let mask_img = make_pill_mask_image(bounds.size);
        if mask_img != nil {
            let _: () = msg_send![effect_view, setMaskImage: mask_img];
            let _: () = msg_send![mask_img, release];
        }
    }

    let glass_ptr = PILL_GLASS_VIEW.load(Ordering::SeqCst);
    if glass_ptr != 0 {
        let glass_view = glass_ptr as id;
        let _: () = msg_send![glass_view, setFrame: bounds];
        let glass_layer: id = msg_send![glass_view, layer];
        if glass_layer != nil {
            let r = bounds.size.height.min(bounds.size.width) * 0.5;
            let _: () = msg_send![glass_layer, setCornerRadius: r];
            let _: () = msg_send![glass_layer, setMasksToBounds: YES];
        }
    }

    let tint_ptr = PILL_TINT_LAYER.load(Ordering::SeqCst);
    if tint_ptr != 0 {
        let tint_layer = tint_ptr as id;
        let _: () = msg_send![tint_layer, setFrame: bounds];
    }

    let bevel_ptr = PILL_BEVEL_LAYER.load(Ordering::SeqCst);
    if bevel_ptr != 0 {
        let bevel_layer = bevel_ptr as id;
        let _: () = msg_send![bevel_layer, setFrame: bounds];
    }

    let rim_grad_ptr = PILL_RIM_GRAD_LAYER.load(Ordering::SeqCst);
    if rim_grad_ptr != 0 {
        let rim_grad = rim_grad_ptr as id;
        let _: () = msg_send![rim_grad, setFrame: bounds];
    }

    let rim_mask_ptr = PILL_RIM_MASK_LAYER.load(Ordering::SeqCst);
    if rim_mask_ptr != 0 {
        update_rim_mask_path(rim_mask_ptr as id, bounds);
    }

    let _: () = msg_send![ca_tx, commit];
}

#[cfg(target_os = "macos")]
fn sync_pill_vibrancy(window: &tauri::WebviewWindow) {
    let Ok(ns_win_ptr) = window.ns_window() else {
        return;
    };
    unsafe {
        sync_pill_layers_for_ns_window(ns_win_ptr as cocoa::base::id);
    }
}

#[cfg(target_os = "macos")]
unsafe fn make_srgb_cgcolor(r: f64, g: f64, b: f64, a: f64) -> cocoa::base::id {
    use cocoa::base::id;
    use objc::{class, msg_send, sel, sel_impl};

    let ns_color: id = msg_send![
        class!(NSColor),
        colorWithSRGBRed: r
        green: g
        blue: b
        alpha: a
    ];
    msg_send![ns_color, CGColor]
}

#[cfg(target_os = "macos")]
unsafe fn make_nsnumber_array(vals: &[f64]) -> cocoa::base::id {
    use cocoa::base::id;
    use objc::{class, msg_send, sel, sel_impl};

    let mut nums: Vec<id> = Vec::with_capacity(vals.len());
    for &v in vals {
        let n: id = msg_send![class!(NSNumber), numberWithDouble: v];
        nums.push(n);
    }
    msg_send![
        class!(NSArray),
        arrayWithObjects: nums.as_ptr()
        count: nums.len()
    ]
}

#[cfg(target_os = "macos")]
unsafe fn clear_wkwebview_backgrounds(view: cocoa::base::id) {
    use cocoa::base::{id, nil, NO, YES};
    use objc::{class, msg_send, sel, sel_impl};

    if view == nil {
        return;
    }

    let draws_bg_sel = sel!(_setDrawsBackground:);
    let responds_priv: cocoa::base::BOOL = msg_send![view, respondsToSelector: draws_bg_sel];
    if responds_priv == YES {
        let _: () = msg_send![view, _setDrawsBackground: NO];
    }

    let set_val_sel = sel!(setValue:forKey:);
    let responds_kvc: cocoa::base::BOOL = msg_send![view, respondsToSelector: set_val_sel];
    let wk_cls = class!(WKWebView);
    let is_wk: cocoa::base::BOOL = msg_send![view, isKindOfClass: wk_cls];
    if is_wk == YES && responds_kvc == YES {
        let false_num: id = msg_send![class!(NSNumber), numberWithBool: NO];
        let key: id =
            msg_send![class!(NSString), stringWithUTF8String: b"drawsBackground\0".as_ptr()];
        let _: () = msg_send![view, setValue: false_num forKey: key];
    }

    let subviews: id = msg_send![view, subviews];
    if subviews != nil {
        let count: usize = msg_send![subviews, count];
        for i in 0..count {
            let child: id = msg_send![subviews, objectAtIndex: i];
            clear_wkwebview_backgrounds(child);
        }
    }
}

#[cfg(target_os = "macos")] // Compile only on macOS
fn apply_pill_vibrancy(window: &tauri::WebviewWindow) { // Build native blur & glass layers on the pill window
    use cocoa::base::{id, nil, NO, YES}; // Import Obj-C pointer and bool helpers
    use cocoa::foundation::{NSPoint, NSRect}; // Import AppKit point and rect structs
    use objc::{class, msg_send, sel, sel_impl}; // Import Obj-C message sending macros

    let Ok(ns_win_ptr) = window.ns_window() else { // Get raw NSWindow handle from Tauri
        return; // Bail out if window handle is unavailable
    }; // End handle check

    unsafe { // Enter unsafe block for AppKit/CoreAnimation calls
        let ns_win = ns_win_ptr as id; // Cast handle to Obj-C object id
        let clear_color: id = msg_send![class!(NSColor), clearColor]; // Create fully transparent color
        let _: () = msg_send![ns_win, setBackgroundColor: clear_color]; // Clear native window background
        let _: () = msg_send![ns_win, setHasShadow: NO]; // Turn off macOS drop shadow (YES to enable)
        let _: () = msg_send![ns_win, setOpaque: NO]; // Allow transparency outside the pill corners

        let content_view: id = msg_send![ns_win, contentView]; // Grab the window's root NSView
        if content_view == nil { // Safety check if contentView is missing
            return; // Stop early if root view is nil
        } // End nil check

        clear_wkwebview_backgrounds(content_view); // Make WKWebView background transparent

        let bounds: NSRect = msg_send![content_view, bounds]; // Read current window width & height
        let radius = bounds.size.height.min(bounds.size.width) * 0.5; // Half of shorter side = full pill radius

        // --- 1. BLUR BASE (NSVisualEffectView) ---
        let effect_view: id = msg_send![class!(NSVisualEffectView), alloc]; // Allocate native blur view
        let effect_view: id = msg_send![effect_view, initWithFrame: bounds]; // Size blur view to full window
        let _: () = msg_send![effect_view, setAutoresizingMask: 18_usize]; // Auto-stretch width & height on resize (2 + 16)

        let appearance_name: id = msg_send![ // Build Obj-C string for appearance theme
            class!(NSString), // Target NSString class
            stringWithUTF8String: b"NSAppearanceNameVibrantDark\0".as_ptr() // Dark tint (or VibrantLight for bright glass)
        ]; // End NSString call
        let appearance: id = // Prepare NSAppearance handle
            msg_send![class!(NSAppearance), appearanceNamed: appearance_name]; // Look up the named macOS appearance
        if appearance != nil { // Apply appearance only if found
            let _: () = msg_send![effect_view, setAppearance: appearance]; // Force dark vibrancy (remove line to follow OS)
        } // End appearance check

        let _: () = msg_send![effect_view, setMaterial: 13_isize]; // Blur style: 13 = HUDWindow (light), 17 = FullScreenUI (heavy)
        let _: () = msg_send![effect_view, setBlendingMode: 0_isize]; // 0 = blur everything behind the window
        let _: () = msg_send![effect_view, setState: 1_isize]; // 1 = keep blur active even when unfocused
        let _: () = msg_send![effect_view, setEmphasized: NO]; // NO = softer blur; YES = slightly stronger contrast
        let _: () = msg_send![effect_view, setAlphaValue: 1.0_f64]; // MUST stay 1.0 or macOS disables the blur

        let mask_img = make_pill_mask_image(bounds.size); // Create rounded-pill alpha mask image
        if mask_img != nil { // Apply mask if created successfully
            let _: () = msg_send![effect_view, setMaskImage: mask_img]; // Clip blur strictly to pill shape
            let _: () = msg_send![mask_img, release]; // Free temporary mask image memory
        } // End mask check

        let _: () = msg_send![ // Insert blur view into the window
            content_view, // Parent root view
            addSubview: effect_view // Add the blur view as a child
            positioned: -1_isize // -1 = place behind the webview
            relativeTo: nil // Relative to entire view hierarchy
        ]; // End addSubview
        PILL_VIBRANCY_VIEW.store(effect_view as usize, Ordering::SeqCst); // Save pointer for resize sync

        // --- 2. GLASS OVERLAY CONTAINER (NSView + CALayer) ---
        let glass_view: id = msg_send![class!(NSView), alloc]; // Allocate overlay container for sheen/bevel/rim
        let glass_view: id = msg_send![glass_view, initWithFrame: bounds]; // Match full window frame
        let _: () = msg_send![glass_view, setAutoresizingMask: 18_usize]; // Auto-stretch width & height on resize
        let _: () = msg_send![glass_view, setWantsLayer: YES]; // Enable CoreAnimation layer backing

        let glass_layer: id = msg_send![glass_view, layer]; // Fetch backing CALayer
        if glass_layer != nil { // Proceed only if layer exists
            let _: () = msg_send![glass_layer, setCornerRadius: radius]; // Match child clip radius to pill corners
            let _: () = msg_send![glass_layer, setMasksToBounds: YES]; // Crop overflow outside corner radius

            // --- 2a. DIAGONAL GLASS SHEEN (steeper falloff = glossier, not milky) ---
            let grad_layer: id = msg_send![class!(CAGradientLayer), layer]; // Create sheen gradient
            let _: () = msg_send![grad_layer, setFrame: bounds]; // Cover full pill
            let c0 = make_srgb_cgcolor(1.0, 1.0, 1.0, 0.18); // Top-left gloss (18% white)
            let c1 = make_srgb_cgcolor(1.0, 1.0, 1.0, 0.05); // Mid gloss drops quickly (5% white)
            let c2 = make_srgb_cgcolor(0.92, 0.95, 1.0, 0.0); // Bottom-right clears out completely
            let colors_arr: id = msg_send![
                class!(NSArray),
                arrayWithObjects: [c0, c1, c2].as_ptr()
                count: 3_usize
            ];
            let locs = make_nsnumber_array(&[0.0, 0.42, 1.0]); // Keep sheen tight in upper-left
            let _: () = msg_send![grad_layer, setColors: colors_arr];
            let _: () = msg_send![grad_layer, setLocations: locs];
            let _: () = msg_send![grad_layer, setStartPoint: NSPoint::new(0.05, 1.0)]; // Start top-left
            let _: () = msg_send![grad_layer, setEndPoint: NSPoint::new(0.95, 0.0)]; // End bottom-right

            let screen_mode: id = msg_send![
                class!(NSString),
                stringWithUTF8String: b"screenBlendMode\0".as_ptr()
            ];
            let _: () = msg_send![grad_layer, setCompositingFilter: screen_mode];

            let _: () = msg_send![glass_layer, addSublayer: grad_layer];
            PILL_TINT_LAYER.store(grad_layer as usize, Ordering::SeqCst);

            // --- 2b. CURVED BEVEL (C2-smooth cubic fade, zero crease) ---
            let bevel_layer: id = msg_send![class!(CAGradientLayer), layer]; // Create vertical depth fade
            let _: () = msg_send![bevel_layer, setFrame: bounds]; // Cover full pill area
            let bevel_scale: f64 = msg_send![ns_win, backingScaleFactor]; // Read display scale (2.0 on Retina)
            let _: () = msg_send![bevel_layer, setContentsScale: bevel_scale.max(1.0)]; // Keep gradient crisp

            let steps: usize = 24; // 25 evenly spaced stops kill slope kinks
            let mut bevel_colors_vec: Vec<id> = Vec::with_capacity(steps + 1); // Collect CGColor stops
            let mut bevel_locs_vec: Vec<f64> = Vec::with_capacity(steps + 1); // Collect 0.0..1.0 positions

            for i in 0..=steps { // Sample evenly from top (0.0) to bottom (1.0)
                let p = i as f64 / steps as f64; // Normalized vertical position
                let s = 1.0 - 2.0 * p; // +1.0 at top, 0.0 at center, -1.0 at bottom
                let curve = s.powi(3); // Cubic curve: slope & curvature vanish at center
                let color = if curve >= 0.0 { // Upper half: white highlight
                    make_srgb_cgcolor(1.0, 1.0, 1.0, curve * 0.08) // Top peak = 8% white
                } else { // Lower half: black shadow
                    make_srgb_cgcolor(0.0, 0.0, 0.0, (-curve) * 0.12) // Bottom peak = 22% black
                };
                bevel_colors_vec.push(color); // Store stop color
                bevel_locs_vec.push(p); // Store stop position
            }

            let bevel_colors: id = msg_send![ // Wrap stops in NSArray
                class!(NSArray),
                arrayWithObjects: bevel_colors_vec.as_ptr()
                count: bevel_colors_vec.len()
            ];
            let bevel_locs = make_nsnumber_array(&bevel_locs_vec); // Wrap positions in NSArray
            let _: () = msg_send![bevel_layer, setColors: bevel_colors]; // Assign smooth bevel colors
            let _: () = msg_send![bevel_layer, setLocations: bevel_locs]; // Assign smooth stop positions
            let _: () = msg_send![bevel_layer, setStartPoint: NSPoint::new(0.5, 1.0)]; // Start at top center
            let _: () = msg_send![bevel_layer, setEndPoint: NSPoint::new(0.5, 0.0)]; // End at bottom center
            let _: () = msg_send![glass_layer, addSublayer: bevel_layer]; // Add bevel layer to glass container
            PILL_BEVEL_LAYER.store(bevel_layer as usize, Ordering::SeqCst); // Save pointer for resize sync

            // --- 2c. CORNER-FOCUSED SPECULAR RIM (bright corners, dark center) ---
            let rim_grad: id = msg_send![class!(CAGradientLayer), layer];
            let _: () = msg_send![rim_grad, setFrame: bounds];
            let _: () = msg_send![rim_grad, setOpacity: 0.78_f32]; // Crisp overall edge presence

            let r0 = make_srgb_cgcolor(1.0, 1.0, 1.0, 0.65); // Top-left catch light
            let r1 = make_srgb_cgcolor(1.0, 1.0, 1.0, 0.10); // Drops fast before flat top center
            let r2 = make_srgb_cgcolor(0.0, 0.0, 0.0, 0.20); // Dark dip in opposite diagonal for depth
            let r3 = make_srgb_cgcolor(1.0, 1.0, 1.0, 0.10); // Gentle lead-in to bounce light
            let r4 = make_srgb_cgcolor(1.0, 1.0, 1.0, 0.45); // Bottom-right bounce light
            let rim_colors: id = msg_send![
                class!(NSArray),
                arrayWithObjects: [r0, r1, r2, r3, r4].as_ptr()
                count: 5_usize
            ];
            let rim_locs = make_nsnumber_array(&[0.0, 0.24, 0.50, 0.76, 1.0]); // Keep flat edges quiet
            let _: () = msg_send![rim_grad, setColors: rim_colors];
            let _: () = msg_send![rim_grad, setLocations: rim_locs];
            let _: () = msg_send![rim_grad, setStartPoint: NSPoint::new(0.0, 1.0)]; // True top-left corner
            let _: () = msg_send![rim_grad, setEndPoint: NSPoint::new(1.0, 0.0)]; // True bottom-right corner

            let rim_mask: id = msg_send![class!(CAShapeLayer), layer];
            let clear_cg = make_srgb_cgcolor(0.0, 0.0, 0.0, 0.0);
            let white_cg = make_srgb_cgcolor(1.0, 1.0, 1.0, 1.0);
            let _: () = msg_send![rim_mask, setFillColor: clear_cg];
            let _: () = msg_send![rim_mask, setStrokeColor: white_cg];
            let _: () = msg_send![rim_mask, setLineWidth: 0.4_f64]; // Crisp hairline without chalkiness
            update_rim_mask_path(rim_mask, bounds);

            let _: () = msg_send![rim_grad, setMask: rim_mask];
            let _: () = msg_send![glass_layer, addSublayer: rim_grad];

            PILL_RIM_GRAD_LAYER.store(rim_grad as usize, Ordering::SeqCst);
            PILL_RIM_MASK_LAYER.store(rim_mask as usize, Ordering::SeqCst);
        } // End glass_layer check

        let _: () = msg_send![ // Insert glass overlay above the blur view
            content_view, // Parent root view
            addSubview: glass_view // Add glass overlay as a child
            positioned: 1_isize // 1 = place directly above relativeTo view
            relativeTo: effect_view // Stack on top of blur, still under webview
        ]; // End addSubview
        PILL_GLASS_VIEW.store(glass_view as usize, Ordering::SeqCst); // Save glass view pointer for resize sync
    } // End unsafe block
} // End apply_pill_vibrancy

#[tauri::command]
fn start_native_resize(
    app: AppHandle,
    window: tauri::WebviewWindow,
    direction: String,
    resize_state: State<'_, NativeResizeState>,
) -> Result<(), String> {
    #[cfg(target_os = "macos")]
    {
        if resize_state.active.swap(true, Ordering::SeqCst) {
            return Ok(());
        }

        let active_flag = Arc::clone(&resize_state.active);
        let (min_w, min_h) = get_window_min_size(app.clone());

        let Ok(ns_win_ptr) = window.ns_window() else {
            active_flag.store(false, Ordering::SeqCst);
            return Err("ns_window unavailable".into());
        };
        let ns_win_usize = ns_win_ptr as usize;

        let (start_mouse_x, start_mouse_y, start_frame) = unsafe {
            use cocoa::appkit::NSEvent;
            use cocoa::base::{id, nil};
            use cocoa::foundation::{NSPoint, NSRect};
            use objc::{msg_send, sel, sel_impl};

            let ns_win = ns_win_usize as id;
            let mouse: NSPoint = NSEvent::mouseLocation(nil);
            let frame: NSRect = msg_send![ns_win, frame];
            (mouse.x, mouse.y, frame)
        };

        let right_edge = start_frame.origin.x + start_frame.size.width;
        let top_edge = start_frame.origin.y + start_frame.size.height;

        let wv = window.clone();
        thread::spawn(move || {
            use cocoa::appkit::NSEvent;
            use cocoa::base::{id, nil, NO, YES};
            use cocoa::foundation::{NSPoint, NSRect, NSSize};
            use objc::{class, msg_send, sel, sel_impl};

            let mut last_x = start_frame.origin.x;
            let mut last_y = start_frame.origin.y;
            let mut last_w = start_frame.size.width;
            let mut last_h = start_frame.size.height;

            loop {
                let buttons: usize = unsafe { msg_send![class!(NSEvent), pressedMouseButtons] };
                if (buttons & 1) == 0 || !active_flag.load(Ordering::Relaxed) {
                    break;
                }

                let mouse: NSPoint = unsafe { NSEvent::mouseLocation(nil) };
                let dx = mouse.x - start_mouse_x;
                let dy = mouse.y - start_mouse_y;

                let mut next_x = start_frame.origin.x;
                let mut next_y = start_frame.origin.y;
                let mut next_w = start_frame.size.width;
                let mut next_h = start_frame.size.height;

                if direction.contains("East") {
                    next_w = (start_frame.size.width + dx).max(min_w).round();
                } else if direction.contains("West") {
                    next_w = (start_frame.size.width - dx).max(min_w).round();
                    next_x = (right_edge - next_w).round();
                }

                if direction.contains("North") {
                    next_h = (start_frame.size.height + dy).max(min_h).round();
                } else if direction.contains("South") {
                    next_h = (start_frame.size.height - dy).max(min_h).round();
                    next_y = (top_edge - next_h).round();
                }

                if (next_x - last_x).abs() >= 0.5
                    || (next_y - last_y).abs() >= 0.5
                    || (next_w - last_w).abs() >= 0.5
                    || (next_h - last_h).abs() >= 0.5
                {
                    last_x = next_x;
                    last_y = next_y;
                    last_w = next_w;
                    last_h = next_h;

                    let _ = wv.run_on_main_thread(move || unsafe {
                        let ns_win = ns_win_usize as id;
                        if ns_win == nil {
                            return;
                        }

                        let ca_tx = class!(CATransaction);
                        let _: () = msg_send![ca_tx, begin];
                        let _: () = msg_send![ca_tx, setDisableActions: YES];

                        let new_frame =
                            NSRect::new(NSPoint::new(next_x, next_y), NSSize::new(next_w, next_h));
                        let _: () = msg_send![ns_win, setFrame: new_frame display: YES animate: NO];
                        sync_pill_layers_for_ns_window(ns_win);

                        let _: () = msg_send![ca_tx, commit];
                    });
                }

                thread::sleep(Duration::from_millis(8));
            }

            active_flag.store(false, Ordering::SeqCst);
            let _ = wv.emit("native-resize-ended", true);
        });
    }
    Ok(())
}

#[cfg(target_os = "macos")]
fn spawn_hover_watcher(app: AppHandle) {
    thread::spawn(move || {
        use cocoa::appkit::NSEvent;
        use cocoa::base::{id, nil};
        use cocoa::foundation::{NSPoint, NSRect};
        use objc::{msg_send, sel, sel_impl};

        let mut was_inside = false;
        loop {
            thread::sleep(Duration::from_millis(50));

            let Some(window) = app.get_webview_window("main") else {
                continue;
            };

            if let Some(rs) = app.try_state::<NativeResizeState>() {
                if rs.active.load(Ordering::Relaxed) {
                    if was_inside {
                        was_inside = false;
                        let _ =
                            window.eval("window.__setPillHover && window.__setPillHover(false);");
                        let _ = app.emit("pill-hover", false);
                    }
                    continue;
                }
            }

            let Ok(ns_win_ptr) = window.ns_window() else {
                continue;
            };

            let inside = unsafe {
                let ns_win = ns_win_ptr as id;
                if ns_win == nil {
                    continue;
                }
                let mouse: NSPoint = NSEvent::mouseLocation(nil);
                let frame: NSRect = msg_send![ns_win, frame];

                let rel_x = mouse.x - frame.origin.x;
                let rel_y = mouse.y - frame.origin.y;
                let w = frame.size.width;
                let h = frame.size.height;

                rel_x >= w * 0.20
                    && rel_x <= w * 0.80
                    && rel_y >= h * 0.12
                    && rel_y <= h * 0.88
            };

            if inside != was_inside {
                was_inside = inside;
                let _ = window.eval(&format!(
                    "window.__setPillHover && window.__setPillHover({});",
                    inside
                ));
                let _ = app.emit("pill-hover", inside);
            }
        }
    });
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let mut builder = tauri::Builder::default();

    #[cfg(target_os = "macos")]
    {
        builder = builder.plugin(tauri_nspanel::init());
    }

    builder
        .manage(AudioTapState::default())
        .manage(MediaPollState::default())
        .manage(NativeResizeState::default())
        .setup(|app| {
            #[cfg(target_os = "macos")]
            app.set_activation_policy(tauri::ActivationPolicy::Accessory);

            app.on_menu_event(move |app, event| {
                match event.id().as_ref() {
                    "layer_float" => {
                        if let Some(win) = app.get_webview_window("main") {
                            let _ = win.set_always_on_bottom(false);
                            let _ = win.set_always_on_top(true);
                            let _ = app.emit("widget-layer-changed", "float");
                        }
                    }
                    "layer_normal" => {
                        if let Some(win) = app.get_webview_window("main") {
                            let _ = win.set_always_on_top(false);
                            let _ = win.set_always_on_bottom(false);
                            let _ = app.emit("widget-layer-changed", "normal");
                        }
                    }
                    "layer_desktop" => {
                        if let Some(win) = app.get_webview_window("main") {
                            let _ = win.set_always_on_top(false);
                            let _ = win.set_always_on_bottom(true);
                            let _ = app.emit("widget-layer-changed", "desktop");
                        }
                    }
                    "quit" => {
                        if let Some(state) = app.try_state::<AudioTapState>() {
                            let _ = stop_child(&state);
                        }
                        kill_orphan_audio_taps();
                        app.exit(0);
                    }
                    _ => {}
                }
            });

            if let Some(window) = app.get_webview_window("main") {
                let _ = window.set_shadow(false);

                #[cfg(target_os = "macos")]
                {
                    if let Ok(panel) = window.to_panel::<AtmosPanel>() {
                        panel.set_accepts_mouse_moved_events(true);

                        let style = NSWindowStyleMask::from_bits_truncate(
                            (1 << 7) | (1 << 3) | (1 << 15),
                        );
                        panel.set_style_mask(style);
                    }

                    apply_pill_vibrancy(&window);
                }
            }

            let poll_state = app.state::<MediaPollState>();
            start_now_playing_poller(app.handle().clone(), &poll_state);

            #[cfg(target_os = "macos")]
            {
                spawn_hover_watcher(app.handle().clone());
            }

            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            get_now_playing,
            media_control,
            start_system_audio_tap,
            stop_system_audio_tap,
            set_widget_layer,
            get_window_min_size,
            start_native_resize,
            show_context_menu,
            quit_app
        ])
        .on_window_event(|window, event| match event {
            tauri::WindowEvent::Resized(_) => {
                #[cfg(target_os = "macos")]
                if let Some(wv) = window.app_handle().get_webview_window(window.label()) {
                    sync_pill_vibrancy(&wv);
                }
            }
            tauri::WindowEvent::Destroyed => {
                #[cfg(target_os = "macos")]
                {
                    PILL_VIBRANCY_VIEW.store(0, Ordering::SeqCst);
                    PILL_GLASS_VIEW.store(0, Ordering::SeqCst);
                    PILL_TINT_LAYER.store(0, Ordering::SeqCst);
                    PILL_BEVEL_LAYER.store(0, Ordering::SeqCst);
                    PILL_RIM_GRAD_LAYER.store(0, Ordering::SeqCst);
                    PILL_RIM_MASK_LAYER.store(0, Ordering::SeqCst);
                }

                if let Some(state) = window.app_handle().try_state::<AudioTapState>() {
                    let _ = stop_child(&state);
                }
                kill_orphan_audio_taps();

                if let Some(poll) = window.app_handle().try_state::<MediaPollState>() {
                    poll.running.store(false, Ordering::SeqCst);
                }
                if let Some(rs) = window.app_handle().try_state::<NativeResizeState>() {
                    rs.active.store(false, Ordering::SeqCst);
                }
            }
            _ => {}
        })
        .run(tauri::generate_context!())
        .expect("error while running tauri application");
}
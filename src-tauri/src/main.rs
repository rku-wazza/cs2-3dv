#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

use tauri::{Listener, Manager, WebviewUrl, WebviewWindowBuilder};

// ------------------------------------------------------------- parse jobs ---
// Native parsing replaces the in-webview WASM worker: the demo file is read
// directly from disk inside a background OS thread (the frontend passes a
// PATH, never the bytes — a 226 MB raw-IPC body freezes the GTK main thread
// and the window shows "Not Responding"). Measured ~6x faster than the WASM
// path (~16 s vs ~97 s for a 226 MB demo). Progress is written into a small
// registry that the frontend polls, so the existing progress UI keeps working.

use std::collections::HashMap;
use std::sync::atomic::{AtomicBool, AtomicU32, Ordering};
use std::sync::mpsc::{Receiver, Sender};
use std::sync::{Arc, Mutex, OnceLock};

struct SplitParseResult {
    summary: Vec<u8>,
    rounds: Vec<Vec<u8>>,
}

struct ParseJob {
    stage: u32,
    tick: u32,
    total: u32,
    done: bool,
    // Cancellation: parse_cancel drops the sender, which makes parse_summary_wait's
    // recv return Disconnected, and sets the flag the parse thread checks.
    rx: Option<Receiver<Result<SplitParseResult, String>>>,
    _tx: Option<Sender<Result<SplitParseResult, String>>>,
    cancel_flag: Option<Arc<AtomicBool>>,
}

fn parse_jobs() -> &'static Mutex<HashMap<u32, ParseJob>> {
    static JOBS: OnceLock<Mutex<HashMap<u32, ParseJob>>> = OnceLock::new();
    JOBS.get_or_init(|| Mutex::new(HashMap::new()))
}

static NEXT_JOB: AtomicU32 = AtomicU32::new(0);

// In-memory fallback: only when split disk cache writes fail. Max 1-2 recent splits.
struct FallbackSplit {
    cache_key: String,
    rounds: Vec<Vec<u8>>,
}

fn fallback_splits() -> &'static Mutex<Vec<FallbackSplit>> {
    static FALLBACK: OnceLock<Mutex<Vec<FallbackSplit>>> = OnceLock::new();
    FALLBACK.get_or_init(|| Mutex::new(Vec::new()))
}

fn fallback_store(cache_key: String, rounds: Vec<Vec<u8>>) {
    let mut m = fallback_splits().lock().unwrap();
    m.retain(|e| e.cache_key != cache_key);
    m.push(FallbackSplit { cache_key, rounds });
    while m.len() > 2 {
        m.remove(0);
    }
}

fn fallback_get_round(cache_key: &str, round_index: usize) -> Option<Vec<u8>> {
    let m = fallback_splits().lock().unwrap();
    let entry = m.iter().find(|e| e.cache_key == cache_key)?;
    entry.rounds.get(round_index).cloned()
}

/// Native file picker (GTK dialog). Returns the metadata the frontend needs:
/// absolute path + size + modified time (ms since epoch) for the cache key.
#[tauri::command]
fn pick_demo_file() -> Option<serde_json::Value> {
    let Some(file) = rfd::FileDialog::new()
        .add_filter("CS2 demo", &["dem"])
        .set_title("Open CS2 demo")
        .pick_file()
    else {
        return None;
    };
    let path = file.to_string_lossy().to_string();
    let (size, modified_ms) = match std::fs::metadata(&file) {
        Ok(md) => (
            md.len(),
            md.modified()
                .ok()
                .and_then(|m| m.duration_since(std::time::UNIX_EPOCH).ok())
                .map(|d| d.as_millis() as u64)
                .unwrap_or(0),
        ),
        Err(_) => (0, 0),
    };
    Some(serde_json::json!({ "path": path, "size": size, "modifiedMs": modified_ms }))
}

/// Content-addressed cache key: sha256 of the demo file bytes. Re-downloads,
/// copies and moves of the same demo then share one cache entry — the old
/// name|size|mtime key missed whenever the file's timestamp changed, forcing
/// a full re-parse. Runs off the main thread (async).
#[tauri::command]
async fn demo_cache_key(path: String) -> Result<String, String> {
    tauri::async_runtime::spawn_blocking(move || {
        use sha2::{Digest, Sha256};
        use std::io::Read;
        let mut file = std::fs::File::open(&path).map_err(|e| format!("{}: {}", path, e))?;
        let mut hasher = Sha256::new();
        let mut buf = [0u8; 256 * 1024];
        loop {
            let n = file.read(&mut buf).map_err(|e| e.to_string())?;
            if n == 0 {
                break;
            }
            hasher.update(&buf[..n]);
        }
        let digest = hasher.finalize();
        let mut hex = String::with_capacity(digest.len() * 2);
        for b in digest {
            hex.push_str(&format!("{:02x}", b));
        }
        // v2: the parser now records weapon inspect events (m_bInspectPending
        // edges) — old cached parses lack them, so every key changed.
        // v3: motion frames now carry viewPunch (m_pCameraServices.
        // m_vecCsViewPunchAngle) + air (m_fFlags bit 0) for the 1:1 POV camera.
        // v4: rounds now carry propBreaks (breakable prop destruction events).
        // v5: rounds also carry knifeAttacks (knife swing presses for the
        // viewmodel); v4 caches lack them.
        // v6: propBreaks now also come from mid-round deletions of breakable
        // entities in the entity stream (GOTV demos whose build fires
        // neither break_* events nor entity_killed); v5 caches lack them.
        // v7: revamped aim sampling (0.001 deg rounding, tick-end timing,
        // aimPunch) + viewPunch decay to 0 by punch age; v6 caches keep the
        // frozen stale recoil angle between shots and the old 0.1 deg rounding.
        Ok(format!("demo-sha256-v7|{}", hex))
    })
    .await
    .map_err(|e| e.to_string())?
}

/// File metadata for a dropped-path load (cache key + diagnostics).
#[tauri::command]
fn demo_file_info(path: String) -> Option<serde_json::Value> {
    let md = std::fs::metadata(&path).ok()?;
    let size = md.len();
    let modified_ms = md
        .modified()
        .ok()
        .and_then(|m| m.duration_since(std::time::UNIX_EPOCH).ok())
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0);
    Some(serde_json::json!({ "path": path, "size": size, "modifiedMs": modified_ms }))
}

/// Starts a native parse job for a demo file on disk. The file is read inside
/// the worker thread so the GTK main loop never blocks.
#[tauri::command]
fn parse_demo_path(path: String, cache_key: String) -> Result<u32, String> {
    if !path.to_ascii_lowercase().ends_with(".dem") {
        return Err("Not a .dem file".into());
    }
    let job = NEXT_JOB.fetch_add(1, Ordering::Relaxed) + 1;
    log_line(&format!("native parse: job {} path={}", job, path));
    let (tx, rx) = std::sync::mpsc::channel();
    let cancel_flag = Arc::new(AtomicBool::new(false));
    let job_flag = cancel_flag.clone();
    parse_jobs().lock().unwrap().insert(
        job,
        ParseJob { stage: 0, tick: 0, total: 0, done: false, rx: Some(rx), _tx: Some(tx), cancel_flag: Some(cancel_flag) },
    );
    let registry = parse_jobs();
    std::thread::spawn(move || {
        log_line(&format!("native parse: job {} thread started", job));
        let bytes = match std::fs::read(&path) {
            Ok(b) => b,
            Err(e) => {
                let mut m = registry.lock().unwrap();
                if let Some(j) = m.get_mut(&job) {
                    j.done = true;
                    if let Some(tx) = j._tx.take() {
                        let _ = tx.send(Err(format!("Could not read demo file: {e}")));
                    }
                }
                return;
            }
        };
        log_line(&format!("native parse: job {} file read ({} bytes)", job, bytes.len()));
        let started = std::time::Instant::now();
        let result = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
            cs2_demo_parser::parse_replay_split(&bytes, 30, move |stage, tick, total| {
                if job_flag.load(Ordering::Relaxed) {
                    panic!("parse cancelled");
                }
                if let Ok(mut m) = registry.lock() {
                    if let Some(j) = m.get_mut(&job) {
                        j.stage = stage;
                        j.tick = tick;
                        j.total = total;
                    }
                }
            })
        }));
        let result = match result {
            Ok(r) => r,
            Err(_) => Err("parse cancelled".to_string()),
        };
        match &result {
            Ok(split) => log_line(&format!("native parse: job {} finished in {:.1}s (summary {} bytes, {} rounds, voice {} bytes)", job, started.elapsed().as_secs_f32(), split.summary.len(), split.rounds.len(), split.voice.len())),
            Err(e) => log_line(&format!("native parse: job {} FAILED: {}", job, e)),
        }
        let send_result = match result {
            Ok(split) => {
                if let Err(e) = write_demo_cache(&cache_key, &split.summary, &split.rounds, &split.voice) {
                    log_line(&format!("cache: write failed for {}: {}", cache_key, e));
                    fallback_store(cache_key.clone(), split.rounds.clone());
                }
                Ok(SplitParseResult { summary: split.summary, rounds: split.rounds })
            }
            Err(e) => Err(e),
        };
        if let Ok(mut m) = registry.lock() {
            if let Some(j) = m.get_mut(&job) {
                j.done = true;
                if let Some(tx) = j._tx.take() {
                    let _ = tx.send(send_result);
                }
            }
        }
    });
    Ok(job)
}

#[tauri::command]
fn parse_progress(job: u32) -> (u32, u32, u32, bool) {
    let m = parse_jobs().lock().unwrap();
    match m.get(&job) {
        Some(j) => (j.stage, j.tick, j.total, j.done),
        None => (3, 0, 0, true),
    }
}

#[tauri::command]
fn parse_cancel(job: u32) -> bool {
    if let Ok(mut m) = parse_jobs().lock() {
        if let Some(j) = m.get_mut(&job) {
            // Drop the sender: parse_wait's recv returns Disconnected.
            // Also set the flag so the parse thread aborts promptly.
            j._tx = None;
            if let Some(f) = &j.cancel_flag {
                f.store(true, Ordering::Relaxed);
            }
            return true;
        }
    }
    false
}

#[tauri::command]
async fn parse_wait(job: u32) -> Result<tauri::ipc::Response, String> {
    tauri::async_runtime::spawn_blocking(move || {
        // CRITICAL: never block while holding the registry mutex — it is also
        // locked by parse_progress, which runs on every poll tick.
        let rx = {
            let mut m = parse_jobs().lock().unwrap();
            match m.get_mut(&job) {
                Some(j) => j.rx.take(),
                None => return Err("unknown job id".to_string()),
            }
        };
        let Some(rx) = rx else {
            return Err("parse_wait already called for this job".to_string());
        };
        loop {
            match rx.recv_timeout(std::time::Duration::from_millis(200)) {
                Ok(result) => {
                    let split = result?;
                    log_line(&format!("native parse: job {} done, serving summary ({} bytes)", job, split.summary.len()));
                    if let Ok(mut m) = parse_jobs().lock() {
                        m.remove(&job);
                    }
                    return Ok(tauri::ipc::Response::new(split.summary));
                }
                Err(std::sync::mpsc::RecvTimeoutError::Timeout) => continue,
                Err(_) => return Err("Demo loading cancelled".into()),
            }
        }
    })
    .await
    .map_err(|e| format!("{e}"))?
}


// ---------------------------------------------------------------- run log ---
// Every launch appends a diagnostic section to this file so we can see what
// the app and its GStreamer audio stack did (and what failed) afterwards.

fn run_log_path() -> Option<std::path::PathBuf> {
    if std::env::var("APPDIR").is_err() {
        // Only log the packaged AppImage runs, not plain `cargo` runs.
        return None;
    }
    let base = std::env::var("XDG_STATE_HOME")
        .map(std::path::PathBuf::from)
        .ok()
        .filter(|p| p.is_absolute())
        .or_else(|| {
            std::env::var("HOME")
                .ok()
                .map(|h| std::path::PathBuf::from(h).join(".local/state"))
        })?;
    Some(base.join("cs2-demo-viewer"))
}

fn log_line(text: &str) {
    let Some(dir) = run_log_path() else { return };
    let _ = std::fs::create_dir_all(&dir);
    let stamped = format!("{} | {}\n", iso_now(), text);
    let _ = std::fs::OpenOptions::new()
        .create(true)
        .append(true)
        .open(dir.join("run.log"))
        .and_then(|mut f| std::io::Write::write_all(&mut f, stamped.as_bytes()));
}

/// Days-since-civil conversion (Howard Hinnant's algorithm) so we can emit a
/// human-readable UTC timestamp without adding a date crate.
fn iso_now() -> String {
    let secs = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0);
    let days = secs / 86_400;
    let z = days as i64 + 719_468;
    let era = z.div_euclid(146_097);
    let doe = z - era * 146_097;
    let yoe = (doe - doe / 1460 + doe / 36524 - doe / 146_096) / 365;
    let y = yoe + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = doy - (153 * mp + 2) / 5 + 1;
    let m = if mp < 10 { mp + 3 } else { mp - 9 };
    let y = if m <= 2 { y + 1 } else { y };
    let rem = secs % 86_400;
    format!(
        "{:04}-{:02}-{:02} {:02}:{:02}:{:02} UTC",
        y, m, d, rem / 3600, (rem % 3600) / 60, rem % 60
    )
}

#[cfg(target_os = "linux")]
fn capture_stderr_into_run_log() {
    use std::os::unix::io::AsRawFd;
    let Some(dir) = run_log_path() else { return };
    let _ = std::fs::create_dir_all(&dir);
    let file = dir.join("run.log");
    if let Ok(f) = std::fs::OpenOptions::new().create(true).append(true).open(&file) {
        unsafe {
            libc::dup2(f.as_raw_fd(), libc::STDERR_FILENO);
        }
    }
}

// ---------------------------------------------------------------- parse cache ---
// The parsed replay (MessagePack bytes + voice blob) is cached on disk keyed by
// # the demo file's identity so re-opening the same demo skips parsing entirely.
// Payloads travel as raw bytes both ways ([u32 key_len][key][blob]) to avoid
// # serializing megabytes as JSON number arrays.

fn cache_dir() -> Option<std::path::PathBuf> {
    let base = std::env::var("XDG_STATE_HOME")
        .map(std::path::PathBuf::from)
        .ok()
        .filter(|p| p.is_absolute())
        .or_else(|| {
            std::env::var("HOME")
                .ok()
                .map(|h| std::path::PathBuf::from(h).join(".local/state"))
        })?;
    Some(base.join("cs2-demo-viewer").join("cache"))
}

/// FNV-1a 64-bit of the cache key, hex — used as the on-disk filename so
/// arbitrary key characters (file names) never touch the filesystem.
fn cache_key_id(key: &str) -> String {
    let mut hash: u64 = 0xcbf29ce484222325;
    for b in key.as_bytes() {
        hash ^= *b as u64;
        hash = hash.wrapping_mul(0x100000001b3);
    }
    format!("{hash:016x}")
}

/// Payload layout from the frontend: [u32 key_len LE][key utf8][blob...].
fn split_cache_payload(bytes: &[u8]) -> Option<(String, &[u8])> {
    if bytes.len() < 4 {
        return None;
    }
    let key_len = u32::from_le_bytes(bytes[0..4].try_into().ok()?) as usize;
    if bytes.len() < 4 + key_len {
        return None;
    }
    let key = String::from_utf8(bytes[4..4 + key_len].to_vec()).ok()?;
    Some((key, &bytes[4 + key_len..]))
}

fn demo_cache_dir(key: &str) -> Option<std::path::PathBuf> {
    Some(cache_dir()?.join("demos").join(cache_key_id(key)))
}

fn write_demo_cache(key: &str, summary: &[u8], rounds: &[Vec<u8>], voice: &[u8]) -> Result<(), String> {
    let dir = demo_cache_dir(key).ok_or("No cache dir")?;
    let tmp = dir.with_extension("tmp");
    let _ = std::fs::remove_dir_all(&tmp);
    std::fs::create_dir_all(&tmp).map_err(|e| format!("{e}"))?;
    std::fs::write(tmp.join("summary.msgpack"), summary).map_err(|e| format!("{e}"))?;
    for (i, round) in rounds.iter().enumerate() {
        std::fs::write(tmp.join(format!("round-{}.msgpack", i)), round).map_err(|e| format!("{e}"))?;
    }
    if !voice.is_empty() {
        std::fs::write(tmp.join("voice.bin"), voice).map_err(|e| format!("{e}"))?;
    }
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::rename(&tmp, &dir).map_err(|e| format!("{e}"))?;
    log_line(&format!("cache: WROTE {} (summary {} bytes, {} rounds, voice {} bytes)", key, summary.len(), rounds.len(), voice.len()));
    Ok(())
}

// ASYNC on purpose: a sync command's raw response can be delivered on
// the GTK main thread and never reach the webview for large payloads.
// The key is cloned out of the request first (async commands may not
// hold references across awaits).
#[tauri::command]
async fn cache_read_summary(key: String) -> Result<tauri::ipc::Response, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let Some(dir) = demo_cache_dir(&key) else {
            return tauri::ipc::Response::new(Vec::new());
        };
        match std::fs::read(dir.join("summary.msgpack")) {
            Ok(bytes) => {
                log_line(&format!("cache: HIT summary {} ({} bytes)", key, bytes.len()));
                tauri::ipc::Response::new(bytes)
            }
            Err(_) => {
                log_line(&format!("cache: MISS summary {}", key));
                tauri::ipc::Response::new(Vec::new())
            }
        }
    })
    .await
    .map_err(|e| format!("{e}"))
}

#[tauri::command]
async fn cache_read_round(key: String, round_index: u32) -> Result<tauri::ipc::Response, String> {
    tauri::async_runtime::spawn_blocking(move || {
        if let Some(dir) = demo_cache_dir(&key) {
            if let Ok(bytes) = std::fs::read(dir.join(format!("round-{}.msgpack", round_index))) {
                return tauri::ipc::Response::new(bytes);
            }
        }
        if let Some(bytes) = fallback_get_round(&key, round_index as usize) {
            return tauri::ipc::Response::new(bytes);
        }
        tauri::ipc::Response::new(Vec::new())
    })
    .await
    .map_err(|e| format!("{e}"))
}

#[tauri::command]
fn audio_log(line: String) {
    log_line(&format!("audio: {}", line));
}
// ---------------------------------------------------------------- run log ---

#[cfg(target_os = "linux")]
#[link(name = "gdk-3")]
unsafe extern "C" {
    fn gdk_wayland_window_set_application_id(
        window: *mut gtk::gdk::ffi::GdkWindow,
        application_id: *const std::ffi::c_char,
    );
}

#[cfg(target_os = "linux")]
/// Gear Lever's integrated desktop file is named like
/// `cs2_demo_viewer.appimage_0.desktop` — KWin matches the Alt+Tab icon by
/// Wayland app_id == desktop-file basename, so the id must be that exact
/// name, not the bare app name. Probe the local applications directory for
/// the file Gear Lever actually created; fall back to the bare name.
fn detect_wayland_app_id() -> String {
    let mut best: Option<(bool, String)> = None;
    if let Ok(dir) = std::fs::read_dir(format!("{}/.local/share/applications", std::env::var("HOME").unwrap_or_default())) {
        for entry in dir.flatten() {
            let name = entry.file_name().to_string_lossy().to_string();
            if !(name.starts_with("cs2_demo_viewer") && name.ends_with(".desktop")) {
                continue;
            }
            let stem = name.trim_end_matches(".desktop").to_string();
            let exact = stem == "cs2_demo_viewer";
            let better = match &best {
                None => true,
                Some((best_exact, best_stem)) => (exact && !*best_exact) || (exact == *best_exact && stem.len() < best_stem.len()),
            };
            if better {
                best = Some((exact, stem));
            }
        }
    }
    best.map(|(_, stem)| stem).unwrap_or_else(|| "cs2_demo_viewer".into())
}

fn set_wayland_application_id(window: &gtk::ApplicationWindow, app_id: &str) {
    use gtk::prelude::*;
    use gtk::glib::translate::ToGlibPtr;
    use std::ffi::CString;

    let Ok(app_id) = CString::new(app_id) else { return };
    let apply = move |window: &gtk::ApplicationWindow| {
        let Some(gdk_window) = window.window() else { return };
        if !gdk_window.display().backend().is_wayland() {
            return;
        }

        unsafe { gdk_wayland_window_set_application_id(gdk_window.to_glib_none().0, app_id.as_ptr()) }
    };

    if window.is_mapped() {
        apply(window);
    } else {
        window.connect_map(move |window| apply(window));
    }
}


// ------------------------------------------------- disk-served frontend ---
// The frontend (weapon models etc., ~767 MB uncompressed) is no longer
// embedded INTO the binary by tauri's generate_context — that forced rustc to
// hold the whole asset blob in RAM and OOM-killed the build on this 8 GB
// machine. The AppImage now carries the files under
// usr/share/cs2-demo-viewer/web and the `web://` protocol handler below
// serves them to the webviews. Builds shrink from ~4 GB rustc peak to normal.
fn web_root_candidates() -> Vec<std::path::PathBuf> {
    let mut roots = Vec::new();
    if let Ok(exe) = std::env::current_exe() {
        if let Some(dir) = exe.parent() {
            // AppImage layout: <mount>/usr/bin/exe + <mount>/usr/share/...
            roots.push(dir.join("../share/cs2-demo-viewer/web"));
            // Raw binary next to its web dir (target/release/web).
            roots.push(dir.join("web"));
        }
    }
    roots
}

fn mime_for(p: &std::path::Path) -> &'static str {
    match p.extension().and_then(|e| e.to_str()).unwrap_or("").to_ascii_lowercase().as_str() {
        "html" | "htm" => "text/html; charset=utf-8",
        "js" | "mjs" => "text/javascript; charset=utf-8",
        "css" => "text/css; charset=utf-8",
        "json" | "map" => "application/json",
        "wasm" => "application/wasm",
        "png" => "image/png",
        "jpg" | "jpeg" => "image/jpeg",
        "webp" => "image/webp",
        "gif" => "image/gif",
        "svg" => "image/svg+xml",
        "ico" => "image/x-icon",
        "ktx2" => "image/ktx2",
        "glb" | "gltf" => "model/gltf-binary",
        "mp3" => "audio/mpeg",
        "ogg" => "audio/ogg",
        "wav" => "audio/wav",
        "txt" | "md" => "text/plain; charset=utf-8",
        _ => "application/octet-stream",
    }
}

/// Reads every file under the web roots once, chunked, purely to pull the
/// ~750 MB frontend into the OS page cache. Without this the webview's
/// protocol reads (synchronous, on the UI thread under WebKitGTK) hit cold
/// squashfs disk and freeze both windows mid-load ("nothing happens").
/// Background-warmed, each fetch becomes a fast copy from RAM.
fn warm_web_page_cache() {
    fn warm_dir(dir: &std::path::Path) {
        let Ok(entries) = std::fs::read_dir(dir) else { return };
        for entry in entries.flatten() {
            let p = entry.path();
            if p.is_dir() {
                warm_dir(&p);
            } else if p.is_file() {
                if let Ok(mut f) = std::fs::File::open(&p) {
                    use std::io::Read;
                    let mut buf = vec![0u8; 256 * 1024];
                    while let Ok(n) = f.read(&mut buf) {
                        if n == 0 { break }
                    }
                }
            }
        }
    }
    for root in web_root_candidates() {
        if root.is_dir() {
            warm_dir(&root);
        }
    }
}

fn serve_web_file(path: &str) -> tauri::http::Response<Vec<u8>> {
    let rel = path.split(['?', '#']).next().unwrap_or("").trim_start_matches('/');
    // Only plain path components are allowed; anything else (traversal,
    // absolute, prefix roots) is rejected.
    let mut clean = std::path::PathBuf::new();
    let mut ok = true;
    for comp in std::path::Path::new(rel).components() {
        match comp {
            std::path::Component::Normal(c) => clean.push(c),
            std::path::Component::CurDir => {}
            _ => ok = false,
        }
    }
    if rel.is_empty() || clean.as_os_str().is_empty() {
        clean = std::path::PathBuf::from("index.html");
        ok = true;
    }
    let mime = mime_for(&clean);
    if ok {
        for root in web_root_candidates() {
            if let Ok(bytes) = std::fs::read(root.join(&clean)) {
                return tauri::http::Response::builder()
                    .header("Content-Type", mime)
                    .body(bytes)
                    .unwrap_or_else(|_| tauri::http::Response::new(Vec::new()));
            }
        }
    }
    log_line(&format!("web:// 404: {}", path));
    tauri::http::Response::builder()
        .status(404)
        .header("Content-Type", "text/plain; charset=utf-8")
        .body(b"not found\n".to_vec())
        .unwrap_or_else(|_| tauri::http::Response::new(Vec::new()))
}

fn main() {
    log_line("--- APP START ---");
    if let Ok(v) = std::env::var("GST_PLUGIN_PATH_1_0") {
        log_line(&format!("GST_PLUGIN_PATH_1_0={} ", v));
    }
    if let Ok(v) = std::env::var("LD_LIBRARY_PATH") {
        log_line(&format!("LD_LIBRARY_PATH={} ", v));
    }
    // WebKitGTK and GStreamer print their errors ("Failed to load plugin",
    // audio pipeline failures, ...) on stderr. Capture all of it into the
    // run log so a silent launch still leaves a trail.
    #[cfg(target_os = "linux")]
    capture_stderr_into_run_log();

    let builder = tauri::Builder::default();
    // macOS 13-15: lift WKWebView's 60fps (and Low-Power-Mode 30fps)
    // requestAnimationFrame cap so the renderer tracks the display. No-op on
    // macOS 26+ and on other platforms.
    #[cfg(target_os = "macos")]
    let builder = builder.plugin(tauri_plugin_macos_fps::init());
    builder
        .on_window_event(|window, event| {
            if window.label() == "splash" {
                if let tauri::WindowEvent::CloseRequested { .. } = event {
                    let main = window.app_handle().get_webview_window("main");
                    if main.as_ref().is_some_and(|main| !main.is_visible().unwrap_or(false)) {
                        log_line("splash closed before startup completed; exiting app");
                        window.app_handle().exit(0);
                    }
                }
            }
        })
        .invoke_handler(tauri::generate_handler![audio_log, cache_read_summary, cache_read_round, demo_cache_key, pick_demo_file, demo_file_info, parse_demo_path, parse_progress, parse_cancel, parse_wait])
        .register_uri_scheme_protocol("web", |_ctx, request| {
            serve_web_file(request.uri().path())
        })
        .setup(|app| {
            let icon = tauri::image::Image::from_bytes(include_bytes!("../icons/icon.png"))?;
            // The frontend is served from disk (web:// protocol above), not
            // embedded; in dev builds tauri serves it from the dev server.
            let (main_url, splash_url) = if cfg!(dev) {
                (WebviewUrl::App("index.html".into()), WebviewUrl::App("index.html#splash".into()))
            } else {
                (
                    WebviewUrl::CustomProtocol(tauri::Url::parse("web://localhost/index.html")?),
                    WebviewUrl::CustomProtocol(tauri::Url::parse("web://localhost/index.html#splash")?),
                )
            };
            // The main window is created hidden; the boot splash below is a
            // small frameless always-on-top window (the same SPA in #splash
            // mode, which stays three.js-free) shown while the main window
            // prepares its weapon models. The main webview emits
            // `vm-preload-progress` / `vm-preload-done`; on done we show the
            // main window and drop the splash.
            WebviewWindowBuilder::new(app, "main", main_url)
                .title("CS2 Demo Viewer")
                .inner_size(1500.0, 950.0)
                .min_inner_size(900.0, 650.0)
                .resizable(true)
                .center()
                .maximized(true)
                .visible(false)
                .build()?;
            let _splash = WebviewWindowBuilder::new(app, "splash", splash_url)
                .title("CS2 Demo Viewer")
                .decorations(false)
                .transparent(true)
                .always_on_top(true)
                .resizable(false)
                .skip_taskbar(true)
                .inner_size(430.0, 250.0)
                .center()
                .build();
            std::thread::spawn(warm_web_page_cache);
            let app_handle = app.handle().clone();
            app.listen("vm-preload-progress", {
                let seen = std::sync::atomic::AtomicBool::new(false);
                move |ev| {
                    if !seen.swap(true, std::sync::atomic::Ordering::Relaxed) {
                        log_line(&format!("vm-preload-progress first event: {}", ev.payload()));
                    }
                }
            });
            app.listen("vm-preload-done", move |_| {
                log_line("vm-preload-done received; showing main window");
                // Show the main window FIRST while the splash (always on top)
                // is still covering it, and only drop the splash once the app
                // is visibly up: a single seamless transition instead of the
                // splash closing to a blank before the app paints.
                if let Some(w) = app_handle.get_webview_window("main") {
                    let _ = w.show();
                    let _ = w.set_focus();
                }
                let app_handle_late = app_handle.clone();
                std::thread::spawn(move || {
                    std::thread::sleep(std::time::Duration::from_millis(900));
                    if let Some(s) = app_handle_late.get_webview_window("splash") {
                        let _ = s.close();
                    }
                });
            });
            // Fallback: never leave the user with no window if the preload
            // stalls (failed model fetch etc.).
            let app_handle = app.handle().clone();
            std::thread::spawn(move || {
                std::thread::sleep(std::time::Duration::from_secs(90));
                if let Some(w) = app_handle.get_webview_window("main") {
                    if !w.is_visible().unwrap_or(true) {
                        let _ = w.show();
                        let _ = w.set_focus();
                    }
                }
                std::thread::sleep(std::time::Duration::from_millis(900));
                if let Some(s) = app_handle.get_webview_window("splash") {
                    let _ = s.close();
                }
            });
            if let Some(window) = app.get_webview_window("main") {
                window.set_icon(icon)?;
                #[cfg(target_os = "linux")]
                // Gear Lever derives the integrated desktop filename from the
                // visible name (`CS2 Demo Viewer` -> `cs2_demo_viewer.desktop`).
                // Use that basename as Wayland's app_id so KWin can match the
                // app icon in Alt+Tab as well as the taskbar.
                set_wayland_application_id(&window.gtk_window()?, &detect_wayland_app_id());
            }
            Ok(())
        })
        .run(tauri::generate_context!())
        .expect("failed to launch CS2 Demo Viewer");
}

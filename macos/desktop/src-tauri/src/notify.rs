//! Native macOS system notifications via UserNotifications (Swift bridge).
//! Coordinator registers `mod notify;` and the two commands in `invoke_handler`.
//! Optional startup hookup: `notify::init(app.handle())` in `setup` (or leave to
//! lazy registration on first permission query on main thread). Permission is
//! requested ONLY by `notification_permission` (UI toggle), never on startup or
//! inside `notify_transfer`, and neither command opens System Settings.

use std::collections::HashMap;
use std::ffi::{c_char, c_void, CStr, CString};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{mpsc, Mutex, OnceLock};

use serde::Deserialize;
use tauri::{AppHandle, Emitter, Manager};

const SETTINGS_WINDOW: &str = "settings";
const CLICK_EVENT: &str = "folio-notice-click";
const MAX_TITLE_UNITS: usize = 80;
const MAX_BODY_UNITS: usize = 256;
const MAX_ID_BYTES: usize = 128;

type CompletionCallback = extern "C" fn(*mut c_void, i32);

unsafe extern "C" {
    fn crfp_notice_register(callback: extern "C" fn(*const c_char)) -> i32;
    fn crfp_notice_permission(enable: i32, context: *mut c_void, done: CompletionCallback);
    fn crfp_notice_send(
        title: *const c_char,
        body: *const c_char,
        token: *const c_char,
        context: *mut c_void,
        done: CompletionCallback,
    );
}

static MAC_APP: OnceLock<AppHandle> = OnceLock::new();
static PENDING_CLICK: OnceLock<Mutex<Option<String>>> = OnceLock::new();
static PENDING: OnceLock<Mutex<HashMap<u64, mpsc::Sender<bool>>>> = OnceLock::new();
static NEXT_REQUEST_ID: AtomicU64 = AtomicU64::new(1);

fn pending_map() -> &'static Mutex<HashMap<u64, mpsc::Sender<bool>>> {
    PENDING.get_or_init(|| Mutex::new(HashMap::new()))
}

#[derive(Debug, Deserialize)]
struct NoticeCallback {
    event: String,
    id: String,
}

fn utf16_prefix(value: &str, max_units: usize) -> String {
    let mut units = 0usize;
    let mut out = String::new();
    for ch in value.chars() {
        let next = ch.len_utf16();
        if units + next > max_units {
            break;
        }
        units += next;
        out.push(ch);
    }
    out
}

fn sanitize_text(value: &str, max_units: usize) -> String {
    let mut cleaned = String::with_capacity(value.len());
    for ch in value.chars() {
        match ch {
            '\t' | '\n' | '\u{2028}' | '\u{2029}' => cleaned.push(' '),
            c if c.is_control() => {}
            c => cleaned.push(c),
        }
    }
    let collapsed = cleaned.split_whitespace().collect::<Vec<_>>().join(" ");
    utf16_prefix(&collapsed, max_units)
}

fn is_valid_notice_id(id: &str) -> bool {
    let bytes = id.as_bytes();
    !bytes.is_empty()
        && bytes.len() <= MAX_ID_BYTES
        && bytes
            .iter()
            .all(|b| b.is_ascii_alphanumeric() || *b == b'-' || *b == b'_')
}

fn parse_click_callback(raw: &str) -> Option<String> {
    if raw.is_empty() || raw.len() > 1024 {
        return None;
    }
    let value: NoticeCallback = serde_json::from_str(raw).ok()?;
    if value.event != CLICK_EVENT || !is_valid_notice_id(&value.id) {
        return None;
    }
    Some(value.id)
}

fn route_callback_payload(raw: &str, mut on_click: impl FnMut(&str)) -> bool {
    match parse_click_callback(raw) {
        Some(id) => {
            on_click(&id);
            true
        }
        None => false,
    }
}

fn activate_and_emit(app: &AppHandle, id: &str) {
    // Wake and focus the existing settings UI without destroying/rebuilding it.
    if let Some(window) = app.get_webview_window(SETTINGS_WINDOW) {
        let _ = window.show();
        let _ = window.unminimize();
        let _ = window.set_focus();
    } else {
        crate::commands::show_settings_window_impl(app);
    }
    // Single global broadcast: JS `listen(..., target Any)` receives once, and
    // createAlerts deduplicates/looks up by the opaque token.
    let _ = app.emit(CLICK_EVENT, id.to_owned());
}

extern "C" fn on_native_notice_callback(raw: *const c_char) {
    if raw.is_null() {
        return;
    }
    let Ok(text) = (unsafe { CStr::from_ptr(raw) }).to_str() else {
        return;
    };
    route_callback_payload(text, |id| {
        if let Some(app) = MAC_APP.get() {
            let handle = app.clone();
            let owned = id.to_owned();
            crate::defer_to_main(&handle, move |main_handle| {
                activate_and_emit(&main_handle, &owned);
            });
        } else if let Ok(mut pending) =
            PENDING_CLICK.get_or_init(|| Mutex::new(None)).lock()
        {
            *pending = Some(id.to_owned());
        }
    });
}

/// `context` is an opaque integer key (never dereferenced); removing the entry on
/// first completion makes duplicate/late native callbacks safe no-ops and prevents
/// leaks or use-after-free even after a Rust timeout.
extern "C" fn completion_trampoline(context: *mut c_void, ok: i32) {
    let key = context as usize as u64;
    if key == 0 {
        return;
    }
    if let Ok(mut map) = pending_map().lock() {
        if let Some(tx) = map.remove(&key) {
            let _ = tx.send(ok != 0);
        }
    }
}

fn complete_request(timeout_secs: u64, invoke_swift: impl FnOnce(*mut c_void, CompletionCallback)) -> bool {
    let (tx, rx) = mpsc::channel();
    let key = NEXT_REQUEST_ID.fetch_add(1, Ordering::Relaxed);
    if key == 0 {
        return false;
    }
    let Ok(mut map) = pending_map().lock() else { return false };
    map.insert(key, tx);
    drop(map);

    invoke_swift(key as *mut c_void, completion_trampoline);
    let result = rx.recv_timeout(std::time::Duration::from_secs(timeout_secs));
    if result.is_err() {
        // Remove sender on timeout so a late native callback becomes a no-op.
        if let Ok(mut map) = pending_map().lock() {
            map.remove(&key);
        }
        false
    } else {
        result.unwrap_or(false)
    }
}

/// Register the notification delegate on the AppKit main thread. Safe in
/// unbundled test binaries (the Swift side no-ops without a bundle identifier).
pub fn init(app: &AppHandle) {
    let _ = MAC_APP.set(app.clone());
    unsafe {
        let _ = crfp_notice_register(on_native_notice_callback);
    }
    if let Ok(mut pending) = PENDING_CLICK.get_or_init(|| Mutex::new(None)).lock() {
        if let Some(id) = pending.take() {
            if is_valid_notice_id(&id) {
                let handle = app.clone();
                crate::defer_to_main(&handle, move |main_handle| {
                    activate_and_emit(&main_handle, &id);
                });
            }
        }
    }
}

/// Alias for coordinator's setup hookup (`notify::startup(app.handle())`).
pub fn startup(app: &AppHandle) {
    init(app);
}

#[tauri::command]
pub async fn notification_permission(app: AppHandle) -> bool {
    init(&app);
    tauri::async_runtime::spawn_blocking(|| {
        complete_request(120, |ctx, done| unsafe {
            // enable=1: this command is only called when UI enables notifications.
            crfp_notice_permission(1, ctx, done);
        })
    })
    .await
    .unwrap_or(false)
}

#[tauri::command]
pub async fn notify_transfer(title: String, body: String, id: String) -> bool {
    if !is_valid_notice_id(&id) {
        return false;
    }
    let title = sanitize_text(&title, MAX_TITLE_UNITS);
    let body = sanitize_text(&body, MAX_BODY_UNITS);
    if title.is_empty() && body.is_empty() {
        return false;
    }
    let (Ok(title_c), Ok(body_c), Ok(id_c)) = (
        CString::new(title),
        CString::new(body),
        CString::new(id),
    ) else {
        return false;
    };
    tauri::async_runtime::spawn_blocking(move || {
        complete_request(30, |ctx, done| unsafe {
            crfp_notice_send(title_c.as_ptr(), body_c.as_ptr(), id_c.as_ptr(), ctx, done);
        })
    })
    .await
    .unwrap_or(false)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::AtomicUsize;

    #[test]
    fn notice_id_rejects_paths_commands_and_control_chars() {
        assert!(is_valid_notice_id("folio-al-1234abcd-12-90abcdef"));
        for bad in [
            "",
            "../../etc/passwd",
            "C:\\Windows\\notepad.exe",
            "/tmp/evil;open x",
            "id with space",
            "id\nclick",
            "中文字符",
            "open -a Calculator",
            "a:b",
            "a/b",
            "a\\b",
        ] {
            assert!(!is_valid_notice_id(bad), "must reject {bad:?}");
        }
        assert!(!is_valid_notice_id(&"a".repeat(MAX_ID_BYTES + 1)));
        assert!(is_valid_notice_id(&"a".repeat(MAX_ID_BYTES)));
    }

    #[test]
    fn title_and_body_are_bounded_utf16_and_stripped_of_injection() {
        let input = "完成\n\r\n  传输 \u{0000}\u{001b}[31m标题  ".repeat(200);
        let clean = sanitize_text(&input, MAX_TITLE_UNITS);
        assert!(clean.encode_utf16().count() <= MAX_TITLE_UNITS);
        assert!(!clean.contains('\n') && !clean.contains('\u{1b}') && !clean.contains('\0'));

        let emojis = "😀".repeat(100);
        let clean_emojis = sanitize_text(&emojis, MAX_TITLE_UNITS);
        assert_eq!(clean_emojis.encode_utf16().count(), MAX_TITLE_UNITS);
        assert_eq!(clean_emojis.chars().count(), 40);

        let body = "长".repeat(500);
        assert_eq!(sanitize_text(&body, MAX_BODY_UNITS).encode_utf16().count(), 256);
    }

    #[test]
    fn callback_parser_and_router_isolate_untrusted_payloads() {
        assert_eq!(
            parse_click_callback(r#"{"event":"folio-notice-click","id":"folio-al-abc-1-def"}"#),
            Some("folio-al-abc-1-def".into())
        );
        let long_json = format!(r#"{{"event":"folio-notice-click","id":"{}"}}"#, "a".repeat(1100));
        let invalid = [
            "",
            "not json",
            "{}",
            r#"{"event":"other","id":"folio-al-abc-1-def"}"#,
            r#"{"event":"folio-notice-click","id":"file:///tmp/a"}"#,
            r#"{"event":"folio-notice-click","id":"/bin/sh"}"#,
            r#"{"event":"folio-notice-click","id":"id with space"}"#,
            r#"{"event":"folio-notice-click","id":""}"#,
            r#"{"event":"folio-notice-click","id":"$(open -a Calculator)"}"#,
            long_json.as_str(),
        ];
        let mut calls = Vec::new();
        for bad in invalid {
            assert!(!route_callback_payload(bad, |id| calls.push(id.to_owned())));
        }
        assert!(calls.is_empty());
        assert!(route_callback_payload(
            r#"{"event":"folio-notice-click","id":"folio-al-good_1-x"}"#,
            |id| calls.push(id.to_owned()),
        ));
        assert_eq!(calls, vec!["folio-al-good_1-x"]);
    }

    #[test]
    fn c_abi_callback_and_completion_key_are_isolated_and_double_safe() {
        on_native_notice_callback(std::ptr::null());
        let invalid_utf8 = [0xffu8, 0xfeu8, 0u8];
        on_native_notice_callback(invalid_utf8.as_ptr() as *const c_char);
        let click = CString::new(r#"{"event":"folio-notice-click","id":"folio-al-safe-1-a"}"#).unwrap();
        on_native_notice_callback(click.as_ptr());
        let evil = CString::new(r#"{"event":"folio-notice-click","id":"../etc"}"#).unwrap();
        on_native_notice_callback(evil.as_ptr());

        let (tx, rx) = mpsc::channel();
        pending_map().lock().unwrap().insert(424242, tx);
        completion_trampoline(424242usize as *mut c_void, 1);
        // Duplicate native callback after removal must not panic or re-send.
        completion_trampoline(424242usize as *mut c_void, 1);
        completion_trampoline(std::ptr::null_mut(), 1);
        assert_eq!(rx.try_recv(), Ok(true));
        assert!(rx.try_recv().is_err());
        assert!(pending_map().lock().unwrap().get(&424242).is_none());

        let hits = AtomicUsize::new(0);
        route_callback_payload("garbage", |_| {
            hits.fetch_add(1, Ordering::SeqCst);
        });
        assert_eq!(hits.load(Ordering::SeqCst), 0);
    }
}

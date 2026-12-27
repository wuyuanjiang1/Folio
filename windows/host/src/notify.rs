//! Native Windows system notifications for Folio 书匣.
//!
//! Primary channel: WinRT `Windows.UI.Notifications` toast XML (DOM-built, no
//! PowerShell, no script file, no shell command, no arbitrary path).
//! Fallback channel: clickable system tray balloon via `Shell_NotifyIconW(NIF_INFO)`
//! (used when WinRT toast is unavailable, e.g. portable run without an AUMID shortcut).
//!
//! Click activation emits `folio-notice-click` (payload = opaque `id`) to the UI
//! and wakes/focuses the existing `main` window.
//!
//! - Permission is only inspected by `notification_permission` (invoked by the UI
//!   toggle). Startup never prompts, posts or modifies system settings.
//! - Never opens Windows Settings pages or writes registry/configuration.
//! - `id` must be an opaque ASCII token; title/body are bounded and sanitized.

#![cfg(target_os = "windows")]

use std::collections::HashMap;
use std::mem::size_of;
use std::ptr::{null, null_mut};
use std::sync::{Mutex, OnceLock};
use std::time::Instant;

use tauri::{async_runtime, AppHandle, Emitter, Manager};
use windows::core::{HSTRING, Interface};
use windows::Data::Xml::Dom::XmlDocument;
use windows::Foundation::TypedEventHandler;
use windows::UI::Notifications::{
    NotificationSetting, ToastNotification, ToastNotifier, ToastNotificationManager,
};
use windows_registry::CURRENT_USER;
use windows_sys::Win32::Foundation::{HWND, LPARAM, LRESULT, RECT, WPARAM};
use windows_sys::Win32::System::Com::{CoInitializeEx, COINIT_MULTITHREADED};
use windows_sys::Win32::UI::Shell::{
    Shell_NotifyIconGetRect, Shell_NotifyIconW, NIF_INFO, NIM_MODIFY, NIN_BALLOONHIDE,
    NIN_BALLOONTIMEOUT, NIN_BALLOONUSERCLICK, NIIF_INFO, NIIF_NOSOUND,
    NOTIFYICONDATAW, NOTIFYICONIDENTIFIER, QUNS_ACCEPTS_NOTIFICATIONS, SHQueryUserNotificationState,
};
use windows_sys::Win32::UI::WindowsAndMessaging::{
    CallWindowProcW, GetWindowLongPtrW, SetWindowLongPtrW, WNDPROC, GWLP_WNDPROC, WM_NCDESTROY,
};

const MAIN_WINDOW: &str = "main";
const TRAY_ICON_ID: &str = "islet-drive-tray";
const CLICK_EVENT: &str = "folio-notice-click";
const GROUP_TAG: &str = "folio-transfer";
const APP_USER_MODEL_ID: &str = "app.isletdrive.desktop";

const TOAST_TITLE_UNITS: usize = 80;
const TOAST_BODY_UNITS: usize = 256;
const BALLOON_TITLE_UNITS: usize = 63; // szInfoTitle[64] incl. NUL
const BALLOON_BODY_UNITS: usize = 255; // szInfo[256] incl. NUL
const MAX_ID_BYTES: usize = 128;
const MAX_LIVE_TOASTS: usize = 8;
const BALLOON_CLICK_WINDOW_SECS: u64 = 90;

// `WM_USER_TRAYICON` in tray-icon 0.24.2 is `WM_USER + 578` (= 6002). Shell passes
// NIN_BALLOONUSERCLICK (1029), NIN_BALLOONTIMEOUT (1028), NIN_BALLOONHIDE (1027)
// as `lparam` on this callback message. tray-icon's own `tray_proc` ignores all
// lparam values except mouse messages, so a non-invasive observation is enough
// if we cannot subclass — and subclassing still intercepts clicks reliably.
const WM_TRAYICON_CALLBACK: u32 = 6002;

static APP_HANDLE: OnceLock<AppHandle> = OnceLock::new();
static GLOBAL_APP: OnceLock<AppHandle> = OnceLock::new();
static PROCESS_AUMID_SET: OnceLock<()> = OnceLock::new();
static TOAST_BACKEND: OnceLock<Mutex<ToastBackend>> = OnceLock::new();

struct LiveToast {
    toast: ToastNotification,
    created: Instant,
    handler_token: i64,
}

struct ToastBackend {
    notifier: Option<ToastNotifier>,
    tried_notifier: bool,
    live: HashMap<String, LiveToast>,
    balloon: BalloonController,
}

fn backend() -> &'static Mutex<ToastBackend> {
    TOAST_BACKEND.get_or_init(|| {
        Mutex::new(ToastBackend {
            notifier: None,
            tried_notifier: false,
            live: HashMap::new(),
            balloon: BalloonController::default(),
        })
    })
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

fn route_token(token: &str, mut on_click: impl FnMut(&str)) -> bool {
    if is_valid_notice_id(token) {
        on_click(token);
        true
    } else {
        false
    }
}

fn activate_main(app: &AppHandle) {
    if let Some(window) = app.get_webview_window(MAIN_WINDOW) {
        let _ = window.show();
        let _ = window.unminimize();
        let _ = window.set_focus();
    }
}

fn emit_click(app: &AppHandle, token: &str) {
    if !is_valid_notice_id(token) {
        return;
    }
    activate_main(app);
    let _ = app.emit(CLICK_EVENT, token.to_owned());
}

// Pure WinRT GUID helper (windows_core::GUID is re-exported in windows crate? Use const GUID literal).
const fn guid(d1: u32, d2: u16, d3: u16, d4: [u8; 8]) -> windows::core::GUID {
    windows::core::GUID {
        data1: d1,
        data2: d2,
        data3: d3,
        data4: d4,
    }
}

fn query_interface_raw<T: Interface>(
    unknown: &T,
    iid: &windows::core::GUID,
) -> Option<*mut core::ffi::c_void> {
    let mut raw: *mut core::ffi::c_void = null_mut();
    let hr = unsafe { unknown.query(iid, &mut raw) };
    if hr.is_ok() && !raw.is_null() {
        Some(raw)
    } else {
        None
    }
}

unsafe fn drop_com_raw(raw: *mut core::ffi::c_void) {
    if !raw.is_null() {
        drop(unsafe { <windows::core::IUnknown as Interface>::from_raw(raw) });
    }
}

unsafe fn call_hstring_slot(raw: *mut core::ffi::c_void, slot: usize) -> Option<String> {
    let vtbl = *(raw as *const *const *const core::ffi::c_void);
    let method: unsafe extern "system" fn(
        *mut core::ffi::c_void,
        *mut HSTRING,
    ) -> windows::core::HRESULT = unsafe { std::mem::transmute(*vtbl.add(slot)) };
    let mut hstr = core::mem::MaybeUninit::<*mut core::ffi::c_void>::zeroed();
    let hr = unsafe { method(raw, hstr.as_mut_ptr() as *mut HSTRING) };
    if hr.is_ok() {
        let abi: *mut core::ffi::c_void = unsafe { hstr.assume_init() };
        if abi.is_null() {
            return Some(String::new());
        }
        // ABI out-param transfers ownership to caller; wrap into HSTRING then drop.
        let owned: HSTRING = unsafe { std::mem::transmute::<*mut core::ffi::c_void, HSTRING>(abi) };
        let text = owned.to_string_lossy();
        drop(owned);
        Some(text)
    } else {
        None
    }
}

/// Extract activation argument from WinRT Activated event args.
/// Unpackaged toast default activation delivers `ILaunchActivatedEventArgs`
/// (`Arguments()` is the `<toast launch="...">` value); action trigger delivers
/// `IToastNotificationActionTriggerDetail` (`Argument()`).
fn activation_argument(args: &windows::core::Ref<'_, windows::core::IInspectable>) -> Option<String> {
    let unknown = args.as_ref()?;

    // ILaunchActivatedEventArgs IID 0xfbc93e26_a14a_4b4f_82b0_33bed920af52, Arguments at slot 6
    let iid_launch = guid(0xfbc93e26, 0xa14a, 0x4b4f, [0x82, 0xb0, 0x33, 0xbe, 0xd9, 0x20, 0xaf, 0x52]);
    if let Some(raw) = query_interface_raw(unknown, &iid_launch) {
        let result = unsafe { call_hstring_slot(raw, 6) };
        unsafe { drop_com_raw(raw) };
        if let Some(arg) = result {
            return Some(arg);
        }
    }

    // IToastNotificationActionTriggerDetail IID 0x9445135a_38f3_42f6_96aa_7955b0f03da2, Argument at slot 6
    let iid_trigger = guid(0x9445135a, 0x38f3, 0x42f6, [0x96, 0xaa, 0x79, 0x55, 0x0b, 0xf0, 0x3d, 0xa2]);
    if let Some(raw) = query_interface_raw(unknown, &iid_trigger) {
        let result = unsafe { call_hstring_slot(raw, 6) };
        unsafe { drop_com_raw(raw) };
        if let Some(arg) = result {
            return Some(arg);
        }
    }

    None
}

fn system_toasts_policy_disabled() -> bool {
    CURRENT_USER
        .open(r"Software\Microsoft\Windows\CurrentVersion\PushNotifications")
        .ok()
        .and_then(|key| key.get_u32("ToastEnabled").ok())
        .map(|value| value == 0)
        .unwrap_or(false)
}

fn shell_accepts_balloons() -> bool {
    let mut state: i32 = 0;
    let hr = unsafe { SHQueryUserNotificationState(&mut state) };
    hr == 0 && state == QUNS_ACCEPTS_NOTIFICATIONS
}

fn ensure_process_aumid() {
    let _ = PROCESS_AUMID_SET.get_or_init(|| unsafe {
        #[link(name = "shell32")]
        unsafe extern "system" {
            fn SetCurrentProcessExplicitAppUserModelID(appid: *const u16) -> i32;
        }
        let wide: Vec<u16> = APP_USER_MODEL_ID.encode_utf16().chain(std::iter::once(0)).collect();
        let _ = SetCurrentProcessExplicitAppUserModelID(wide.as_ptr());
    });
}

fn get_toast_notifier(b: &mut ToastBackend) -> Option<ToastNotifier> {
    if b.tried_notifier {
        return b.notifier.clone();
    }
    b.tried_notifier = true;
    ensure_process_aumid();
    let notifier =
        ToastNotificationManager::CreateToastNotifierWithId(&HSTRING::from(APP_USER_MODEL_ID)).ok();
    b.notifier = notifier.clone();
    notifier
}

fn build_toast_document(id: &str, title: &str, body: &str) -> windows::core::Result<XmlDocument> {
    // Static skeleton only: user-controlled text is inserted via DOM SetInnerText
    // and launch attribute via SetAttribute, so XML/attribute injection is impossible.
    let xml = XmlDocument::new()?;
    xml.LoadXml(&HSTRING::from(
        "<toast><visual><binding template=\"ToastGeneric\"><text id=\"1\"/><text id=\"2\"/></binding></visual></toast>",
    ))?;
    let root = xml.DocumentElement()?;
    root.SetAttribute(&HSTRING::from("launch"), &HSTRING::from(id))?;
    let texts = xml.GetElementsByTagName(&HSTRING::from("text"))?;
    if texts.Length()? >= 2 {
        let first = texts.Item(0)?;
        first.SetInnerText(&HSTRING::from(title))?;
        let second = texts.Item(1)?;
        second.SetInnerText(&HSTRING::from(body))?;
    }
    Ok(xml)
}

fn show_winrt_toast(id: &str, title: &str, body: &str, app: &AppHandle) -> bool {
    let Ok(mut slot) = backend().lock() else { return false };
    if system_toasts_policy_disabled() {
        return false;
    }
    let Some(notifier) = get_toast_notifier(&mut slot) else {
        return false;
    };
    if !matches!(notifier.Setting(), Ok(s) if s == NotificationSetting::Enabled) {
        return false;
    }

    let xml = match build_toast_document(id, title, body) {
        Ok(doc) => doc,
        Err(_) => return false,
    };
    let toast = match ToastNotification::CreateToastNotification(&xml) {
        Ok(t) => t,
        Err(_) => return false,
    };
    let _ = toast.SetGroup(&HSTRING::from(GROUP_TAG));
    let _ = toast.SetTag(&HSTRING::from(id));

    let app_for_cb = app.clone();
    let token_for_cb = id.to_owned();
    let handler = TypedEventHandler::<ToastNotification, windows::core::IInspectable>::new(
        move |_sender, event_args| {
            let arg = activation_argument(&event_args);
            let chosen = match arg.as_deref() {
                Some(a) if is_valid_notice_id(a) => a,
                _ => token_for_cb.as_str(),
            };
            let owned = chosen.to_owned();
            emit_click(&app_for_cb, &owned);
            Ok(())
        },
    );
    let handler_token = match toast.Activated(&handler) {
        Ok(t) => t,
        Err(_) => return false,
    };

    while slot.live.len() >= MAX_LIVE_TOASTS {
        let oldest_key = slot
            .live
            .iter()
            .min_by_key(|(_, v)| v.created)
            .map(|(k, _)| k.clone());
        match oldest_key {
            Some(key) => {
                if let Some(old) = slot.live.remove(&key) {
                    let _ = old.toast.RemoveActivated(old.handler_token);
                }
            }
            None => break,
        }
    }

    if notifier.Show(&toast).is_err() {
        let _ = toast.RemoveActivated(handler_token);
        return false;
    }

    slot.live.insert(
        id.to_owned(),
        LiveToast {
            toast,
            created: Instant::now(),
            handler_token,
        },
    );
    true
}

// ---------------------------------------------------------------------------
// Clickable tray balloon fallback: subclass tray-icon's message window so
// NIN_BALLOONUSERCLICK (and hide/timeout cleanup) is received directly by us.
// ---------------------------------------------------------------------------

struct SubclassState {
    orig_proc: isize,
    balloon_id: Mutex<Option<String>>,
    balloon_at: Mutex<Option<Instant>>,
}

static SUBCLASS_MAP: OnceLock<Mutex<HashMap<usize, usize>>> = OnceLock::new();

fn subclass_map() -> &'static Mutex<HashMap<usize, usize>> {
    SUBCLASS_MAP.get_or_init(|| Mutex::new(HashMap::new()))
}

extern "system" fn balloon_wnd_proc(hwnd: HWND, msg: u32, wparam: WPARAM, lparam: LPARAM) -> LRESULT {
    let state_ptr = subclass_map()
        .lock()
        .ok()
        .and_then(|m| m.get(&(hwnd as usize)).copied());

    if msg == WM_TRAYICON_CALLBACK {
        let code = lparam as u32;
        if code == NIN_BALLOONUSERCLICK {
            if let Some(ptr) = state_ptr {
                let state = unsafe { &*(ptr as *const SubclassState) };
                let token = state.balloon_id.lock().ok().and_then(|g| g.clone());
                let recent = state
                    .balloon_at
                    .lock()
                    .ok()
                    .and_then(|g| *g)
                    .map(|t| t.elapsed().as_secs() <= BALLOON_CLICK_WINDOW_SECS)
                    .unwrap_or(false);
                if let (Some(token), true) = (token, recent) {
                    if let Some(app) = GLOBAL_APP.get() {
                        route_token(&token, |t| emit_click(app, t));
                    }
                }
                if let Ok(mut g) = state.balloon_id.lock() {
                    *g = None;
                }
            }
            return 0;
        } else if code == NIN_BALLOONTIMEOUT || code == NIN_BALLOONHIDE {
            if let Some(ptr) = state_ptr {
                let state = unsafe { &*(ptr as *const SubclassState) };
                if let Ok(mut g) = state.balloon_id.lock() {
                    *g = None;
                }
            }
        }
    }

    let orig_proc: WNDPROC = match state_ptr {
        Some(ptr) => {
            let state = unsafe { &*(ptr as *const SubclassState) };
            if state.orig_proc == 0 {
                None
            } else {
                unsafe { std::mem::transmute(state.orig_proc) }
            }
        }
        None => None,
    };
    let result = unsafe { CallWindowProcW(orig_proc, hwnd, msg, wparam, lparam) };

    if msg == WM_NCDESTROY {
        if let Ok(mut map) = subclass_map().lock() {
            if let Some(removed) = map.remove(&(hwnd as usize)) {
                unsafe {
                    let old = Box::from_raw(removed as *mut SubclassState);
                    SetWindowLongPtrW(hwnd, GWLP_WNDPROC, old.orig_proc);
                }
            }
        }
    }

    result
}

fn copy_wide_fixed<const N: usize>(out: &mut [u16; N], text: &str) {
    out.fill(0);
    let sanitized = sanitize_text(text, N - 1);
    for (dst, unit) in out.iter_mut().zip(sanitized.encode_utf16()) {
        *dst = unit;
    }
}

#[derive(Default)]
struct BalloonController {
    hwnd: usize,
}

impl BalloonController {
    fn resolve_tray(&self) -> Option<(HWND, u32)> {
        let app = GLOBAL_APP.get()?;
        let tray = app.tray_by_id(TRAY_ICON_ID)?;
        let hwnd = tray.with_inner_tray_icon(|inner| inner.window_handle() as usize).ok()? as HWND;
        if hwnd.is_null() {
            return None;
        }
        for uid in 1..=64u32 {
            let ident = NOTIFYICONIDENTIFIER {
                cbSize: size_of::<NOTIFYICONIDENTIFIER>() as u32,
                hWnd: hwnd,
                uID: uid,
                guidItem: windows_sys::core::GUID::from_u128(0),
            };
            let mut rect = RECT::default();
            if unsafe { Shell_NotifyIconGetRect(&ident, &mut rect) } == 0 {
                return Some((hwnd, uid));
            }
        }
        None
    }

    fn ensure_subclassed(&mut self, hwnd: HWND) -> bool {
        let key = hwnd as usize;
        if let Ok(map) = subclass_map().lock() {
            if map.contains_key(&key) {
                self.hwnd = key;
                return true;
            }
        }
        unsafe {
            let prev = GetWindowLongPtrW(hwnd, GWLP_WNDPROC);
            if prev == 0 {
                return false;
            }
            let state = Box::new(SubclassState {
                orig_proc: prev,
                balloon_id: Mutex::new(None),
                balloon_at: Mutex::new(None),
            });
            let raw = Box::into_raw(state) as usize;
            let ok = SetWindowLongPtrW(hwnd, GWLP_WNDPROC, balloon_wnd_proc as *const () as usize as isize);
            if ok == 0 {
                drop(Box::from_raw(raw as *mut SubclassState));
                return false;
            }
            if let Ok(mut map) = subclass_map().lock() {
                map.insert(key, raw);
            } else {
                SetWindowLongPtrW(hwnd, GWLP_WNDPROC, prev);
                drop(Box::from_raw(raw as *mut SubclassState));
                return false;
            }
        }
        self.hwnd = key;
        true
    }

    fn clear_balloon_id(&self, hwnd: HWND) {
        if let Ok(map) = subclass_map().lock() {
            if let Some(ptr) = map.get(&(hwnd as usize)) {
                let state = unsafe { &*(*ptr as *const SubclassState) };
                if let Ok(mut g) = state.balloon_id.lock() {
                    *g = None;
                }
            }
        }
    }

    fn show(&mut self, title: &str, body: &str, id: &str) -> bool {
        if !shell_accepts_balloons() {
            return false;
        }
        let Some((hwnd, uid)) = self.resolve_tray() else {
            return false;
        };
        if !self.ensure_subclassed(hwnd) {
            return false;
        }

        if let Ok(map) = subclass_map().lock() {
            if let Some(ptr) = map.get(&(hwnd as usize)) {
                let state = unsafe { &*(*ptr as *const SubclassState) };
                if let Ok(mut g) = state.balloon_id.lock() {
                    *g = Some(id.to_owned());
                }
                if let Ok(mut g) = state.balloon_at.lock() {
                    *g = Some(Instant::now());
                }
            }
        }

        // Balloon callback only arrives on WM_TRAYICON_CALLBACK if tray-icon's
        // shell icon registration used that callback message (it does).
        let mut nid: NOTIFYICONDATAW = unsafe { std::mem::zeroed() };
        nid.cbSize = size_of::<NOTIFYICONDATAW>() as u32;
        nid.hWnd = hwnd;
        nid.uID = uid;
        nid.uFlags = NIF_INFO;
        copy_wide_fixed(&mut nid.szInfoTitle, title);
        copy_wide_fixed(&mut nid.szInfo, body);
        nid.Anonymous.uTimeout = 12_000;
        nid.dwInfoFlags = NIIF_INFO | NIIF_NOSOUND;
        let ok = unsafe { Shell_NotifyIconW(NIM_MODIFY, &nid) } != 0;
        if !ok {
            self.clear_balloon_id(hwnd);
        }
        ok
    }
}

fn init_com_for_thread() -> bool {
    unsafe {
        let hr = CoInitializeEx(null(), COINIT_MULTITHREADED as u32);
        // S_OK(0) / S_FALSE(1) or RPC_E_CHANGED_MODE (already STA: WinRT works in STA too).
        hr == 0 || hr == 1 || hr as u32 == 0x80010106
    }
}

/// Coordinator startup hook (`notify::startup(&handle)` in `setup` after `build_tray`).
pub fn startup(app: &AppHandle) {
    let _ = GLOBAL_APP.set(app.clone());
    // Pre-install subclass on main thread when setup is on main thread, so later
    // calls from any thread only run Shell_NotifyIconW on main.
        let _ = app.run_on_main_thread(move || {
        if let Ok(mut b) = backend().lock() {
            if let Some((hwnd, _)) = b.balloon.resolve_tray() {
                let _ = b.balloon.ensure_subclassed(hwnd);
            }
        }
    });
}

/// Called by UI when enabling transfer notifications. Checks OS notification
/// settings; never opens Windows Settings and never posts a test notification.
#[tauri::command]
pub async fn notification_permission(app: AppHandle) -> bool {
    let _ = GLOBAL_APP.set(app.clone());
    let _ = APP_HANDLE.set(app);
    async_runtime::spawn_blocking(|| {
        if !init_com_for_thread() {
            return false;
        }
        if !system_toasts_policy_disabled() {
            ensure_process_aumid();
            if let Ok(notifier) =
                ToastNotificationManager::CreateToastNotifierWithId(&HSTRING::from(APP_USER_MODEL_ID))
            {
                if matches!(notifier.Setting(), Ok(s) if s == NotificationSetting::Enabled) {
                    return true;
                }
            }
        }
        shell_accepts_balloons()
    })
    .await
    .unwrap_or(false)
}

#[tauri::command]
pub async fn notify_transfer(title: String, body: String, id: String) -> bool {
    async_runtime::spawn_blocking(move || notify_transfer_blocking(title, body, id))
        .await
        .unwrap_or(false)
}

fn notify_transfer_blocking(title: String, body: String, id: String) -> bool {
    if !is_valid_notice_id(&id) {
        return false;
    }
    let toast_title = sanitize_text(&title, TOAST_TITLE_UNITS);
    let toast_body = sanitize_text(&body, TOAST_BODY_UNITS);
    if toast_title.is_empty() && toast_body.is_empty() {
        return false;
    }
    let balloon_title = if toast_title.is_empty() {
        "Folio 书匣".to_owned()
    } else {
        sanitize_text(&title, BALLOON_TITLE_UNITS)
    };
    let balloon_body = sanitize_text(&body, BALLOON_BODY_UNITS);

    let Some(app) = GLOBAL_APP.get().cloned() else {
        return false;
    };

    if init_com_for_thread()
        && show_winrt_toast(&id, &toast_title, &toast_body, &app)
    {
        return true;
    }

    let (tx, rx) = std::sync::mpsc::channel();
    let main_app = app.clone();
    if main_app
        .run_on_main_thread(move || {
            let ok = match backend().lock() {
                Ok(mut b) => b.balloon.show(&balloon_title, &balloon_body, &id),
                Err(_) => false,
            };
            let _ = tx.send(ok);
        })
        .is_err()
    {
        return false;
    }
    rx.recv_timeout(std::time::Duration::from_secs(10)).unwrap_or(false)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::{AtomicUsize, Ordering};

    #[test]
    fn notice_id_rejects_paths_shell_and_urls() {
        assert!(is_valid_notice_id("folio-al-1234abcd-12-90abcdef"));
        for bad in [
            "",
            "../../Windows/notepad.exe",
            "C:\\Windows\\System32\\cmd.exe",
            "/bin/sh",
            "cmd.exe /c calc",
            "powershell.exe -Command ...",
            "http://evil.local/a",
            "ms-settings:notifications",
            "file:///C:/evil.lnk",
            "id with space",
            "id\nlaunch=evil",
            "中文id",
            "a&b",
            "<script>",
            "a\"onload=\"evil",
        ] {
            assert!(!is_valid_notice_id(bad), "must reject {bad:?}");
        }
        assert!(is_valid_notice_id(&"A".repeat(MAX_ID_BYTES)));
        assert!(!is_valid_notice_id(&"A".repeat(MAX_ID_BYTES + 1)));
    }

    #[test]
    fn sanitize_title_body_fit_balloon_and_toast_utf16_limits() {
        let raw = "完成\n\t传输 \u{0000}\u{001b}[31m <b>&\"evil</b> & launch=\"calc\"";
        let b_title = sanitize_text(raw, BALLOON_TITLE_UNITS);
        assert!(b_title.encode_utf16().count() <= BALLOON_TITLE_UNITS);
        assert!(!b_title.contains('\n') && !b_title.contains('\u{1b}') && !b_title.contains('\0'));

        let emoji = "😀".repeat(100);
        let trimmed = sanitize_text(&emoji, BALLOON_TITLE_UNITS);
        assert_eq!(trimmed.encode_utf16().count(), 62);
        assert_eq!(trimmed.chars().count(), 31);

        let body = "长".repeat(400);
        assert_eq!(sanitize_text(&body, BALLOON_BODY_UNITS).encode_utf16().count(), 255);
        assert_eq!(sanitize_text(&body, TOAST_BODY_UNITS).encode_utf16().count(), 256);
        assert!(b_title.len() < 200);
    }

    #[test]
    fn route_token_only_fires_for_opaque_valid_tokens() {
        let calls = AtomicUsize::new(0);
        for bad in ["/bin/sh", "ms-settings:display", "", "C:\\evil.exe"] {
            assert!(!route_token(bad, |_| {
                calls.fetch_add(1, Ordering::SeqCst);
            }));
        }
        assert!(route_token("folio-al-ok-1-abcdef", |t| {
            assert_eq!(t, "folio-al-ok-1-abcdef");
            calls.fetch_add(1, Ordering::SeqCst);
        }));
        assert_eq!(calls.load(Ordering::SeqCst), 1);
    }

    #[test]
    fn copy_wide_fixed_never_splits_or_overruns_fixed_buffers() {
        let mut arr = [u16::MAX; 64];
        copy_wide_fixed(&mut arr, &"标题\nABC😀".repeat(50));
        assert_eq!(arr[63], 0);
        assert!(arr[..63].iter().any(|&c| c == 0));
        assert!(!arr[..63].contains(&('\n' as u16)));
        let pos = arr[..64].iter().position(|&c| c == 0).unwrap();
        assert!(pos <= 63);
        let s = String::from_utf16(&arr[..pos]).unwrap();
        assert_eq!(s.encode_utf16().count(), pos);
        assert!(s.encode_utf16().count() <= 63);
    }

    #[test]
    fn toast_policy_flag_helper_is_pure_read_only() {
        // Evaluates read-only registry query only (never writes settings).
        let _ = system_toasts_policy_disabled();
        let hr_result = {
            let mut state: i32 = 0;
            (unsafe { SHQueryUserNotificationState(&mut state) }, state)
        };
        let _ = hr_result;
    }
}

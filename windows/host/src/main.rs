#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod system;
mod worker;
mod notify;
mod send_files;

use std::{
    io,
    path::Path,
    sync::{
        atomic::{AtomicBool, Ordering},
        Mutex,
    },
    thread,
    time::Duration,
};

use serde_json::{json, Value};
use tauri::{
    async_runtime,
    menu::{MenuBuilder, MenuItemBuilder},
    tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent},
    AppHandle, Emitter, Manager, RunEvent, State, WebviewWindow, WindowEvent,
};
use tauri_plugin_dialog::{DialogExt, MessageDialogButtons, MessageDialogKind};

const MAIN_WINDOW: &str = "main";
const NAVIGATE_EVENT: &str = "navigate";

static WORKER_STARTED: AtomicBool = AtomicBool::new(false);
static WORKER_STOPPED: AtomicBool = AtomicBool::new(false);
static QUIT_IN_PROGRESS: AtomicBool = AtomicBool::new(false);
static QUITTING: AtomicBool = AtomicBool::new(false);

#[derive(Debug, Default, PartialEq, Eq)]
struct Cli {
    autostart: bool,
    settings: bool,
    quit: bool,
    share_folder: Option<String>,
    send: bool,
    send_paths: Vec<String>,
    error: Option<String>,
}

fn is_flag(arg: &str) -> bool {
    matches!(
        arg,
        "--autostart" | "--settings" | "--quit" | "--share-folder" | "--send"
    ) || arg.starts_with("--share-folder=")
        || arg.starts_with("--send=")
}

fn parse_args(args: &[String]) -> Cli {
    let mut cli = Cli::default();
    let mut iter = args.iter().skip(1).peekable();

    while let Some(arg) = iter.next() {
        match arg.as_str() {
            "--autostart" => cli.autostart = true,
            "--settings" => cli.settings = true,
            "--quit" => cli.quit = true,
            "--send" => {
                cli.send = true;
                // Explorer "Send To" appends multiple quoted paths after --send.
                // Peek before consuming so control flags (e.g. --quit) are still
                // handled by the outer loop and never swallowed or executed as paths.
                while let Some(next) = iter.peek().copied() {
                    if is_flag(next) {
                        break;
                    }
                    iter.next();
                    if !next.is_empty() && !next.contains('\0') {
                        cli.send_paths.push(next.clone());
                    }
                }
            }
            "--share-folder" => match iter.next() {
                Some(path) if !path.is_empty() => cli.share_folder = Some(path.clone()),
                _ => cli.error = Some("缺少共享目录".into()),
            },
            _ => {
                if let Some(path) = arg.strip_prefix("--share-folder=") {
                    if path.is_empty() {
                        cli.error = Some("缺少共享目录".into());
                    } else {
                        cli.share_folder = Some(path.to_owned());
                    }
                } else if let Some(path) = arg.strip_prefix("--send=") {
                    cli.send = true;
                    if !path.is_empty() && !path.contains('\0') {
                        cli.send_paths.push(path.to_owned());
                    }
                }
            }
        }
    }

    cli
}

fn is_local_absolute_folder(path: &str) -> bool {
    let bytes = path.as_bytes();
    bytes.len() >= 3
        && bytes[0].is_ascii_alphabetic()
        && bytes[1] == b':'
        && matches!(bytes[2], b'\\' | b'/')
        && !bytes.contains(&0)
}

fn target_from_cli(cli: &Cli) -> Result<Option<Value>, String> {
    if cli.send {
        // Only stage native candidates and navigate; the page always shows a
        // confirmation dialog and never starts a transfer automatically.
        let paths = cli
            .send_paths
            .iter()
            .map(std::path::PathBuf::from)
            .collect::<Vec<_>>();
        crate::send_files::stage(paths);
        return Ok(Some(json!({"page": "send"})));
    }

    if cli.settings {
        return Ok(Some(json!({
            "page": "settings",
            "folder": null
        })));
    }

    let Some(folder) = cli.share_folder.as_deref() else {
        return Ok(None);
    };

    if !is_local_absolute_folder(folder) {
        return Err("共享目录必须是本地绝对路径".into());
    }
    if !Path::new(folder).is_dir() {
        return Err("共享目录不存在或不是文件夹".into());
    }

    Ok(Some(json!({
        "page": "shares",
        "folder": folder
    })))
}

fn pending_target(app: &AppHandle) -> State<'_, Mutex<Option<Value>>> {
    app.state::<Mutex<Option<Value>>>()
}

fn has_pending_target(app: &AppHandle) -> bool {
    pending_target(app)
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
        .is_some()
}

fn emit_pending_target(app: &AppHandle) {
    if has_pending_target(app) {
        if let Err(error) = app.emit(NAVIGATE_EVENT, ()) {
            eprintln!("Folio 书匣：无法通知页面跳转：{error}");
        }
    }
}

fn queue_target(app: &AppHandle, target: Value) {
    {
        let pending = pending_target(app);
        let mut guard = pending
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        *guard = Some(target);
    }

    emit_pending_target(app);

    let app = app.clone();
    thread::spawn(move || {
        for delay in [150_u64, 500, 1_200, 2_500] {
            thread::sleep(Duration::from_millis(delay));
            if !has_pending_target(&app) {
                break;
            }
            emit_pending_target(&app);
        }
    });
}

fn show_main(app: &AppHandle, center: bool) {
    let Some(window) = app.get_webview_window(MAIN_WINDOW) else {
        eprintln!("Folio 书匣：主窗口不存在");
        return;
    };

    if center {
        let _ = window.center();
    }
    let _ = window.show();
    let _ = window.unminimize();
    let _ = window.set_focus();
    emit_pending_target(app);
}

fn navigate(app: &AppHandle, page: &str, folder: Option<&str>) {
    queue_target(
        app,
        json!({
            "page": page,
            "folder": folder
        }),
    );
    show_main(app, false);
}

fn apply_cli(app: &AppHandle, cli: &Cli, center: bool) {
    if cli.quit {
        request_quit(app);
        return;
    }

    match target_from_cli(cli) {
        Ok(Some(target)) => queue_target(app, target),
        Ok(None) => {}
        Err(error) => eprintln!("Folio 书匣：{error}"),
    }

    if let Some(error) = cli.error.as_deref() {
        eprintln!("Folio 书匣：{error}");
    }

    if !cli.autostart || cli.send {
        show_main(app, center);
    }
}

fn trigger_send(app: &AppHandle) {
    apply_cli(
        app,
        &Cli {
            send: true,
            ..Cli::default()
        },
        false,
    );
}

fn build_tray(app: &AppHandle) -> tauri::Result<()> {
    let icon = app
        .default_window_icon()
        .cloned()
        .ok_or_else(|| io::Error::new(io::ErrorKind::NotFound, "缺少应用图标"))?;

    let files = MenuItemBuilder::with_id("files", "设备文件").build(app)?;
    let send = MenuItemBuilder::with_id("send", "发送文件…").build(app)?;
    let shares = MenuItemBuilder::with_id("shares", "磁盘共享").build(app)?;
    #[cfg(not(feature = "without-winfsp"))]
    let explorer = MenuItemBuilder::with_id("explorer", "在资源管理器中打开").build(app)?;
    let settings = MenuItemBuilder::with_id("settings", "设置").build(app)?;
    let quit = MenuItemBuilder::with_id("quit", "退出 Folio").build(app)?;

    let menu = MenuBuilder::new(app).item(&files).item(&send).item(&shares);
    #[cfg(not(feature = "without-winfsp"))]
    let menu = menu.item(&explorer);
    let menu = menu.item(&settings).separator().item(&quit).build()?;
    TrayIconBuilder::with_id("islet-drive-tray")
        .icon(icon)
        .tooltip("Folio 书匣")
        .menu(&menu)
        .show_menu_on_left_click(false)
        .on_menu_event(|app, event| match event.id().as_ref() {
            "files" => navigate(app, "files", None),
            "send" => trigger_send(app),
            "shares" => navigate(app, "shares", None),
            #[cfg(not(feature = "without-winfsp"))]
            "explorer" => open_in_explorer(app),
            "settings" => navigate(app, "settings", None),
            "quit" => request_quit(app),
            _ => {}
        })
        .on_tray_icon_event(|app, event| {
            if let TrayIconEvent::Click {
                button: MouseButton::Left,
                button_state: MouseButtonState::Up,
                ..
            } = event
            {
                show_main(app.app_handle(), false);
            }
        })
        .build(app)?;

    Ok(())
}

#[cfg(not(feature = "without-winfsp"))]
fn open_in_explorer(app: &AppHandle) {
    let app = app.clone();
    async_runtime::spawn(async move {
        if let Err(error) = worker::send(json!({ "Op": "explorerOpen" })).await {
            eprintln!("Folio 书匣：无法打开资源管理器：{error}");
            navigate(&app, "settings", None);
        }
    });
}

fn local_has_active_task(value: &Value) -> bool {
    value
        .get("tasks")
        .and_then(Value::as_array)
        .map(|tasks| {
            tasks.iter().any(|t| {
                matches!(
                    t.get("state").and_then(Value::as_str),
                    Some("queued" | "running" | "paused" | "waiting" | "verifying")
                )
            })
        })
        .unwrap_or(false)
}

fn status_has_active_task(value: &Value) -> bool {
    matches!(
        value.get("State").and_then(Value::as_str),
        Some("working" | "connecting" | "saving" | "canceling")
    )
}

fn finish_quit(app: &AppHandle) {
    QUITTING.store(true, Ordering::SeqCst);
    app.exit(0);
}

fn show_exit_confirmation(app: &AppHandle, message: &'static str) {
    let app = app.clone();
    app.dialog()
        .message(message)
        .title("退出 Folio")
        .kind(MessageDialogKind::Warning)
        .buttons(MessageDialogButtons::OkCancel)
        .show(move |confirmed| {
            if confirmed {
                finish_quit(&app);
            } else {
                QUIT_IN_PROGRESS.store(false, Ordering::SeqCst);
            }
        });
}

fn request_quit(app: &AppHandle) {
    if QUIT_IN_PROGRESS.swap(true, Ordering::SeqCst) {
        return;
    }

    let app = app.clone();
    async_runtime::spawn(async move {
        let single = worker::send(json!({ "Op": "downloadStatus" })).await;
        if let Ok(status) = &single {
            if status_has_active_task(status) {
                show_exit_confirmation(&app, "仍有任务正在下载、保存或连接，确定退出 Folio 吗？");
                return;
            }
        }
        let local = worker::send(json!({ "Op": "localTasks", "Code": "{\"op\":\"tasks\"}" })).await;
        if let Ok(data) = &local {
            if local_has_active_task(data) {
                show_exit_confirmation(
                    &app,
                    "仍有批量下载任务正在进行，退出后可在下次打开时继续断点续传。确定退出 Folio 吗？",
                );
                return;
            }
        }
        if single.is_err() || local.is_err() {
            eprintln!("Folio 书匣：无法确认全部下载状态");
            show_exit_confirmation(&app, "无法确认下载状态，仍要退出 Folio 吗？");
            return;
        }
        finish_quit(&app);
    });
}

fn stop_worker_once() {
    if WORKER_STARTED.load(Ordering::SeqCst) && !WORKER_STOPPED.swap(true, Ordering::SeqCst) {
        worker::stop();
    }
}

#[tauri::command]
fn take_target(state: State<'_, Mutex<Option<Value>>>) -> Option<Value> {
    state
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
        .take()
}

#[tauri::command]
fn quit_app(app: AppHandle, window: WebviewWindow) -> Result<(), String> {
    if window.label() != MAIN_WINDOW {
        return Err("仅主窗口可以退出".into());
    }

    request_quit(&app);
    Ok(())
}

fn main() {
    let app = tauri::Builder::default()
        .manage(Mutex::<Option<Value>>::new(None))
        .plugin(tauri_plugin_single_instance::init(|app, argv, _cwd| {
            let cli = parse_args(&argv);
            apply_cli(app, &cli, false);
        }))
        .plugin(tauri_plugin_dialog::init())
        .invoke_handler(tauri::generate_handler![
            worker::request,
            worker::save_remote,
            worker::queue_downloads,
            send_files::take_send_files,
            send_files::read_send_chunk,
            send_files::release_send_files,
            send_files::park_send_files,
            send_files::resume_send_files,
            send_files::forget_send_files,
            notify::notification_permission,
            notify::notify_transfer,
            system::preferences,
            system::preference,
            system::open_winfsp_repository,
            take_target,
            quit_app
        ])
        .on_window_event(|window, event| {
            if let WindowEvent::CloseRequested { api, .. } = event {
                if window.label() == MAIN_WINDOW {
                    api.prevent_close();
                    let _ = window.hide();
                }
            }
        })
        .setup(|app| {
            let handle = app.handle().clone();
            let args: Vec<String> = std::env::args_os()
                .map(|arg| arg.to_string_lossy().into_owned())
                .collect();
            let cli = parse_args(&args);

            if cli.quit {
                QUITTING.store(true, Ordering::SeqCst);
                handle.exit(0);
                return Ok(());
            }

            build_tray(&handle)?;
            notify::startup(&handle);
            send_files::startup(&handle);

            worker::start();
            WORKER_STARTED.store(true, Ordering::SeqCst);

            apply_cli(&handle, &cli, true);
            Ok(())
        })
        .build(tauri::generate_context!());

    let app = match app {
        Ok(app) => app,
        Err(error) => {
            eprintln!("Folio 书匣启动失败：{error}");
            std::process::exit(1);
        }
    };

    app.run(|_app, event| match event {
        RunEvent::ExitRequested { api, .. } => {
            if !QUITTING.load(Ordering::SeqCst) {
                api.prevent_exit();
            }
        }
        RunEvent::Exit => stop_worker_once(),
        _ => {}
    });
}

#[cfg(test)]
mod tests {
    use super::*;

    fn args(values: &[&str]) -> Vec<String> {
        values.iter().map(|value| (*value).to_owned()).collect()
    }

    #[test]
    fn quit_prompt_depends_on_transfer_state() {
        for state in ["working", "connecting", "saving", "canceling"] {
            assert!(status_has_active_task(&serde_json::json!({"State":state})));
        }
        for state in ["done", "error", "canceled", "idle"] {
            assert!(!status_has_active_task(
                &serde_json::json!({"State":state, "Name":"working"})
            ));
        }
    }

    #[test]
    fn local_active_tasks_block_silent_quit() {
        assert!(local_has_active_task(
            &serde_json::json!({"tasks":[{"state":"running"}]})
        ));
        assert!(local_has_active_task(
            &serde_json::json!({"tasks":[{"state":"done"},{"state":"paused"}]})
        ));
        assert!(!local_has_active_task(
            &serde_json::json!({"tasks":[{"state":"done"},{"state":"failed"}]})
        ));
    }

    #[test]
    fn parses_autostart_and_settings() {
        let cli = parse_args(&args(&["islet.exe", "--autostart", "--settings"]));

        assert!(cli.autostart);
        assert!(cli.settings);
        assert!(!cli.quit);
        assert_eq!(cli.share_folder, None);
        assert_eq!(cli.error, None);
    }

    #[test]
    fn parses_share_folder_forms() {
        let spaced = parse_args(&args(&[
            "islet.exe",
            "--share-folder",
            r"C:\Users\Public\Shared",
        ]));
        let equals = parse_args(&args(&["islet.exe", r"--share-folder=D:/Media"]));

        assert_eq!(
            spaced.share_folder.as_deref(),
            Some(r"C:\Users\Public\Shared")
        );
        assert_eq!(equals.share_folder.as_deref(), Some("D:/Media"));
        assert!(is_local_absolute_folder(r"C:\Users\Public\Shared"));
        assert!(is_local_absolute_folder("D:/Media"));
    }

    #[test]
    fn parses_quit_and_rejects_nonlocal_paths() {
        let cli = parse_args(&args(&["islet.exe", "--quit", "--autostart"]));

        assert!(cli.quit);
        assert!(cli.autostart);
        assert!(!is_local_absolute_folder(r"\\server\share"));
        assert!(!is_local_absolute_folder(r"relative\folder"));
        assert!(!is_local_absolute_folder(r"C:relative"));
        assert!(!is_local_absolute_folder(r"\rooted"));
    }

    #[test]
    fn parses_send_multiple_paths_and_preserves_old_flags() {
        let cli = parse_args(&args(&[
            "islet.exe",
            "--send",
            r"C:\Users\Alice\My file.txt",
            r"C:\Users\Alice\资料",
            r"C:\tools\--odd-name",
        ]));
        assert!(cli.send);
        assert_eq!(
            cli.send_paths,
            vec![r"C:\Users\Alice\My file.txt", r"C:\Users\Alice\资料", r"C:\tools\--odd-name"]
        );
        assert!(!cli.settings && !cli.quit && !cli.autostart && cli.error.is_none());
        assert_eq!(target_from_cli(&cli).unwrap(), Some(json!({"page": "send"})));

        // Zero paths (tray / empty invocation) still opens an empty send dialog.
        let empty = parse_args(&args(&["islet.exe", "--send"]));
        assert!(empty.send && empty.send_paths.is_empty());
        assert_eq!(target_from_cli(&empty).unwrap(), Some(json!({"page": "send"})));

        // Injection attempts or other flags stop path collection.
        let stop_at_flag = parse_args(&args(&[
            "islet.exe",
            "--send",
            r"C:\a.txt",
            "--quit",
            r"C:\b.txt",
        ]));
        assert!(stop_at_flag.quit);
        assert_eq!(stop_at_flag.send_paths, vec![r"C:\a.txt"]);

        let eq = parse_args(&args(&["islet.exe", "--send=D:/dir/a.txt"]));
        assert!(eq.send);
        assert_eq!(eq.send_paths, vec!["D:/dir/a.txt"]);

        // Old invocations do not touch send.
        let plain = parse_args(&args(&["islet.exe", "--share-folder", r"C:\Shared"]));
        assert!(!plain.send && plain.send_paths.is_empty());
        assert!(!parse_args(&args(&["islet.exe", "C:\\a.txt"])).send);
    }
}

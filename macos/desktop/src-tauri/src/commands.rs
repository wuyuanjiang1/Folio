#[cfg(target_os="macos")]
use tauri::TitleBarStyle;
use tauri::{webview::WebviewWindowBuilder, AppHandle, Manager, WebviewUrl};
#[cfg(windows)]
use tauri_plugin_frame::WebviewWindowExt;
use tauri_plugin_positioner::{Position, WindowExt};
#[cfg(windows)]
use windows::ApplicationModel::{StartupTask, StartupTaskState};
type CommandResult<T> = Result<T,String>;

/// Command to show the settings window
#[tauri::command]
pub async fn show_settings_window(app: AppHandle) -> CommandResult<()> {
    show_settings_window_impl(&app);
    Ok(())
}

#[tauri::command]
pub async fn quit_app(window: tauri::WebviewWindow) -> CommandResult<()> {
    if window.label() != "settings" {
        return Err("Invalid window".into());
    }
    window.app_handle().exit(0);
    Ok(())
}

/// All entry points (startup, NoDrive, tray and second instance) use one UI-thread
/// operation. Two async callers must never build a WebView with the same label.
pub fn show_settings_window_impl(app: &AppHandle) {
    crate::defer_to_main(app, |handle| settings_on_main(&handle, true));
}

// The hidden WebView owns the offline sender and opt-in completion notices.
pub fn prepare_settings_window(app: &AppHandle) {
    crate::defer_to_main(app, |handle| settings_on_main(&handle, false));
}

fn settings_on_main(app: &AppHandle, reveal: bool) {
    // WebView2 creation can pump a nested Windows message loop. Do not re-enter
    // even on the UI thread before Tauri finishes registering the first window.
    use std::sync::atomic::{AtomicBool, Ordering};
    static OPENING: AtomicBool = AtomicBool::new(false);
    if OPENING.swap(true, Ordering::AcqRel) {
        return;
    }
    struct OpeningGuard;
    impl Drop for OpeningGuard {
        fn drop(&mut self) {
            OPENING.store(false, Ordering::Release);
        }
    }
    let _guard = OpeningGuard;
    // Check if window already exists
    if let Some(window) = app.get_webview_window("settings") {
        if reveal {
            let _ = window.show();
            let _ = window.unminimize();
            let _ = window.set_focus();
        }
        return;
    }

    let builder = WebviewWindowBuilder::new(
        app,
        "settings",
        WebviewUrl::App("index.html/#/settings".into()),
    )
    .disable_drag_drop_handler()
    .title("Folio 书匣")
    .inner_size(1100.0, 750.0)
    .min_inner_size(700.0, 490.0)
    .visible(false)
    .resizable(true)
    .decorations(false)
    .minimizable(true);

    // Platform-specific: title_bar_style and hidden_title are macOS-only
    #[cfg(target_os = "macos")]
    let builder = builder
        .decorations(true)
        .title_bar_style(TitleBarStyle::Overlay)
        .hidden_title(true)
        .background_throttling(tauri::utils::config::BackgroundThrottlingPolicy::Disabled);

    match builder.build() {
        Ok(window) => {
            let _ = window.move_window(Position::Center);
            #[cfg(windows)]
            let _ = window.create_overlay_titlebar();
            if reveal {
                let _ = window.show();
                let _ = window.set_focus();
            }
        }
        Err(e) => {
            tracing::error!(target: "main", error = %e, "Failed to create settings window");
        }
    }
}

/// The TaskId defined in AppxManifest.xml for the startup task
#[cfg(windows)]
const STARTUP_TASK_ID: &str = "cloudreve";

/// Get whether auto-start is enabled using Windows StartupTask API
#[tauri::command]
#[cfg(windows)]
pub async fn get_auto_start_enabled() -> CommandResult<bool> {
    tokio::task::spawn_blocking(|| {
        if windows::ApplicationModel::Package::Current().is_err() {
            return crate::windows_shell::startup();
        }
        let task_id: windows::core::HSTRING = STARTUP_TASK_ID.into();
        let task = StartupTask::GetAsync(&task_id)
            .map_err(|e| format!("Failed to get startup task: {}", e))?
            .get()
            .map_err(|e| format!("Failed to get startup task: {}", e))?;

        let state = task
            .State()
            .map_err(|e| format!("Failed to get task state: {}", e))?;

        Ok(matches!(
            state,
            StartupTaskState::Enabled | StartupTaskState::EnabledByPolicy
        ))
    })
    .await
    .map_err(|e| format!("Task join error: {}", e))?
}

/// Set auto-start configuration using Windows StartupTask API
#[tauri::command]
#[cfg(windows)]
pub async fn set_auto_start(enabled: bool) -> CommandResult<bool> {
    tokio::task::spawn_blocking(move || {
        if windows::ApplicationModel::Package::Current().is_err() {
            return crate::windows_shell::set_startup(enabled);
        }
        let task_id: windows::core::HSTRING = STARTUP_TASK_ID.into();
        let task = StartupTask::GetAsync(&task_id)
            .map_err(|e| format!("Failed to get startup task: {}", e))?
            .get()
            .map_err(|e| format!("Failed to get startup task: {}", e))?;

        if enabled {
            // Request enable - may prompt user for consent
            let new_state = task
                .RequestEnableAsync()
                .map_err(|e| format!("Failed to request enable: {}", e))?
                .get()
                .map_err(|e| format!("Failed to enable startup task: {}", e))?;

            Ok(matches!(
                new_state,
                StartupTaskState::Enabled | StartupTaskState::EnabledByPolicy
            ))
        } else {
            task.Disable()
                .map_err(|e| format!("Failed to disable startup task: {}", e))?;
            Ok(false)
        }
    })
    .await
    .map_err(|e| format!("Task join error: {}", e))?
}

#[tauri::command]
#[cfg(target_os = "macos")]
pub async fn get_auto_start_enabled() -> CommandResult<bool> {
    crate::native::call_async(serde_json::json!({ "kind": "auto_start" }))
        .await.map_err(|e| e.to_string())
}

#[tauri::command]
#[cfg(target_os = "macos")]
pub async fn set_auto_start(enabled: bool) -> CommandResult<bool> {
    crate::native::call_async(serde_json::json!({ "kind": "auto_start", "enabled": enabled }))
        .await.map_err(|e| e.to_string())
}

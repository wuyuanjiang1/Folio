use tauri::{async_runtime::spawn,menu::{Menu,MenuItem},tray::TrayIconBuilder,AppHandle,Manager,RunEvent};
use crate::commands::show_settings_window_impl;
mod commands;
mod disk_sharing;
mod notify;
mod send_files;
mod settings_target;
#[cfg(windows)]
mod windows_shell;
#[cfg(target_os="macos")]
mod native;

/// Defer window creation off Tauri plugin/menu callbacks. Calling `WebviewWindowBuilder::build`
/// synchronously inside `on_open_url` (which runs while `PluginStore` is locked on the main
/// thread) self-deadlocks on `app_manager.plugins`.
pub fn defer_to_main<F>(app: &AppHandle, task: F)
where
    F: FnOnce(AppHandle) + Send + 'static,
{
    let handle = app.clone();
    spawn(async move {
        let target = handle.clone();
        if let Err(error) = handle.run_on_main_thread(move || task(target)) {
            tracing::error!(target: "main", %error, "Cannot schedule deferred main-thread action");
        }
    });
}

#[cfg(target_os = "macos")]
const MACOS_TRAY_TEMPLATE_ICON: tauri::image::Image<'static> =
    tauri::include_image!("./icons/tray-macos-template.png");

/// Setup the system tray icon
fn setup_tray(app: &tauri::App) -> anyhow::Result<()> {
    let devices = MenuItem::with_id(app,"devices","设备文件",true,None::<&str>)?;
    let share = MenuItem::with_id(app,"sharing","磁盘共享",true,None::<&str>)?;
    let send = MenuItem::with_id(app,"send","发送文件…",true,None::<&str>)?;
    let general = MenuItem::with_id(app,"general","通用设置",true,None::<&str>)?;
    let quit = MenuItem::with_id(app,"quit","退出 Folio",true,None::<&str>)?;
    #[cfg(windows)]
    let explorer = MenuItem::with_id(app,"mount","在资源管理器中打开",true,None::<&str>)?;
    #[cfg(windows)]
    let menu = Menu::with_items(app,&[&devices,&explorer,&send,&share,&general,&quit])?;
    #[cfg(not(windows))]
    let menu = Menu::with_items(app,&[&devices,&send,&share,&general,&quit])?;

    // Build tray icon
    let builder = TrayIconBuilder::with_id("cloudreve-tray");
    #[cfg(target_os = "macos")]
    let builder = builder
        .icon(MACOS_TRAY_TEMPLATE_ICON.clone())
        .icon_as_template(true);
    #[cfg(not(target_os = "macos"))]
    let builder = builder.icon(app.default_window_icon().unwrap().clone());

    builder
        .menu(&menu)
        .tooltip("Folio 书匣 · 设备文件")
        .show_menu_on_left_click(cfg!(target_os="macos"))
        .on_menu_event(|app, event| match event.id.as_ref() {
            "devices" => settings_target::show(app,"files",None),
            "send" => settings_target::show_send(app,Vec::new()),
            "sharing" => settings_target::show(app,"sharing",None),
            "general" => settings_target::show(app,"general",None),
            #[cfg(windows)]
            "mount" => settings_target::open_devices(app),
            "quit" => app.exit(0),
            _ => {}
        })
        .on_tray_icon_event(|_tray,_event|{
            #[cfg(windows)]
            if matches!(_event,tauri::tray::TrayIconEvent::Click{button:tauri::tray::MouseButton::Left,button_state:tauri::tray::MouseButtonState::Up,..}){
                show_settings_window_impl(_tray.app_handle());
            }
        })
        .build(app)?;

    Ok(())
}

#[cfg(all(test,target_os="macos"))]
mod tests {
    #[cfg(target_os = "macos")]
    #[test]
    fn macos_tray_icon_is_valid_monochrome_template() {
        let icon = &super::MACOS_TRAY_TEMPLATE_ICON;
        assert_eq!(icon.width(), icon.height());
        assert!(icon.width() >= 36);
        let rgba = icon.rgba();
        assert_eq!(rgba.len(), (icon.width() * icon.height() * 4) as usize);

        let mut opaque = 0usize;
        let mut transparent = 0usize;
        for px in rgba.chunks_exact(4) {
            assert_eq!(px[0], 0, "template icon red channel must be 0");
            assert_eq!(px[1], 0, "template icon green channel must be 0");
            assert_eq!(px[2], 0, "template icon blue channel must be 0");
            if px[3] == 255 {
                opaque += 1;
            } else if px[3] == 0 {
                transparent += 1;
            }
        }
        assert!(opaque > 0 && transparent > 0);
    }
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .plugin(tauri_plugin_single_instance::init(|app, argv, _cwd| {
            if settings_target::handle(app,&argv){return;}
            if argv.len()==1 || argv.iter().any(|v|v=="--settings") {
                show_settings_window_impl(app);
            }
        }))
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_frame::init())

        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_os::init())
        .plugin(tauri_plugin_prevent_default::debug())
        .setup(|app| {
            #[cfg(target_os = "macos")]
            app.set_activation_policy(tauri::ActivationPolicy::Regular);
            notify::startup(app.handle());
            send_files::startup(app.handle());
            disk_sharing::start();
            #[cfg(desktop)]
            let _ = app.handle().plugin(tauri_plugin_positioner::init());

            // Setup system tray
            setup_tray(app)?;

            // Aggregation mode does not register cloud callbacks, load sync
            // databases, start cloud providers, or expose an Add Drive window.
            let argv=std::env::args().collect::<Vec<_>>();
            #[cfg(target_os="macos")]
            let quiet=settings_target::init_mac(app.handle());
            #[cfg(not(target_os="macos"))]
            let quiet=settings_target::silent_launch();
            if !settings_target::handle(app.handle(),&argv) {
                if !quiet || argv.iter().any(|arg|arg=="--settings") {
                    show_settings_window_impl(app.handle());
                } else {
                    commands::prepare_settings_window(app.handle());
                }
            }
            // close default main window
            if let Some(window) = app.get_webview_window("main") {
                let _ = window.destroy();
            }

            Ok(())
        })
        .on_window_event(|window, event| {
            if window.label() == "settings" {
                if let tauri::WindowEvent::CloseRequested { api, .. } = event {
                    // Keep the webview hidden rather than destroyed so page-level
                    // and background downloads stay queryable after close/focus changes.
                    api.prevent_close();
                    let _ = window.hide();
                }
            }
        })
        .invoke_handler(tauri::generate_handler![
            disk_sharing::disk_sharing,
            settings_target::take_settings_target,
            settings_target::folder_menu,
            disk_sharing::save_device_file,
            disk_sharing::queue_downloads,
            send_files::take_send_files,
            send_files::read_send_chunk,
            send_files::release_send_files,
            send_files::park_send_files,
            send_files::resume_send_files,
            send_files::forget_send_files,
            notify::notification_permission,
            notify::notify_transfer,
            commands::show_settings_window,
            commands::quit_app,
            commands::get_auto_start_enabled,
            commands::set_auto_start,
        ])
        .build(tauri::generate_context!())
        .expect("error while building tauri application")
        .run(|_app_handle, event| {
            match event {
                RunEvent::ExitRequested { api,code,.. } => {
                     if code.is_none() {
                        api.prevent_exit();
                    } else {
                        tracing::info!("exit code: {:?}", code);
                    }
                    tracing::info!(target: "main", "Exit requested");
                }
                #[cfg(target_os="macos")]
                RunEvent::Reopen{ .. } => show_settings_window_impl(_app_handle),
                RunEvent::Exit => {
                    disk_sharing::stop();

                }
                _ => {}
            }
        });
}

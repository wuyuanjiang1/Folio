use std::sync::Mutex;
use tauri::{AppHandle,Emitter};
use serde_json::{Value,json};
static PENDING: Mutex<Option<Value>> = Mutex::new(None);

#[cfg(not(target_os="macos"))]
pub fn silent_launch() -> bool {
    cfg!(windows) && std::env::args().skip(1).any(|arg|arg=="--autostart")
}

pub fn show(app:&AppHandle,section:&str,folder:Option<&str>){
    if let Ok(mut slot)=PENDING.lock(){*slot=Some(json!({"section":section,"folder":folder}));}
    crate::commands::show_settings_window_impl(app);
    let _=app.emit_to("settings","settings-target",());
}

/// Handle only explicit `--send <path>...` arguments from Finder/CLI.
/// Everything after `--send` is a path candidate (so paths starting with `-` are safe);
/// no `--send` flag means no staging and no send navigation. Never auto-transmits.
pub fn parse_send_paths(argv:&[String])->Option<Vec<std::path::PathBuf>>{
    if argv.get(1).map(String::as_str) != Some("--send") {
        return None;
    }
    let paths=argv[2..].iter()
        .filter(|p|!p.is_empty())
        .map(std::path::PathBuf::from)
        .collect::<Vec<_>>();
    if paths.is_empty(){None}else{Some(paths)}
}

pub fn show_send(app:&AppHandle,paths:Vec<std::path::PathBuf>){
    crate::send_files::stage(paths);
    show(app,"send",None);
}

#[cfg(windows)]
pub fn open_devices(app:&AppHandle){
    let handle=app.clone();
    tauri::async_runtime::spawn_blocking(move ||{
        let opened=crate::disk_sharing::exchange(&json!({"Op":"explorerOpen"}))
            .is_ok_and(|reply|reply.get("error").is_none() && reply.get("data").is_some());
        if !opened {crate::defer_to_main(&handle,|app|show(&app,"explorer",None));}
    });
}

pub fn handle(app:&AppHandle,argv:&[String])->bool {
    if let Some(paths)=parse_send_paths(argv){
        show_send(app,paths);
        return true;
    }
    match argv.get(1).map(String::as_str) {
        Some("--autostart")=>true,
        Some("--share-folder")=>{
            if let Some(folder)=argv.get(2) {
                show(app,"sharing",Some(folder));
            }
            true
        }
        #[cfg(windows)]
        Some("--devices")=>{open_devices(app);true}
        #[cfg(windows)]
        Some("--explorer")=>{show(app,"explorer",None);true}
        _=>false
    }
}
#[tauri::command]
pub fn take_settings_target(window:tauri::WebviewWindow)->Option<Value>{
    if window.label()!="settings" {return None;}
    PENDING.lock().ok()?.take()
}
#[tauri::command]
pub fn folder_menu(window:tauri::WebviewWindow,enabled:Option<bool>)->Result<bool,String>{
    if window.label()!="settings"{return Err("Invalid window".into())}
    #[cfg(windows)]
    { match enabled {
        Some(on)=>crate::windows_shell::set_shell_menu(on),
        None=>crate::windows_shell::shell_menu(),
    }}
    #[cfg(not(windows))]
    {let _=enabled;Ok(false)}
}

#[cfg(target_os="macos")]
static MAC_APP:std::sync::OnceLock<AppHandle>=std::sync::OnceLock::new();
#[cfg(target_os="macos")]
extern "C" fn mac_share(path:*const std::ffi::c_char){
    if path.is_null(){return}
    let Some(app)=MAC_APP.get() else{return};
    if let Ok(folder)=unsafe{std::ffi::CStr::from_ptr(path)}.to_str() {
        let value=folder.to_owned();
        crate::defer_to_main(app,move|handle|show(&handle,"sharing",Some(&value)));
    }
}
#[cfg(target_os="macos")]
extern "C" fn mac_send(json:*const std::ffi::c_char){
    if json.is_null(){return}
    let Some(app)=MAC_APP.get() else{return};
    let Some(raw)=unsafe{std::ffi::CStr::from_ptr(json)}.to_str().ok().map(str::to_owned) else{return};
    crate::defer_to_main(app,move|handle|{
        if let Ok(paths)=serde_json::from_str::<Vec<std::path::PathBuf>>(&raw){
            show_send(&handle,paths);
        }
    });
}
#[cfg(target_os="macos")]
pub fn init_mac(app:&AppHandle)->bool{
    let _=MAC_APP.set(app.clone());
    let registered=crate::native::register_services(mac_share);
    crate::native::register_send_service(mac_send);
    registered
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn send_flag_requires_non_empty_paths() {
        assert_eq!(parse_send_paths(&["app".into()]), None);
        assert_eq!(parse_send_paths(&["app".into(), "--send".into()]), None);
        assert_eq!(
            parse_send_paths(&["app".into(), "--send".into(), "/tmp/a b.txt".into(), "/tmp/目录".into(), "-lead".into()]),
            Some(vec!["/tmp/a b.txt".into(), "/tmp/目录".into(), "-lead".into()])
        );
        // Only explicit --send positions (argv[1]) are treated as the flag, so a
        // share-folder target literally named --send is not hijacked.
        assert_eq!(
            parse_send_paths(&["app".into(), "--share-folder".into(), "/tmp/x".into()]),
            None
        );
        assert_eq!(parse_send_paths(&["app".into(), "--settings".into()]), None);
    }
}

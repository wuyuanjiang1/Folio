use std::io::{BufRead, BufReader, Write};
use std::process::{Child, ChildStdin, ChildStdout, Command, Stdio};
use std::sync::{Mutex, OnceLock};

struct DeviceService {
    process: Child,
    input: ChildStdin,
    output: BufReader<ChildStdout>,
}
static SERVICE: OnceLock<Mutex<Option<DeviceService>>> = OnceLock::new();
impl DeviceService {
    fn start() -> Result<Self, String> {
        let exe = std::env::current_exe().map_err(|e| e.to_string())?;
        let binary = exe.with_file_name(if cfg!(windows) { "cloudreve-storage.exe" } else { "cloudreve-storage" });
        let mut child = Command::new(&binary).current_dir(binary.parent().ok_or("Missing install path")?).arg("--desktop-pipe")
            .stdin(Stdio::piped()).stdout(Stdio::piped()).stderr(Stdio::null())
            .spawn().map_err(|e| e.to_string())?;
        let input = child.stdin.take().ok_or("No link input")?;
        let output = BufReader::new(child.stdout.take().ok_or("No link output")?);
        Ok(Self { process: child, input, output })
    }
}
pub(crate) fn exchange(payload: &serde_json::Value) -> Result<serde_json::Value,String> {
    let request = serde_json::to_vec(payload).map_err(|e| e.to_string())?;
    if request.len() > 2 * 1024 * 1024 {
        return Err("请求过大，请减少一次选择的文件数量".to_owned());
    }
    let mut slot = SERVICE.get_or_init(|| Mutex::new(None)).lock().map_err(|_|"Unavailable".to_owned())?;
    if let Some(svc) = slot.as_mut() {
        if svc.process.try_wait().map_err(|e| e.to_string())?.is_some() { *slot = None; }
    }
    if slot.is_none() { *slot = Some(DeviceService::start()?); }
    let svc = slot.as_mut().ok_or("Link unavailable")?;
    svc.input.write_all(&request).and_then(|_| svc.input.write_all(b"\n")).map_err(|e|e.to_string())?;
    svc.input.flush().map_err(|e| e.to_string())?;
    let mut line = String::new();
    svc.output.read_line(&mut line).map_err(|e|e.to_string())?;
    serde_json::from_str::<serde_json::Value>(&line).map_err(|e|e.to_string())
}
pub fn start() {
    tauri::async_runtime::spawn_blocking(|| {
        if let Err(e) = exchange(&serde_json::json!({"Op":"state"})) {
            tracing::warn!("Disk sharing service unavailable: {}", e);
        }
    });
}
pub fn stop() {
    if let Some(lock) = SERVICE.get() {
        if let Ok(mut slot) = lock.try_lock() {
            if let Some(mut service) = slot.take() {
                drop(service.input);
                let _ = service.process.wait();
            }
        }
    }
}
// Go matches JSON field names case-insensitively. Only forward exact spellings
// so an alternate Op cannot override the checked one. A write destination is
// supplied exclusively by the native dialog in save_device_file.
fn allowed_request(payload: &serde_json::Value) -> bool {
    let Some(fields) = payload.as_object() else { return false };
    let Some(op) = fields.get("Op").and_then(|v| v.as_str()) else { return false };
    let keys: &[&str] = match op {
        "state" | "pairOnly" => &["Code"],
        "apply" => &["Code", "Shares", "ConfirmSystemWrite"],
        "offer" | "fileList" => &["Path"],
        "filePreview" => &["Path", "Size", "Modified"],
        "filePoll" => &["Job", "Offset"],
        "fileCancel" | "fileDone" => &["Job"],
        "library" | "localTasks" => &["Code"],
        "pick" | "import" | "pause" | "downloadStatus" => &[],
        #[cfg(windows)]
        "explorerSet" | "explorerRetry" | "explorerState" | "explorerOpen" => &["Letter", "Enabled"],
        _ => return false,
    };
    if !fields.keys().all(|k| k == "Op" || keys.contains(&k.as_str())) {
        return false;
    }
    for key in ["Code", "Path", "Job", "Letter"] {
        if let Some(v) = fields.get(key) {
            if !v.is_string() {
                return false;
            }
        }
    }
    true
}

#[tauri::command]
pub async fn disk_sharing(window: tauri::WebviewWindow, payload: serde_json::Value) -> Result<serde_json::Value,String> {
    if window.label() != "settings" { return Err("Invalid window".into()); }
    if !allowed_request(&payload) { return Err("无效操作。".into()); }
    tauri::async_runtime::spawn_blocking(move || exchange(&payload)).await.map_err(|e|e.to_string())?
}

// The webview may select a remote entry but never supplies a local write path.
#[tauri::command]
pub async fn save_device_file(window:tauri::WebviewWindow,path:String,size:i64,modified:i64)->Result<serde_json::Value,String>{
    use tauri_plugin_dialog::DialogExt;
    if window.label()!="settings"{return Err("Invalid window".into())}
    tauri::async_runtime::spawn_blocking(move||{
        let name=path.rsplit('/').next().ok_or("缺少文件名")?;
        if name.is_empty() || name.starts_with('.') || name.contains(['\\',':','\0']) || name.chars().any(char::is_control){return Err("文件名无效。".to_owned())}
        let Some(chosen)=window.dialog().file().set_file_name(name).blocking_save_file() else{return Ok(serde_json::json!({"data":null}))};
        let dest=chosen.into_path().map_err(|e|e.to_string())?;
        exchange(&serde_json::json!({"Op":"fileSave","Path":path,"Destination":dest,"Size":size,"Modified":modified}))
    }).await.map_err(|e|e.to_string())?
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn reads_and_download_controls_are_available() {
        for request in [
            json!({"Op":"state","Code":"refresh"}),
            json!({"Op":"fileList","Path":""}),
            json!({"Op":"filePreview","Path":"NAS/文件","Size":0,"Modified":123}),
            json!({"Op":"filePoll","Job":"test","Offset":300}),
            json!({"Op":"fileCancel","Job":"test"}),
            json!({"Op":"fileDone","Job":"test"}),
            json!({"Op":"downloadStatus"}),
            json!({"Op":"library","Code":"{\"op\":\"search\"}"}),
            json!({"Op":"localTasks","Code":"{\"op\":\"tasks\"}"}),
            json!({"Op":"localTasks"}),
        ] {
            assert!(allowed_request(&request));
        }
    }

    #[test]
    fn webview_cannot_send_a_save_command_or_destination() {
        for request in [
            json!({"Op":"fileSave"}),
            json!({"Op":"fileList","oP":"fileSave"}),
            json!({"Op":"state","OP":"fileSave"}),
            json!({"Op":"filePreview","Destination":"/tmp/example"}),
            json!({"Op":"offer","destination":"/tmp/example"}),
            json!({"Op":"downloadStatus","DeStInAtIoN":"/tmp/example"}),
            json!({"Op":"state","Deſtination":"/tmp/example"}),
            json!({"Op":"fileDelete"}),
            json!({"op":"state"}),
            json!({"Op":"localQueue"}),
            json!({"Op":"localTasks","Destination":"/tmp/example"}),
            json!({"Op":"localTasks","destination":"/tmp/example"}),
            json!({"Op":"localTasks","Items":[{"path":"NAS/a"}]}),
            json!({"Op":"localTasks","Code":1}),
            json!({"Op":"queueDownloads"}),
            json!({"Op":"queue_downloads"}),
            json!({"Op":"library","Destination":"/tmp/example"}),
        ] {
            assert!(!allowed_request(&request));
        }
    }

    #[test]
    fn queue_items_reject_traversal_and_destination_fields() {
        let ok = vec![QueueItem { path: "NAS/资料/a.txt".into(), dir: false, size: 10, modified: 5 }];
        assert!(validate_queue_items(&ok).is_ok());
        for p in ["NAS/../a", "NAS/.hidden", "/NAS/a", "NAS\\a", "NAS/a:b", "NAS//a", ".ssh/key", "NAS/CON.txt"] {
            let bad = vec![QueueItem { path: p.into(), dir: false, size: 1, modified: 1 }];
            assert!(validate_queue_items(&bad).is_err(), "{p}");
        }
        assert!(validate_queue_items(&[]).is_err());
    }
}

#[derive(Debug, serde::Serialize, serde::Deserialize)]
#[serde(deny_unknown_fields)]
pub struct QueueItem {
    pub path: String,
    pub dir: bool,
    pub size: i64,
    pub modified: i64,
}

fn validate_queue_items(items: &[QueueItem]) -> Result<(), String> {
    if items.is_empty() || items.len() > 100 {
        return Err("每次可下载 1 至 100 项。".into());
    }
    for item in items {
        if item.size < 0 || item.path.is_empty() || item.path.len() > 4096
            || item.path.starts_with('/') || item.path.ends_with('/')
            || item.path.contains(['\\', ':', '\0', '\r', '\n'])
        {
            return Err("远端下载路径或大小无效。".into());
        }
        let parts: Vec<&str> = item.path.split('/').collect();
        if parts.len() > 256 {
            return Err("远端路径层级过深。".into());
        }
        for part in parts {
            if part.is_empty() || part == "." || part == ".." || part.starts_with('.')
                || part.ends_with('.') || part.trim() != part
            {
                return Err("远端路径包含无效或受保护的目录名。".into());
            }
            let lower = part.to_ascii_lowercase();
            let stem = lower.split('.').next().unwrap_or("");
            if matches!(stem, "con" | "prn" | "aux" | "nul") {
                return Err("远端路径包含保留名称。".into());
            }
        }
    }
    Ok(())
}

// queue_downloads is the only entry point that submits a local write target.
// Destination comes solely from the native folder picker. Both desktop hosts
// return true on success and null on picker cancel; errors reject the invoke.
#[tauri::command]
pub async fn queue_downloads(
    window: tauri::WebviewWindow,
    items: Vec<QueueItem>,
) -> Result<serde_json::Value, String> {
    use tauri_plugin_dialog::DialogExt;
    if window.label() != "settings" {
        return Err("Invalid window".into());
    }
    validate_queue_items(&items)?;
    tauri::async_runtime::spawn_blocking(move || {
        let Some(chosen) = window.dialog().file().blocking_pick_folder() else {
            return Ok(serde_json::Value::Null);
        };
        let dest = chosen.into_path().map_err(|_| "请选择本地磁盘上的普通文件夹。".to_owned())?;
        if dest.parent().is_none() || dest.parent() == Some(&dest) {
            return Err("请选择普通资料文件夹，不要直接选择磁盘根目录。".into());
        }
        let reply = exchange(&serde_json::json!({
            "Op": "localQueue",
            "Items": items,
            "Destination": dest.to_string_lossy(),
        }))?;
        if let Some(err) = reply.get("error").and_then(|v| v.as_str()) {
            return Err(err.to_string());
        }
        if reply.get("data").and_then(|v| v.as_bool()) == Some(true) {
            Ok(serde_json::Value::Bool(true))
        } else {
            Err("下载任务提交失败，请稍后重试。".into())
        }
    })
    .await
    .map_err(|e| e.to_string())?
}

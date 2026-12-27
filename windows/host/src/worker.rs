use serde_json::{json, Value};
use std::io::{Read, Write};
use std::os::windows::process::CommandExt;
use std::path::{Component, Path, Prefix};
use std::process::{Child, ChildStdin, ChildStdout, Command, Stdio};
use std::sync::mpsc::{self, Receiver, SyncSender};
use std::sync::{Arc, Mutex, MutexGuard, OnceLock};
use std::time::{Duration, Instant};
use tauri::window::{ProgressBarState, ProgressBarStatus};
use tauri_plugin_dialog::DialogExt;

const INPUT_LIMIT: usize = 2 * 1024 * 1024;
const OUTPUT_LIMIT: usize = 32 * 1024 * 1024;
const CREATE_NO_WINDOW: u32 = 0x0800_0000;
const SHUTDOWN_TIMEOUT: Duration = Duration::from_secs(5);

type LineResult = Result<Vec<u8>, ()>;

struct Session {
    id: u64,
    child: Child,
    stdin: ChildStdin,
    replies: Arc<Mutex<Receiver<LineResult>>>,
}

struct Worker {
    session: Option<Session>,
    stopped: bool,
    next_id: u64,
}

static WORKER: OnceLock<Mutex<Worker>> = OnceLock::new();
static IO_LOCK: OnceLock<Mutex<()>> = OnceLock::new();

fn worker() -> &'static Mutex<Worker> {
    WORKER.get_or_init(|| {
        Mutex::new(Worker {
            session: None,
            stopped: false,
            next_id: 0,
        })
    })
}

fn io_lock() -> &'static Mutex<()> {
    IO_LOCK.get_or_init(|| Mutex::new(()))
}

fn lock<T>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
    mutex
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
}

fn unavailable() -> String {
    "存储服务暂时不可用".to_string()
}

fn terminate(mut child: Child) {
    let _ = child.kill();
    let _ = child.wait();
}

fn terminate_session(session: Session) {
    let Session { child, stdin, .. } = session;
    drop(stdin);
    terminate(child);
}

fn read_line_limited(reader: &mut impl Read, limit: usize) -> LineResult {
    let mut line = Vec::new();
    let mut buffer = [0u8; 8192];

    loop {
        let count = reader.read(&mut buffer).map_err(|_| ())?;
        if count == 0 {
            return Err(());
        }

        let end = buffer[..count]
            .iter()
            .position(|byte| *byte == b'\n')
            .unwrap_or(count);

        if line.len().saturating_add(end) > limit {
            return Err(());
        }
        line.extend_from_slice(&buffer[..end]);

        if end < count {
            return Ok(line);
        }
    }
}

fn read_replies(mut stdout: ChildStdout, sender: SyncSender<LineResult>) {
    loop {
        let result = read_line_limited(&mut stdout, OUTPUT_LIMIT);
        let failed = result.is_err();
        if sender.send(result).is_err() || failed {
            break;
        }
    }
}

fn spawn_session() -> Result<Session, String> {
    let executable = std::env::current_exe()
        .ok()
        .and_then(|path| path.parent().map(|parent| parent.join("islet-storage.exe")))
        .ok_or_else(unavailable)?;

    let mut command = Command::new(executable);
    command
        .arg("--desktop-pipe")
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .creation_flags(CREATE_NO_WINDOW);

    let mut child = command.spawn().map_err(|_| unavailable())?;
    let stdin = match child.stdin.take() {
        Some(stdin) => stdin,
        None => {
            terminate(child);
            return Err(unavailable());
        }
    };
    let stdout = match child.stdout.take() {
        Some(stdout) => stdout,
        None => {
            terminate(child);
            return Err(unavailable());
        }
    };

    let (sender, replies) = mpsc::sync_channel(1);
    if std::thread::Builder::new()
        .name("islet-storage-reader".to_string())
        .spawn(move || read_replies(stdout, sender))
        .is_err()
    {
        terminate(child);
        return Err(unavailable());
    }

    Ok(Session {
        id: 0,
        child,
        stdin,
        replies: Arc::new(Mutex::new(replies)),
    })
}

fn discard_session(state: &mut Worker, id: u64) {
    if state.session.as_ref().map(|session| session.id) == Some(id) {
        if let Some(session) = state.session.take() {
            terminate_session(session);
        }
    }
}

fn send_blocking(request: Value) -> Result<Value, String> {
    let mut input = serde_json::to_vec(&request).map_err(|_| "请求无法序列化".to_string())?;
    if input.len() > INPUT_LIMIT {
        return Err("请求内容过大".to_string());
    }
    input.push(b'\n');

    let _serial = lock(io_lock());

    let (id, replies) = {
        let mut state = lock(worker());
        if state.stopped {
            return Err("存储服务已停止".to_string());
        }

        if state.session.is_none() {
            let mut session = spawn_session()?;
            state.next_id = state.next_id.wrapping_add(1);
            session.id = state.next_id;
            state.session = Some(session);
        }

        let session = state.session.as_mut().ok_or_else(unavailable)?;
        let id = session.id;
        let replies = Arc::clone(&session.replies);

        // 写入失败后不重放，避免重复执行有副作用的操作。
        if session.stdin.write_all(&input).is_err() || session.stdin.flush().is_err() {
            discard_session(&mut state, id);
            return Err(unavailable());
        }

        (id, replies)
    };

    let line = {
        let receiver = lock(&replies);
        receiver
            .recv_timeout(Duration::from_secs(45))
            .map_err(|_| ())
    };

    let line = match line {
        Ok(Ok(line)) => line,
        _ => {
            discard_session(&mut lock(worker()), id);
            return Err(unavailable());
        }
    };

    let response: Value = match serde_json::from_slice(&line) {
        Ok(response) => response,
        Err(_) => {
            discard_session(&mut lock(worker()), id);
            return Err("存储服务返回了无效数据".to_string());
        }
    };

    let object = match response.as_object() {
        Some(object) if object.len() == 1 => object,
        _ => {
            discard_session(&mut lock(worker()), id);
            return Err("存储服务返回了无效数据".to_string());
        }
    };

    if let Some(data) = object.get("data") {
        return Ok(data.clone());
    }

    match object.get("error").and_then(Value::as_str) {
        Some(message) => Err(message.to_string()),
        None => {
            discard_session(&mut lock(worker()), id);
            Err("存储服务返回了无效数据".to_string())
        }
    }
}

/// 启动长期存储子进程；不依赖窗口是否可见。
pub fn start() {
    {
        let mut state = lock(worker());
        state.stopped = false;
    }

    let _ = std::thread::Builder::new()
        .name("islet-storage-start".to_string())
        .spawn(|| {
            let mut state = lock(worker());
            if state.stopped || state.session.is_some() {
                return;
            }
            if let Ok(mut session) = spawn_session() {
                state.next_id = state.next_id.wrapping_add(1);
                session.id = state.next_id;
                state.session = Some(session);
            }
        });
}

/// 先关闭 stdin 让子进程卸载 WinFsp、取消下载，超时后仅终止该子进程。
pub fn stop() {
    let session = {
        let mut state = lock(worker());
        state.stopped = true;
        state.session.take()
    };

    let Some(session) = session else {
        return;
    };

    let Session {
        mut child,
        stdin,
        replies,
        ..
    } = session;
    drop(stdin);

    let deadline = Instant::now() + SHUTDOWN_TIMEOUT;
    let mut finished = false;

    while Instant::now() < deadline {
        match child.try_wait() {
            Ok(Some(_)) => {
                finished = true;
                break;
            }
            Ok(None) => std::thread::sleep(Duration::from_millis(50)),
            Err(_) => break,
        }
    }

    if !finished {
        terminate(child);
    }
    drop(replies);
}

pub async fn send(request: Value) -> Result<Value, String> {
    tauri::async_runtime::spawn_blocking(move || send_blocking(request))
        .await
        .map_err(|_| "后台任务执行失败".to_string())?
}

fn main_window(window: &tauri::WebviewWindow) -> Result<(), String> {
    if window.label() == "main" {
        Ok(())
    } else {
        Err("仅主窗口可执行此操作".to_string())
    }
}

fn validate_payload(payload: &Value) -> Result<(), String> {
    let object = payload
        .as_object()
        .ok_or_else(|| "请求必须为 JSON 对象".to_string())?;

    for (key, value) in object {
        let valid_type = match key.as_str() {
            "Op" | "Path" | "Code" | "Letter" | "Job" => value.is_string(),
            "Enabled" | "ConfirmSystemWrite" => value.is_boolean(),
            "Shares" => value.is_array(),
            "Offset" | "Size" | "Modified" => value.is_number(),
            _ => false,
        };

        if !valid_type {
            return Err(format!("请求字段无效：{key}"));
        }
    }

    // Restrict each command to its own fields. Relative paths belong inside
    // the library Code object. Local write destinations are native-only.
    let keys: &[&str] = match object.get("Op").and_then(Value::as_str) {
        Some("state" | "pairOnly" | "library" | "localTasks") => &["Code"],
        Some("apply") => &["Code", "Shares", "ConfirmSystemWrite"],
        Some("offer" | "fileList") => &["Path"],
        Some("filePreview") => &["Path", "Size", "Modified"],
        Some("filePoll") => &["Job", "Offset"],
        Some("fileCancel" | "fileDone") => &["Job"],
        Some("explorerSet") => &["Enabled", "Letter"],
        Some(
            "explorerState" | "explorerOpen" | "explorerRetry" | "pick" | "import" | "pause"
            | "downloadStatus",
        ) => &[],
        _ => return Err("不支持的操作".to_string()),
    };
    if object
        .keys()
        .any(|key| key != "Op" && !keys.contains(&key.as_str()))
    {
        return Err("请求字段与操作不匹配".to_string());
    }
    Ok(())
}

fn nonnegative_number(value: Option<&Value>) -> Option<u64> {
    let number = value?.as_f64()?;
    if number.is_finite() && number >= 0.0 {
        Some(number.min(u64::MAX as f64) as u64)
    } else {
        None
    }
}

fn update_taskbar(window: &tauri::WebviewWindow, data: &Value) {
    let state = data.get("State").and_then(Value::as_str);
    let progress = match state {
        Some("working") => {
            let bytes = nonnegative_number(data.get("Bytes"));
            let total = nonnegative_number(data.get("Total")).filter(|total| *total > 0);
            match (bytes, total) {
                (Some(bytes), Some(total)) => ProgressBarState {
                    status: Some(ProgressBarStatus::Normal),
                    progress: Some(((bytes as f64 * 100.0) / total as f64).min(100.0) as u64),
                },
                _ => ProgressBarState {
                    status: Some(ProgressBarStatus::Indeterminate),
                    progress: None,
                },
            }
        }
        Some("connecting") | Some("saving") | Some("canceling") => ProgressBarState {
            status: Some(ProgressBarStatus::Indeterminate),
            progress: None,
        },
        _ => ProgressBarState {
            status: Some(ProgressBarStatus::None),
            progress: None,
        },
    };

    let _ = window.set_progress_bar(progress);
}

#[tauri::command]
pub async fn request(window: tauri::WebviewWindow, payload: Value) -> Result<Value, String> {
    main_window(&window)?;
    validate_payload(&payload)?;
    if matches!(payload["Op"].as_str(), Some("pick" | "import")) {
        let importing = payload["Op"] == "import";
        let owner = window.clone();
        let result = tauri::async_runtime::spawn_blocking(move || {
            owner
                .dialog()
                .file()
                .set_parent(&owner)
                .blocking_pick_folder()
        })
        .await
        .map_err(|_| "无法打开文件夹选择窗口".to_string())?;
        let Some(selected) = result else {
            return Ok(Value::Null);
        };
        let selected = selected
            .into_path()
            .map_err(|_| "请选择本地目录".to_string())?;
        match selected.components().next() {
            Some(Component::Prefix(p))
                if matches!(p.kind(), Prefix::Disk(_)) && selected.is_absolute() => {}
            _ => return Err("请选择本机磁盘上的文件夹".into()),
        }
        return send(json!({"Op":if importing{"import"}else{"offer"},"Path":selected})).await;
    }

    let progress = payload["Op"] == "downloadStatus";
    let result = send(payload).await;
    if progress {
        update_taskbar(&window, result.as_ref().unwrap_or(&Value::Null));
    }
    result
}

fn reserved_name(name: &str) -> bool {
    let stem = name
        .split('.')
        .next()
        .unwrap_or_default()
        .to_ascii_uppercase();
    matches!(
        stem.as_str(),
        "CON"
            | "PRN"
            | "AUX"
            | "NUL"
            | "COM1"
            | "COM2"
            | "COM3"
            | "COM4"
            | "COM5"
            | "COM6"
            | "COM7"
            | "COM8"
            | "COM9"
            | "COM¹"
            | "COM²"
            | "COM³"
            | "LPT1"
            | "LPT2"
            | "LPT3"
            | "LPT4"
            | "LPT5"
            | "LPT6"
            | "LPT7"
            | "LPT8"
            | "LPT9"
            | "LPT¹"
            | "LPT²"
            | "LPT³"
    )
}

fn safe_basename(name: &str) -> Result<(), String> {
    if name.is_empty()
        || name.trim() != name
        || name.ends_with('.')
        || name.encode_utf16().count() > 255
        || name.chars().any(|ch| {
            ch.is_control() || matches!(ch, '<' | '>' | ':' | '"' | '/' | '\\' | '|' | '?' | '*')
        })
        || reserved_name(name)
    {
        return Err("远端文件名不是安全的 Windows 文件名".to_string());
    }
    Ok(())
}

fn validate_remote_path(path: &str) -> Result<&str, String> {
    if path.is_empty()
        || path.contains('\\')
        || path.contains(':')
        || path.chars().any(char::is_control)
    {
        return Err("远端路径无效".to_string());
    }

    let mut basename = None;
    for component in path.split('/') {
        if component.is_empty() || component == "." || component == ".." {
            return Err("远端路径必须是规范相对路径".to_string());
        }
        basename = Some(component);
    }

    let basename = basename.ok_or_else(|| "远端路径无效".to_string())?;
    safe_basename(basename)?;
    Ok(basename)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn only_save_dialog_can_choose_a_destination() {
        assert!(validate_payload(&json!({"Op":"fileList","Path":"NAS"})).is_ok());
        for value in [
            json!({"Op":"fileSave","Path":"NAS/file.txt"}),
            json!({"Op":"fileList","Destination":"C:/bad"}),
            json!({"Op":"fileList","destination":"C:/bad"}),
            json!({"Op":"state","oP":"fileSave"}),
            json!({"Op":"explorerSet","Enabled":"true"}),
            json!({"Op":"apply","Shares":{}}),
            json!({"Op":"localQueue"}),
            json!({"Op":"localTasks","Destination":"C:/bad"}),
            json!({"Op":"localTasks","destination":"C:/bad"}),
            json!({"Op":"localTasks","Path":"C:/bad"}),
            json!({"Op":"library","Path":"C:/bad"}),
            json!({"Op":"library","Shares":[]}),
            json!({"Op":"filePoll","Path":"C:/bad"}),
            json!({"Op":"queueDownloads"}),
        ] {
            assert!(validate_payload(&value).is_err());
        }
    }

    #[test]
    fn library_and_local_tasks_are_whitelisted_without_paths() {
        assert!(validate_payload(
            &json!({"Op":"library","Code":"{\"op\":\"search\",\"q\":\"x\"}"})
        )
        .is_ok());
        assert!(validate_payload(&json!({"Op":"localTasks","Code":"{\"op\":\"tasks\"}"})).is_ok());
        assert!(validate_payload(&json!({"Op":"localTasks"})).is_ok());
        assert!(validate_payload(&json!({"Op":"localTasks","Code":42})).is_err());
    }

    #[test]
    fn queue_download_items_reject_traversal_and_bad_size() {
        let ok = vec![QueueDownloadItem {
            path: "NAS/资料/a.txt".into(),
            dir: false,
            size: 12,
            modified: 100,
        }];
        assert!(validate_queue_items(&ok).is_ok());
        for bad in [
            "NAS/../x",
            "../NAS/a",
            "NAS\\a",
            "NAS//a",
            ".hidden/a",
            "NAS/.ssh/id_rsa",
            "NAS/C:/x",
            "/NAS/a",
            "NAS/a/",
        ] {
            let items = vec![QueueDownloadItem {
                path: bad.into(),
                dir: false,
                size: 1,
                modified: 1,
            }];
            assert!(validate_queue_items(&items).is_err(), "{bad}");
        }
        assert!(validate_queue_items(&[]).is_err());
    }

    #[test]
    fn remote_file_has_a_safe_suggested_name() {
        assert_eq!(
            validate_remote_path("工作电脑/D/资料 1.txt"),
            Ok("资料 1.txt")
        );
        for bad in [
            "",
            "盘/",
            "/根/1",
            "NAS/../file",
            "NAS/./x",
            "NAS//y",
            "NAS/a:b",
            r"NAS\file",
            "NAS/CON.txt",
            "NAS/nul",
            "NAS/file.",
            "NAS/a\nb",
        ] {
            assert!(validate_remote_path(bad).is_err(), "{bad:?}");
        }
    }
}

#[tauri::command]
pub async fn save_remote(
    window: tauri::WebviewWindow,
    path: String,
    size: i64,
    modified: i64,
) -> Result<Value, String> {
    main_window(&window)?;
    if size < 0 {
        return Err("文件大小无效".to_string());
    }

    let basename = validate_remote_path(&path)?.to_string();
    let dialog_window = window.clone();

    // 原生对话框会阻塞，必须放在阻塞线程中。
    let selected = tauri::async_runtime::spawn_blocking(move || {
        dialog_window
            .dialog()
            .file()
            .set_parent(&dialog_window)
            .set_file_name(basename)
            .blocking_save_file()
    })
    .await
    .map_err(|_| "文件对话框执行失败".to_string())?;

    let Some(selected) = selected else {
        return Ok(Value::Null);
    };

    let destination = selected
        .into_path()
        .map_err(|_| "无法使用所选保存路径".to_string())?;

    let local_drive = matches!(
        destination.components().next(),
        Some(Component::Prefix(prefix)) if matches!(prefix.kind(),Prefix::Disk(_) | Prefix::VerbatimDisk(_))
    );
    if !destination.is_absolute() || !local_drive {
        return Err("必须选择本机绝对路径".to_string());
    }

    let destination = destination
        .to_str()
        .ok_or_else(|| "保存路径不是有效 Unicode".to_string())?
        .to_string();

    // Destination 只能由原生对话框产生，不能由前端传入。
    send(json!({
        "Op": "fileSave",
        "Path": path,
        "Size": size,
        "Modified": modified,
        "Destination": destination
    }))
    .await
}

#[derive(Debug, serde::Serialize, serde::Deserialize)]
#[serde(deny_unknown_fields)]
pub struct QueueDownloadItem {
    pub path: String,
    pub dir: bool,
    pub size: i64,
    pub modified: i64,
}

fn validate_queue_item(item: &QueueDownloadItem) -> Result<(), String> {
    if item.size < 0
        || item.path.is_empty()
        || item.path.len() > 4096
        || item.path.starts_with('/')
        || item.path.ends_with('/')
        || item.path.contains(['\\', ':', '\0', '\r', '\n'])
    {
        return Err("远端下载路径或大小无效".into());
    }
    let mut count = 0;
    for part in item.path.split('/') {
        count += 1;
        if part.is_empty()
            || part == "."
            || part == ".."
            || part.starts_with('.')
            || part.trim() != part
            || part.ends_with('.')
        {
            return Err("远端路径包含无效或受保护的目录名".into());
        }
    }
    if count > 256 {
        return Err("远端路径层级过深".into());
    }
    Ok(())
}

fn validate_queue_items(items: &[QueueDownloadItem]) -> Result<(), String> {
    if items.is_empty() || items.len() > 100 {
        return Err("每次可下载 1 至 100 项".into());
    }
    for item in items {
        validate_queue_item(item)?;
    }
    Ok(())
}

fn is_local_drive_folder(dest: &Path) -> bool {
    if !dest.is_absolute() || dest.parent().is_none() || dest.parent() == Some(dest) {
        return false;
    }
    if !matches!(
        dest.components().next(),
        Some(Component::Prefix(prefix))
            if matches!(prefix.kind(), Prefix::Disk(_) | Prefix::VerbatimDisk(_))
    ) {
        return false;
    }
    // Reject symlink components here; Go worker also verifies canonical path
    // equality and native hidden/system/reparse attributes before any write.
    let mut cur = std::path::PathBuf::new();
    for part in dest.components() {
        cur.push(part.as_os_str());
        if let Ok(meta) = std::fs::symlink_metadata(&cur) {
            if meta.file_type().is_symlink() {
                return false;
            }
        }
    }
    true
}

#[tauri::command]
pub async fn queue_downloads(
    window: tauri::WebviewWindow,
    items: Vec<QueueDownloadItem>,
) -> Result<Value, String> {
    main_window(&window)?;
    validate_queue_items(&items)?;

    let dialog_window = window.clone();
    let chosen = tauri::async_runtime::spawn_blocking(move || {
        dialog_window
            .dialog()
            .file()
            .set_parent(&dialog_window)
            .blocking_pick_folder()
    })
    .await
    .map_err(|_| "无法打开文件夹选择窗口".to_string())?;

    let Some(chosen) = chosen else {
        return Ok(Value::Null);
    };
    let dest = chosen
        .into_path()
        .map_err(|_| "请选择本地磁盘上的普通文件夹".to_string())?;
    if !is_local_drive_folder(&dest) {
        return Err("请选择本机磁盘上的普通文件夹（不能是符号链接或网络路径）".into());
    }
    let dest_str = dest
        .to_str()
        .ok_or_else(|| "保存路径不是有效 Unicode".to_string())?
        .to_string();

    // Destination 只能来自原生目录选择框，前端无法指定本机写入位置。
    send(json!({
        "Op": "localQueue",
        "Destination": dest_str,
        "Items": items,
    }))
    .await
}

use serde_json::json;
use windows_registry::CURRENT_USER;

const STARTUP_RUN_KEY: &str = r"Software\Microsoft\Windows\CurrentVersion\Run";
const STARTUP_APPROVED_KEY: &str =
    r"Software\Microsoft\Windows\CurrentVersion\Explorer\StartupApproved\Run";
const MENU_DIRECTORY_KEY: &str = r"Software\Classes\Directory\shell\IsletDrive.Share";
const MENU_BACKGROUND_KEY: &str = r"Software\Classes\Directory\Background\shell\IsletDrive.Share";

const STARTUP_NAME: &str = "IsletDrive";
const MENU_LABEL: &str = "用书匣共享此文件夹…";
const LEGACY_MENU_LABEL: &str = "用屿盘共享此文件夹…";
const MENU_ICON_NAME: &str = "Icon";
const MENU_MULTI_SELECT_MODEL: &str = "MultiSelectModel";
const MENU_MULTI_SELECT_SINGLE: &str = "Single";
const MENU_TARGET_FILE: &str = "%1";
const MENU_TARGET_BACKGROUND: &str = "%V";

const MENU_LOCATIONS: [(&str, &str); 2] = [
    (MENU_DIRECTORY_KEY, MENU_TARGET_FILE),
    (MENU_BACKGROUND_KEY, MENU_TARGET_BACKGROUND),
];

#[tauri::command]
pub fn preferences(window: tauri::WebviewWindow) -> Result<serde_json::Value, String> {
    ensure_main(&window)?;
    let exe = current_exe_string()?;
    migrate_legacy_menu_labels(&exe);
    Ok(snapshot(&exe))
}

#[tauri::command]
pub fn preference(
    window: tauri::WebviewWindow,
    key: String,
    enabled: bool,
) -> Result<serde_json::Value, String> {
    ensure_main(&window)?;
    let exe = current_exe_string()?;

    match key.as_str() {
        "startup" if enabled => enable_startup(&exe)?,
        "startup" => disable_startup(&exe)?,
        "menu" if enabled => enable_menu(&exe)?,
        "menu" => disable_menu(&exe)?,
        _ => return Err("无效的设置项".to_string()),
    }

    Ok(snapshot(&exe))
}

fn ensure_main(window: &tauri::WebviewWindow) -> Result<(), String> {
    if window.label() == "main" {
        Ok(())
    } else {
        Err("仅主窗口可修改设置".to_string())
    }
}

/// The document cannot supply a URL, program name or command-line arguments.
#[tauri::command]
pub fn open_winfsp_repository(window: tauri::WebviewWindow) -> Result<(), String> {
    ensure_main(&window)?;
    let action: Vec<u16> = "open\0".encode_utf16().collect();
    let url: Vec<u16> = "https://github.com/winfsp/winfsp\0"
        .encode_utf16()
        .collect();
    // SAFETY: both strings are static content, NUL-terminated, and live until return.
    let result = unsafe {
        shell_execute(
            std::ptr::null_mut(),
            action.as_ptr(),
            url.as_ptr(),
            std::ptr::null(),
            std::ptr::null(),
            1,
        )
    };
    if result as isize <= 32 {
        return Err("无法打开 WinFsp 仓库，请复制链接到浏览器。".into());
    }
    Ok(())
}

fn current_exe_string() -> Result<String, String> {
    let exe = std::env::current_exe().map_err(|_| "无法获取程序路径".to_string())?;
    if exe.is_absolute() {
        return Ok(exe.to_string_lossy().into_owned());
    }
    let cwd = std::env::current_dir().map_err(|_| "无法获取程序路径".to_string())?;
    Ok(cwd.join(exe).to_string_lossy().into_owned())
}

fn snapshot(exe: &str) -> serde_json::Value {
    json!({
        "startup": startup_enabled(exe),
        "menu": menu_enabled(exe),
    })
}

fn startup_command_for(exe: &str) -> String {
    format!("\"{}\" --autostart", exe)
}

fn menu_icon_for(exe: &str) -> String {
    format!("\"{}\",0", exe)
}

fn menu_command_for(exe: &str, target: &str) -> String {
    format!("\"{}\" --share-folder \"{}\"", exe, target)
}

fn menu_label_matches(value: &str) -> bool {
    value == MENU_LABEL || value == LEGACY_MENU_LABEL
}

/// A legacy context-menu label is upgraded automatically only when every
/// value we own already matches this installation's exact, complete record.
/// Partial, customized or foreign menu entries are never touched.
fn legacy_menu_label_can_upgrade(values: &MenuValues<'_>, exe: &str, target: &str) -> bool {
    if !values.exists || values.label != Some(LEGACY_MENU_LABEL) {
        return false;
    }
    let expected_icon = menu_icon_for(exe);
    let expected_command = menu_command_for(exe, target);
    values.icon == Some(expected_icon.as_str())
        && values.multiselect == Some(MENU_MULTI_SELECT_SINGLE)
        && values.command == Some(expected_command.as_str())
}

fn snapshot_values<'a>(snapshot: &'a MenuSnapshot) -> MenuValues<'a> {
    MenuValues {
        exists: snapshot.exists,
        label: snapshot.label.as_deref(),
        icon: snapshot.icon.as_deref(),
        multiselect: snapshot.multiselect.as_deref(),
        command: snapshot.command.as_deref(),
    }
}

/// Best-effort upgrade of the default value (label) of already-enabled menu
/// keys. Never creates a key, never modifies command/icon/multiselect or any
/// unknown value, and never adds or removes subkeys.
fn migrate_legacy_menu_labels(exe: &str) {
    let mut changed = false;
    for &(path, target) in &MENU_LOCATIONS {
        let snapshot = read_menu_snapshot(path);
        if !legacy_menu_label_can_upgrade(&snapshot_values(&snapshot), exe, target) {
            continue;
        }
        // Open only (no creation) with write access and re-verify the default
        // value on the same handle before writing to avoid racing user edits.
        let Ok(key) = CURRENT_USER.options().write().open(path) else {
            continue;
        };
        if key.get_string("").ok().as_deref() != Some(LEGACY_MENU_LABEL) {
            continue;
        }
        if key.set_string("", MENU_LABEL).is_ok() {
            changed = true;
        }
    }
    if changed {
        notify_shell();
    }
}

fn startup_matches(value: &str, exe: &str) -> bool {
    value == startup_command_for(exe)
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum StartupEntry {
    Absent,
    Ours,
    Foreign,
}

fn startup_entry(exe: &str) -> StartupEntry {
    let Ok(key) = CURRENT_USER.open(STARTUP_RUN_KEY) else {
        return StartupEntry::Absent;
    };
    if key.get_value(STARTUP_NAME).is_err() {
        return StartupEntry::Absent;
    }
    match key.get_string(STARTUP_NAME) {
        Ok(value) if startup_matches(&value, exe) => StartupEntry::Ours,
        _ => StartupEntry::Foreign,
    }
}

fn startup_approved_disabled() -> bool {
    CURRENT_USER.open(STARTUP_APPROVED_KEY).is_ok_and(|key| {
        key.get_value(STARTUP_NAME)
            .is_ok_and(|value| matches!(value.first(), Some(3 | 7)))
    })
}

fn startup_enabled(exe: &str) -> bool {
    startup_entry(exe) == StartupEntry::Ours && !startup_approved_disabled()
}

fn enable_startup(exe: &str) -> Result<(), String> {
    if startup_entry(exe) == StartupEntry::Foreign {
        return Err("启动项已指向其他路径的程序，未修改".to_string());
    }
    if startup_approved_disabled() {
        return Err("系统已禁用开机启动，请到“启动设置”中手动开启".to_string());
    }

    let value = startup_command_for(exe);
    let key = CURRENT_USER
        .create(STARTUP_RUN_KEY)
        .map_err(|_| "无法写入开机启动项，请检查权限".to_string())?;
    key.set_string(STARTUP_NAME, value.as_str())
        .map_err(|_| "无法写入开机启动项，请检查权限".to_string())?;
    Ok(())
}

fn disable_startup(exe: &str) -> Result<(), String> {
    match startup_entry(exe) {
        StartupEntry::Absent => Ok(()),
        StartupEntry::Foreign => Err("启动项已指向其他路径的程序，未修改".to_string()),
        StartupEntry::Ours => {
            let key = CURRENT_USER
                .create(STARTUP_RUN_KEY)
                .map_err(|_| "无法删除开机启动项，请检查权限".to_string())?;
            key.remove_value(STARTUP_NAME)
                .map_err(|_| "无法删除开机启动项，请检查权限".to_string())?;
            Ok(())
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum MenuState {
    Missing,
    Matching,
    Incomplete,
    Conflict,
}

#[derive(Debug, Clone, Copy)]
struct MenuValues<'a> {
    exists: bool,
    label: Option<&'a str>,
    icon: Option<&'a str>,
    multiselect: Option<&'a str>,
    command: Option<&'a str>,
}

fn classify_menu(values: MenuValues<'_>, exe: &str, target: &str) -> MenuState {
    if !values.exists {
        return MenuState::Missing;
    }

    let expected_icon = menu_icon_for(exe);
    let expected_command = menu_command_for(exe, target);
    let mut complete = true;

    match values.label {
        Some(value) if !menu_label_matches(value) => return MenuState::Conflict,
        Some(_) => {}
        None => complete = false,
    }
    match values.icon {
        Some(value) if value != expected_icon.as_str() => return MenuState::Conflict,
        Some(_) => {}
        None => complete = false,
    }
    match values.multiselect {
        Some(value) if value != MENU_MULTI_SELECT_SINGLE => return MenuState::Conflict,
        Some(_) => {}
        None => complete = false,
    }
    match values.command {
        Some(value) if value != expected_command.as_str() => return MenuState::Conflict,
        Some(_) => {}
        None => complete = false,
    }

    if complete {
        MenuState::Matching
    } else {
        MenuState::Incomplete
    }
}

#[derive(Debug, Default)]
struct MenuSnapshot {
    exists: bool,
    label: Option<String>,
    icon: Option<String>,
    multiselect: Option<String>,
    command: Option<String>,
}

fn read_menu_snapshot(path: &str) -> MenuSnapshot {
    let Ok(root) = CURRENT_USER.open(path) else {
        return MenuSnapshot::default();
    };
    let command_path = format!("{path}\\command");
    let command = CURRENT_USER
        .open(command_path.as_str())
        .ok()
        .and_then(|key| key.get_string("").ok());

    MenuSnapshot {
        exists: true,
        label: root.get_string("").ok(),
        icon: root.get_string(MENU_ICON_NAME).ok(),
        multiselect: root.get_string(MENU_MULTI_SELECT_MODEL).ok(),
        command,
    }
}

fn read_menu_pair() -> [MenuSnapshot; 2] {
    [
        read_menu_snapshot(MENU_DIRECTORY_KEY),
        read_menu_snapshot(MENU_BACKGROUND_KEY),
    ]
}

fn menu_state(snapshot: &MenuSnapshot, exe: &str, target: &str) -> MenuState {
    classify_menu(snapshot_values(snapshot), exe, target)
}

fn has_menu_conflict(snapshots: &[MenuSnapshot; 2], exe: &str) -> bool {
    menu_state(&snapshots[0], exe, MENU_TARGET_FILE) == MenuState::Conflict
        || menu_state(&snapshots[1], exe, MENU_TARGET_BACKGROUND) == MenuState::Conflict
}

fn menu_enabled(exe: &str) -> bool {
    let [directory, background] = read_menu_pair();
    menu_state(&directory, exe, MENU_TARGET_FILE) == MenuState::Matching
        && menu_state(&background, exe, MENU_TARGET_BACKGROUND) == MenuState::Matching
}

fn write_menu_location(path: &str, exe: &str, target: &str) -> Result<(), String> {
    let key = CURRENT_USER
        .create(path)
        .map_err(|_| "无法写入资源管理器菜单，请检查权限".to_string())?;
    let icon = menu_icon_for(exe);
    let command_value = menu_command_for(exe, target);

    key.set_string("", MENU_LABEL)
        .map_err(|_| "无法写入资源管理器菜单，请检查权限".to_string())?;
    key.set_string(MENU_ICON_NAME, icon.as_str())
        .map_err(|_| "无法写入资源管理器菜单，请检查权限".to_string())?;
    key.set_string(MENU_MULTI_SELECT_MODEL, MENU_MULTI_SELECT_SINGLE)
        .map_err(|_| "无法写入资源管理器菜单，请检查权限".to_string())?;

    let command_path = format!("{path}\\command");
    let command_key = CURRENT_USER
        .create(command_path.as_str())
        .map_err(|_| "无法写入资源管理器菜单，请检查权限".to_string())?;
    command_key
        .set_string("", command_value.as_str())
        .map_err(|_| "无法写入资源管理器菜单，请检查权限".to_string())?;
    Ok(())
}

fn enable_menu(exe: &str) -> Result<(), String> {
    let snapshots = read_menu_pair();
    if has_menu_conflict(&snapshots, exe) {
        return Err("菜单项已指向其他路径的程序，未修改".to_string());
    }

    let result: Result<(), String> = (|| {
        write_menu_location(MENU_DIRECTORY_KEY, exe, MENU_TARGET_FILE)?;
        write_menu_location(MENU_BACKGROUND_KEY, exe, MENU_TARGET_BACKGROUND)?;
        Ok(())
    })();
    notify_shell();
    result
}

fn disable_menu(exe: &str) -> Result<(), String> {
    let snapshots = read_menu_pair();
    if has_menu_conflict(&snapshots, exe) {
        return Err("菜单项已指向其他路径的程序，未修改".to_string());
    }

    let mut changed = false;
    let result: Result<(), String> = (|| {
        for (index, &(path, _)) in MENU_LOCATIONS.iter().enumerate() {
            if snapshots[index].exists {
                CURRENT_USER
                    .remove_tree(path)
                    .map_err(|_| "无法删除资源管理器菜单，请检查权限".to_string())?;
                changed = true;
            }
        }
        Ok(())
    })();

    if changed {
        notify_shell();
    }
    result
}

#[link(name = "shell32")]
unsafe extern "system" {
    #[link_name = "ShellExecuteW"]
    fn shell_execute(
        window: *mut std::ffi::c_void,
        operation: *const u16,
        file: *const u16,
        parameters: *const u16,
        directory: *const u16,
        show: i32,
    ) -> *mut std::ffi::c_void;

    #[link_name = "SHChangeNotify"]
    fn shell_change_notify(
        event_id: i32,
        flags: u32,
        item1: *const std::ffi::c_void,
        item2: *const std::ffi::c_void,
    );
}

fn notify_shell() {
    const SHCNE_ASSOCCHANGED: i32 = 0x0800_0000;
    const SHCNF_IDLIST: u32 = 0;
    unsafe {
        shell_change_notify(
            SHCNE_ASSOCCHANGED,
            SHCNF_IDLIST,
            std::ptr::null(),
            std::ptr::null(),
        );
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const EXE: &str = r"C:\Program Files\Islet Drive\islet.exe";

    #[test]
    fn commands_are_exact() {
        assert_eq!(
            startup_command_for(EXE),
            r#""C:\Program Files\Islet Drive\islet.exe" --autostart"#
        );
        assert_eq!(
            menu_icon_for(EXE),
            r#""C:\Program Files\Islet Drive\islet.exe",0"#
        );
        assert_eq!(
            menu_command_for(EXE, MENU_TARGET_FILE),
            r#""C:\Program Files\Islet Drive\islet.exe" --share-folder "%1""#
        );
        assert_eq!(
            menu_command_for(EXE, MENU_TARGET_BACKGROUND),
            r#""C:\Program Files\Islet Drive\islet.exe" --share-folder "%V""#
        );
        assert_eq!(MENU_LABEL, "用书匣共享此文件夹…");
        assert!(menu_label_matches(LEGACY_MENU_LABEL));
    }

    fn command_for_other_exe() -> String {
        menu_command_for(r"C:\Other\islet-desktop.exe", MENU_TARGET_FILE)
    }

    #[test]
    fn legacy_menu_label_upgrade_requires_complete_exact_match() {
        let icon = menu_icon_for(EXE);
        let command = menu_command_for(EXE, MENU_TARGET_FILE);
        let mut values = MenuValues {
            exists: true,
            label: Some(LEGACY_MENU_LABEL),
            icon: Some(icon.as_str()),
            multiselect: Some(MENU_MULTI_SELECT_SINGLE),
            command: Some(command.as_str()),
        };

        assert!(legacy_menu_label_can_upgrade(&values, EXE, MENU_TARGET_FILE));
        assert_eq!(
            classify_menu(values, EXE, MENU_TARGET_FILE),
            MenuState::Matching
        );
        // Only the label is changed by migration; the icon/command remain exact.
        values.label = Some(MENU_LABEL);
        assert!(!legacy_menu_label_can_upgrade(&values, EXE, MENU_TARGET_FILE));

        // Missing or partial entries are never upgraded into a full menu.
        for label in [None, Some("用别的工具共享"), Some("用屿盘共享此文件夹… ")] {
            let other_label = MenuValues {
                label,
                ..values
            };
            // With a non-legacy label, classification decides conflict/missing.
            assert_eq!(
                legacy_menu_label_can_upgrade(&other_label, EXE, MENU_TARGET_FILE),
                false
            );
        }

        let legacy = MenuValues {
            label: Some(LEGACY_MENU_LABEL),
            ..values
        };
        assert!(!legacy_menu_label_can_upgrade(
            &MenuValues { icon: None, ..legacy },
            EXE,
            MENU_TARGET_FILE
        ));
        assert!(!legacy_menu_label_can_upgrade(
            &MenuValues {
                command: Some(command_for_other_exe().as_str()),
                ..legacy
            },
            EXE,
            MENU_TARGET_FILE
        ));
        assert!(!legacy_menu_label_can_upgrade(
            &MenuValues {
                multiselect: None,
                ..legacy
            },
            EXE,
            MENU_TARGET_FILE
        ));
        assert!(!legacy_menu_label_can_upgrade(
            &MenuValues { exists: false, ..legacy },
            EXE,
            MENU_TARGET_FILE
        ));
        // Different target token (background vs directory) is not accepted.
        assert!(!legacy_menu_label_can_upgrade(
            &legacy,
            EXE,
            MENU_TARGET_BACKGROUND
        ));
    }

    #[test]
    fn registry_paths_are_exact() {
        assert_eq!(
            STARTUP_RUN_KEY,
            r"Software\Microsoft\Windows\CurrentVersion\Run"
        );
        assert_eq!(
            STARTUP_APPROVED_KEY,
            r"Software\Microsoft\Windows\CurrentVersion\Explorer\StartupApproved\Run"
        );
        assert_eq!(
            MENU_DIRECTORY_KEY,
            r"Software\Classes\Directory\shell\IsletDrive.Share"
        );
        assert_eq!(
            MENU_BACKGROUND_KEY,
            r"Software\Classes\Directory\Background\shell\IsletDrive.Share"
        );
    }

    #[test]
    fn startup_matching_is_strict() {
        let value = startup_command_for(EXE);
        assert!(startup_matches(&value, EXE));
        assert!(!startup_matches(&value, r"C:\Other\islet.exe"));
        assert!(!startup_matches(
            r#"C:\Program Files\Islet Drive\islet.exe --autostart"#,
            EXE
        ));
    }

    #[test]
    fn menu_classification_is_strict() {
        let icon = menu_icon_for(EXE);
        let command = menu_command_for(EXE, MENU_TARGET_FILE);
        let matching = MenuValues {
            exists: true,
            label: Some(MENU_LABEL),
            icon: Some(icon.as_str()),
            multiselect: Some(MENU_MULTI_SELECT_SINGLE),
            command: Some(command.as_str()),
        };

        assert_eq!(
            classify_menu(matching, EXE, MENU_TARGET_FILE),
            MenuState::Matching
        );
        assert_eq!(
            classify_menu(
                MenuValues {
                    exists: false,
                    ..matching
                },
                EXE,
                MENU_TARGET_FILE
            ),
            MenuState::Missing
        );
        assert_eq!(
            classify_menu(
                MenuValues {
                    command: None,
                    ..matching
                },
                EXE,
                MENU_TARGET_FILE
            ),
            MenuState::Incomplete
        );

        let other_icon = menu_icon_for(r"C:\Other\islet.exe");
        assert_eq!(
            classify_menu(
                MenuValues {
                    icon: Some(other_icon.as_str()),
                    ..matching
                },
                EXE,
                MENU_TARGET_FILE
            ),
            MenuState::Conflict
        );

        let background_command = menu_command_for(EXE, MENU_TARGET_BACKGROUND);
        assert_eq!(
            classify_menu(
                MenuValues {
                    command: Some(background_command.as_str()),
                    ..matching
                },
                EXE,
                MENU_TARGET_FILE
            ),
            MenuState::Conflict
        );
        assert_eq!(
            classify_menu(
                MenuValues {
                    command: Some(background_command.as_str()),
                    ..matching
                },
                EXE,
                MENU_TARGET_BACKGROUND
            ),
            MenuState::Matching
        );
    }
}

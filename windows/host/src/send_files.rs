//! Trusted native file staging and token-based chunked reading for Folio delivery.
//!
//! Only native code calls `stage(Vec<PathBuf>)`; the webview never supplies a
//! path. `take_send_files` validates and walks staged paths on a blocking worker,
//! returning relative paths and random opaque tokens for regular files only.
//! Token TTL is 7 days (matching center offline queue / retention lifetime).
//! Live tokens themselves stay strictly in this running process memory; explicit
//! `release_send_files` and window destruction clear tokens immediately. To resume
//! offline queues across restarts, `park_send_files` stores a private, authenticated
//! 7-day ticket containing only selected path/identity snapshots and a binding
//! digest (never plaintext tokens or pairing secrets) under app_local_data_dir.
//! `read_send_chunk` never holds a file handle open between calls: each read
//! re-opens the stored canonical path with link protection and verifies volume,
//! file identity, size and mtime against the snapshot taken at `take` time.

use hmac::{Hmac, Mac};
use serde::{Deserialize, Serialize};
use sha2::Sha256;
use std::collections::{HashMap, HashSet};
use std::fs::{self, File, OpenOptions};
use std::path::{Component, Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Mutex, MutexGuard, OnceLock};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

const WINDOW_MAC: &str = "settings";
const WINDOW_WIN: &str = "main";

const MAX_TOP_ITEMS: usize = 100;
const MAX_ROOT_ENTRIES: usize = 2500;
const MAX_DEPTH: usize = 32; // components; path has at most 31 '/'
const MAX_REL_PATH_BYTES: usize = 1024;
const MAX_CHUNK: u64 = 768 * 1024;
const MAX_ROOT_BYTES: u64 = 64 << 30; // 64 GiB per top-level item (no per-file cap)
const MAX_TOKENS: usize = 100_000;

const PENDING_TTL: Duration = Duration::from_secs(5 * 60);
const TOKEN_TTL: Duration = Duration::from_secs(7 * 24 * 60 * 60); // align with center 7-day retention
const MAX_RELEASE_BATCH: usize = 4096;

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
pub struct PickedFile {
    pub path: String,
    pub size: u64,
    pub dir: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub token: Option<String>,
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
pub struct TakeResult {
    pub files: Vec<PickedFile>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
}

struct PendingStage {
    paths: Vec<PathBuf>,
    created: Instant,
    generation: u64,
    overflow: bool,
}

#[derive(Clone)]
struct TokenRecord {
    open_path: PathBuf,      // canonical, symlink-free path to reopen
    canonical_root: PathBuf, // root containment prefix (for directories)
    size: u64,
    modified: SystemTime,
    identity: FileIdentity,
    last_used: Instant,
}

struct Registry {
    pending: Option<PendingStage>,
    tokens: HashMap<String, TokenRecord>,
    generation: u64,
}

static REGISTRY: OnceLock<Mutex<Registry>> = OnceLock::new();
static DESTROY_WATCHED: OnceLock<Mutex<HashSet<String>>> = OnceLock::new();
static CLEANUP_STARTED: OnceLock<()> = OnceLock::new();
static STOP_CLEANUP: AtomicBool = AtomicBool::new(false);

fn lock_registry() -> MutexGuard<'static, Registry> {
    REGISTRY
        .get_or_init(|| {
            Mutex::new(Registry {
                pending: None,
                tokens: HashMap::new(),
                generation: 1,
            })
        })
        .lock()
        .unwrap_or_else(|e| e.into_inner())
}

fn expected_window() -> &'static str {
    if cfg!(target_os = "macos") {
        WINDOW_MAC
    } else {
        WINDOW_WIN
    }
}

/// Native-only entry point: store paths for later background validation.
pub fn stage(paths: Vec<PathBuf>) {
    if paths.is_empty() {
        return;
    }
    ensure_cleanup_thread();
    let mut guard = lock_registry();
    guard.generation = guard.generation.wrapping_add(1).max(1);
    let generation = guard.generation;
    let mut overflow = paths.len() > MAX_TOP_ITEMS;
    let mut next: Vec<PathBuf> = paths.into_iter().take(MAX_TOP_ITEMS).collect();
    if let Some(prev) = guard.pending.take() {
        if prev.created.elapsed() < PENDING_TTL {
            for p in prev.paths {
                if next.len() >= MAX_TOP_ITEMS {
                    overflow = true;
                    break;
                }
                if !next.contains(&p) {
                    next.push(p);
                }
            }
            overflow |= prev.overflow;
        }
    }
    guard.pending = Some(PendingStage {
        paths: next,
        created: Instant::now(),
        generation,
        overflow,
    });
}

fn ensure_cleanup_thread() {
    CLEANUP_STARTED.get_or_init(|| {
        std::thread::spawn(|| loop {
            std::thread::sleep(Duration::from_secs(60));
            if STOP_CLEANUP.load(Ordering::Relaxed) {
                break;
            }
            let mut guard = lock_registry();
            let now = Instant::now();
            if guard
                .pending
                .as_ref()
                .is_some_and(|p| now.duration_since(p.created) >= PENDING_TTL)
            {
                guard.pending = None;
            }
            guard
                .tokens
                .retain(|_, t| now.duration_since(t.last_used) < TOKEN_TTL);
            drop(guard);
            // On-disk ticket maintenance is strictly cache-driven: only directories
            // whose cached earliest expiry or tmp-part cleanup deadline has arrived
            // are touched. When nothing is due, zero disk I/O is performed.
            sweep_due_cached_stores_at(now_unix_ms());
        });
    });
}

/// Release everything (called on process exit if desired; OS closes handles too).
#[allow(dead_code)]
pub fn clear_all() {
    STOP_CLEANUP.store(true, Ordering::Relaxed);
    let mut guard = lock_registry();
    guard.pending = None;
    guard.tokens.clear();
}

fn ensure_destroy_watch<R: tauri::Runtime>(window: &tauri::WebviewWindow<R>) {
    if window.label() != expected_window() {
        return;
    }
    let label = window.label().to_owned();
    {
        let mut set = DESTROY_WATCHED
            .get_or_init(|| Mutex::new(HashSet::new()))
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        if !set.insert(label) {
            return;
        }
    }
    window.on_window_event(move |event| {
        if matches!(event, tauri::WindowEvent::Destroyed) {
            let mut guard = lock_registry();
            guard.pending = None;
            guard.tokens.clear();
        }
    });
}

#[tauri::command]
pub async fn take_send_files(window: tauri::WebviewWindow) -> Result<TakeResult, String> {
    ensure_destroy_watch(&window);
    let label = window.label().to_owned();
    tauri::async_runtime::spawn_blocking(move || take_for_window(&label))
        .await
        .map_err(|_| "读取本机文件候选失败，请重试。".to_string())?
}

fn take_for_window(label: &str) -> Result<TakeResult, String> {
    if label != expected_window() {
        return Err("此窗口无权读取原生文件候选".to_string());
    }
    ensure_cleanup_thread();
    let (paths, generation, mut overflow) = {
        let mut guard = lock_registry();
        let Some(p) = guard.pending.take() else {
            return Ok(TakeResult {
                files: Vec::new(),
                error: None,
            });
        };
        if p.created.elapsed() >= PENDING_TTL {
            return Ok(TakeResult {
                files: Vec::new(),
                error: Some("所选文件已过期，请重新通过右键菜单发送。".to_string()),
            });
        }
        (p.paths, p.generation, p.overflow)
    };

    std::thread::sleep(Duration::from_millis(100));
    let mut merged = paths;
    {
        let mut guard = lock_registry();
        if let Some(next) = guard.pending.take() {
            if next.generation > generation && next.created.elapsed() < PENDING_TTL {
                overflow |= next.overflow;
                for p in next.paths {
                    if merged.len() >= MAX_TOP_ITEMS {
                        overflow = true;
                        break;
                    }
                    if !merged.contains(&p) {
                        merged.push(p);
                    }
                }
            } else if next.created.elapsed() < PENDING_TTL {
                guard.pending = Some(next);
            }
        }
    }
    Ok(build_candidates(merged, overflow))
}

#[tauri::command]
pub async fn read_send_chunk(
    window: tauri::WebviewWindow,
    token: String,
    offset: u64,
    length: u64,
) -> Result<tauri::ipc::Response, String> {
    if window.label() != expected_window() {
        return Err("此窗口无权读取文件。".to_string());
    }
    let bytes = tauri::async_runtime::spawn_blocking(move || {
        read_chunk_for_token(token.trim(), offset, length)
    })
    .await
    .map_err(|_| "读取文件失败，请重试。".to_string())??;
    Ok(tauri::ipc::Response::new(bytes))
}

fn read_chunk_for_token(token: &str, offset: u64, length: u64) -> Result<Vec<u8>, String> {
    if token.is_empty()
        || token.len() != 32
        || !token
            .bytes()
            .all(|b| b.is_ascii_hexdigit() && !b.is_ascii_uppercase())
    {
        return Err("无效的文件引用。".to_string());
    }
    if length > MAX_CHUNK {
        return Err("单次读取长度超出限制。".to_string());
    }
    let end = offset.checked_add(length).ok_or("读取偏移无效。")?;

    // Look up snapshot without holding the registry lock during disk I/O.
    let record = {
        let mut guard = lock_registry();
        let entry = guard
            .tokens
            .get_mut(token)
            .ok_or("文件引用已失效，请重新选择文件。")?;
        if end > entry.size {
            return Err("文件已被修改或读取越界，请重新选择。".to_string());
        }
        entry.last_used = Instant::now();
        entry.clone()
    };

    // Open by canonical path (no symlink following), then verify the opened
    // file's identity, containment, size and mtime match the candidate snapshot.
    let opened = open_verified_file(&record)?;

    if length == 0 {
        return Ok(Vec::new());
    }
    let buf = read_exact_at(&opened, offset, length as usize)?;

    let after = snapshot_meta(&opened).map_err(|_| "读取后无法校验文件状态。".to_string())?;
    if after.0 != record.size || after.1 != record.modified || after.2 != record.identity {
        return Err("文件在读取过程中发生变化，请重新选择。".to_string());
    }
    Ok(buf)
}

#[tauri::command]
pub fn release_send_files(window: tauri::WebviewWindow, tokens: Vec<String>) {
    if window.label() != expected_window() {
        return;
    }
    release_tokens(&tokens);
}

fn release_tokens(tokens: &[String]) {
    for batch in tokens.chunks(MAX_RELEASE_BATCH) {
        let mut guard = lock_registry();
        for token in batch {
            guard.tokens.remove(token.as_str());
        }
    }
}

// ============================================================================
// Candidate traversal and policy
// ============================================================================

#[derive(Default)]
struct Stats {
    hidden: usize,
    links: usize,
    danger: usize,
    invalid: usize,
    unreadable: usize,
    dropped_roots: usize,
}

impl Stats {
    fn notice(&self, top_overflow: bool) -> Option<String> {
        let mut parts = Vec::new();
        if self.hidden > 0 {
            parts.push(format!("{} 个隐藏或系统文件", self.hidden));
        }
        if self.links > 0 {
            parts.push(format!("{} 个链接、快捷方式、重解析点或硬链接", self.links));
        }
        if self.danger > 0 {
            parts.push(format!("{} 个受保护系统目录或敏感项目", self.danger));
        }
        if self.invalid > 0 {
            parts.push(format!("{} 个非本地路径、重名或路径无效项目", self.invalid));
        }
        if self.unreadable > 0 {
            parts.push(format!("{} 个不可读取项目", self.unreadable));
        }
        if self.dropped_roots > 0 {
            parts.push(format!(
                "{} 个文件夹或文件因超出单根 {MAX_ROOT_ENTRIES} 项 / 64GB 限制、层级限制或扫描期间发生变动/无法完整读取，已整项排除以免遗漏",
                self.dropped_roots
            ));
        }
        if top_overflow {
            parts.push("超出单次 100 个顶层项目上限的部分未加入".to_string());
        }
        if parts.is_empty() {
            None
        } else {
            Some(format!("已排除 {}", parts.join("、")))
        }
    }
}

fn build_candidates(roots: Vec<PathBuf>, mut top_overflow: bool) -> TakeResult {
    let mut files = Vec::new();
    let mut st = Stats::default();
    let mut used_roots: HashSet<String> = HashSet::new();
    let mut used_lower: HashSet<String> = HashSet::new();

    if roots.len() > MAX_TOP_ITEMS {
        top_overflow = true;
    }
    for root in roots.into_iter().take(MAX_TOP_ITEMS) {
        if let Err(kind) = stage_root(&root, &mut files, &mut used_roots, &mut used_lower, &mut st)
        {
            match kind {
                SkipKind::Hidden => st.hidden += 1,
                SkipKind::Link => st.links += 1,
                SkipKind::Danger => st.danger += 1,
                SkipKind::Invalid => st.invalid += 1,
                SkipKind::Unreadable => st.unreadable += 1,
                SkipKind::IncompleteRoot => st.dropped_roots += 1,
            }
        }
    }

    let note = st.notice(top_overflow).or_else(|| {
        if files.is_empty() {
            Some("所选文件均已跳过或不可读取。".to_string())
        } else {
            None
        }
    });
    TakeResult { files, error: note }
}

#[derive(Clone, Copy)]
enum SkipKind {
    Hidden,
    Link,
    Danger,
    Invalid,
    Unreadable,
    IncompleteRoot,
}

fn stage_root(
    root: &Path,
    files: &mut Vec<PickedFile>,
    used_roots: &mut HashSet<String>,
    used_lower: &mut HashSet<String>,
    st: &mut Stats,
) -> Result<(), SkipKind> {
    if !is_local_absolute(root) {
        return Err(SkipKind::Invalid);
    }
    let name = root
        .file_name()
        .and_then(|n| n.to_str())
        .ok_or(SkipKind::Invalid)?;
    if !valid_name(name) {
        return Err(SkipKind::Invalid);
    }
    if is_hidden_name(name) {
        return Err(SkipKind::Hidden);
    }
    if is_blocked_name(name) {
        return Err(SkipKind::Danger);
    }
    if used_roots.contains(name) || used_lower.contains(&name.to_lowercase()) {
        return Err(SkipKind::Invalid);
    }

    let root_file = open_checked_file(root).map_err(map_open_err)?;
    let root_meta = root_file.metadata().map_err(|_| SkipKind::Unreadable)?;
    let is_dir = root_meta.is_dir();
    if root_meta.is_file() && is_multi_link(&root_meta) {
        return Err(SkipKind::Link);
    }
    let canonical_root = fs::canonicalize(root).map_err(|_| SkipKind::Unreadable)?;
    if !check_local_mount(&canonical_root) {
        return Err(SkipKind::Invalid);
    }
    if is_dangerous_root(&canonical_root) {
        return Err(SkipKind::Danger);
    }
    verify_ancestors_clean(root).map_err(|_| SkipKind::Link)?;
    let root_snap = if is_dir {
        snapshot_meta_dir(&root_file).map_err(|_| SkipKind::Unreadable)?
    } else {
        snapshot_meta(&root_file).map_err(|_| SkipKind::Unreadable)?
    };

    if !is_dir {
        if root_snap.0 > MAX_ROOT_BYTES {
            return Err(SkipKind::IncompleteRoot);
        }
        let parent_canon = canonical_root
            .parent()
            .map(Path::to_path_buf)
            .unwrap_or_else(|| canonical_root.clone());
        let token = register_token(canonical_root.clone(), parent_canon, root_snap)
            .map_err(|_| SkipKind::IncompleteRoot)?;
        files.push(PickedFile {
            path: name.to_owned(),
            size: root_snap.0,
            dir: false,
            token: Some(token),
        });
        used_roots.insert(name.to_owned());
        used_lower.insert(name.to_lowercase());
        return Ok(());
    }

    // Stage a directory atomically: track its own tokens & entries; on any integrity,
    // budget or completeness failure roll back this root's tokens and entries entirely.
    let start_len = files.len();
    let mut root_tokens: Vec<String> = Vec::new();
    files.push(PickedFile {
        path: name.to_owned(),
        size: 0,
        dir: true,
        token: None,
    });
    let mut budget = MAX_ROOT_ENTRIES - 1; // root entry itself takes one slot
    let mut bytes = 0u64;
    let mut raw_scanned = 0usize;
    let mut local_skips = Stats::default();
    let mut root_error = walk_dir(
        &canonical_root,
        &canonical_root,
        name,
        1,
        &mut budget,
        &mut bytes,
        &mut raw_scanned,
        files,
        &mut root_tokens,
        &mut local_skips,
    )
    .is_err();

    let ok_after = open_checked_file(root)
        .ok()
        .and_then(|f| snapshot_meta_dir(&f).ok())
        .is_some_and(|snap| snap.1 == root_snap.1 && snap.2 == root_snap.2);
    if !ok_after {
        root_error = true;
    }

    if root_error {
        release_tokens(&root_tokens);
        files.truncate(start_len);
        return Err(SkipKind::IncompleteRoot);
    }
    st.hidden += local_skips.hidden;
    st.links += local_skips.links;
    used_roots.insert(name.to_owned());
    used_lower.insert(name.to_lowercase());
    Ok(())
}

// Upper bound on raw directory entries examined per root (includes skipped hidden/link
// entries) so a directory with millions of entries is cut off early instead of sorting
// millions of names into memory.
const MAX_RAW_ENTRIES_PER_ROOT: usize = MAX_ROOT_ENTRIES * 8;

fn walk_dir(
    dir_abs: &Path,
    root_canon: &Path,
    rel: &str,
    depth: usize,
    budget: &mut usize,
    bytes: &mut u64,
    raw_scanned: &mut usize,
    files: &mut Vec<PickedFile>,
    root_tokens: &mut Vec<String>,
    skips: &mut Stats,
) -> Result<(), ()> {
    if depth >= MAX_DEPTH {
        return Err(()); // exceeds depth limit -> do not send half a tree
    }
    let remaining_raw = MAX_RAW_ENTRIES_PER_ROOT.saturating_sub(*raw_scanned);
    if remaining_raw == 0 {
        return Err(());
    }
    let (mut names, truncated_raw) =
        list_child_names(dir_abs, remaining_raw.min(MAX_ROOT_ENTRIES * 4)).map_err(|_| ())?;
    if truncated_raw {
        return Err(()); // extreme raw directory size -> cut off early, reject root
    }
    names.sort();
    for name_os in names {
        *raw_scanned += 1;
        let Some(name) = name_os.to_str() else {
            return Err(());
        };
        // Explicit policy skips remain partial-filtering with user-facing notices.
        if is_hidden_name(name) {
            skips.hidden += 1;
            continue;
        }
        if is_blocked_name(name) {
            skips.hidden += 1;
            continue;
        }
        if !valid_name(name) {
            return Err(());
        }
        let child_rel = format!("{rel}/{}", name);
        if child_rel.len() > MAX_REL_PATH_BYTES {
            return Err(()); // cannot represent full relative path within manifest limit
        }

        let child_abs = dir_abs.join(name_os);
        let meta = fs::symlink_metadata(&child_abs).map_err(|_| ())?;
        if is_link_or_reparse(&meta) || (!meta.is_file() && !meta.is_dir()) {
            skips.links += 1;
            continue;
        }
        if meta.is_file() && is_multi_link(&meta) {
            skips.links += 1;
            continue;
        }

        if *budget == 0 {
            return Err(()); // over per-root entry limit -> drop whole root
        }

        if meta.is_dir() {
            files.push(PickedFile {
                path: child_rel.clone(),
                size: 0,
                dir: true,
                token: None,
            });
            *budget -= 1;
            let before_mtime = meta.modified().map_err(|_| ())?;
            walk_dir(
                &child_abs,
                root_canon,
                &child_rel,
                depth + 1,
                budget,
                bytes,
                raw_scanned,
                files,
                root_tokens,
                skips,
            )?;
            let after_meta = fs::symlink_metadata(&child_abs).map_err(|_| ())?;
            if after_meta.modified().map_err(|_| ())? != before_mtime || !after_meta.is_dir() {
                return Err(());
            }
        } else {
            if bytes.saturating_add(meta.len()) > MAX_ROOT_BYTES {
                return Err(()); // over per-root byte limit -> drop whole root
            }
            // Verify opened file matches lstat identity/size/mtime and stays inside root.
            let (canon_path, snap) = open_checked_file(&child_abs)
                .and_then(|f| {
                    let snap = snapshot_meta(&f).map_err(|_| OpenErr::Unreadable)?;
                    #[cfg(unix)]
                    {
                        use std::os::unix::fs::MetadataExt;
                        if snap.2.dev != meta.dev() || snap.2.ino != meta.ino() {
                            return Err(OpenErr::Unreadable);
                        }
                    }
                    if snap.0 != meta.len() || snap.1 != meta.modified().unwrap_or(UNIX_EPOCH) {
                        return Err(OpenErr::Unreadable);
                    }
                    let canon = fs::canonicalize(&child_abs).map_err(|_| OpenErr::Unreadable)?;
                    Ok((canon, snap))
                })
                .map_err(|_| ())?;
            if !canon_path.starts_with(root_canon) {
                return Err(());
            }
            let token =
                register_token(canon_path, root_canon.to_path_buf(), snap).map_err(|_| ())?;
            *bytes = bytes.saturating_add(snap.0);
            *budget -= 1;
            root_tokens.push(token.clone());
            files.push(PickedFile {
                path: child_rel,
                size: snap.0,
                dir: false,
                token: Some(token),
            });
        }
    }
    Ok(())
}

// Insert token into registry without evicting any existing valid token.
fn insert_token_record(record: TokenRecord) -> Result<String, String> {
    let mut guard = lock_registry();
    if guard.tokens.len() >= MAX_TOKENS {
        return Err("当前待发送文件引用已达上限，请先完成或释放已有任务后重试。".to_string());
    }
    for _ in 0..8 {
        let token = new_token_hex()?;
        if !guard.tokens.contains_key(&token) {
            guard.tokens.insert(token.clone(), record.clone());
            return Ok(token);
        }
    }
    Err("生成安全文件引用失败，请重试。".to_string())
}

fn register_token(
    open_path: PathBuf,
    canonical_root: PathBuf,
    snap: (u64, SystemTime, FileIdentity),
) -> Result<String, String> {
    insert_token_record(TokenRecord {
        open_path,
        canonical_root,
        size: snap.0,
        modified: snap.1,
        identity: snap.2,
        last_used: Instant::now(),
    })
}

fn new_token_hex() -> Result<String, String> {
    let mut bytes = [0u8; 16];
    getrandom::fill(&mut bytes)
        .map_err(|_| "系统随机源不可用，无法创建安全文件引用。".to_string())?;
    let mut out = String::with_capacity(32);
    const HEX: &[u8; 16] = b"0123456789abcdef";
    for b in bytes {
        out.push(HEX[(b >> 4) as usize] as char);
        out.push(HEX[(b & 0xf) as usize] as char);
    }
    Ok(out)
}

// ============================================================================
// Path & metadata rules (aligned with center delivery validation)
// ============================================================================

fn is_local_absolute(p: &Path) -> bool {
    let Some(s) = p.to_str() else { return false };
    #[cfg(windows)]
    {
        windows_is_local_absolute(s)
    }
    #[cfg(unix)]
    {
        s.starts_with('/') && !s.starts_with("//") && !s.contains('\0')
    }
}

// Pure Windows absolute drive-path validator (independent of host OS for unit tests).
#[cfg(any(windows, test))]
fn windows_is_local_absolute(s: &str) -> bool {
    if s.contains('\0') || s.starts_with(r"\\.\") || s.starts_with("//") {
        return false;
    }
    let drive_part = s.strip_prefix(r"\\?\").unwrap_or(s);
    if drive_part.starts_with(r"\\") || drive_part.starts_with("//") {
        return false;
    }
    let b = drive_part.as_bytes();
    if !(b.len() >= 3
        && b[0].is_ascii_alphabetic()
        && b[1] == b':'
        && (b[2] == b'\\' || b[2] == b'/'))
    {
        return false;
    }
    !drive_part[3..]
        .split(['\\', '/'])
        .any(|seg| seg.is_empty() || seg == "." || seg == "..")
}

// Pure Windows root-deny check on the path AFTER stripping drive root (empty vec = drive root).
#[cfg(any(windows, test))]
fn windows_parts_after_drive(s: &str) -> Option<Vec<String>> {
    if !windows_is_local_absolute(s) {
        return None;
    }
    let drive_part = s.strip_prefix(r"\\?\").unwrap_or(s);
    let rest = drive_part[3..].trim_end_matches(['\\', '/']);
    if rest.is_empty() {
        return Some(Vec::new());
    }
    Some(
        rest.split(['\\', '/'])
            .map(|seg| seg.to_ascii_lowercase())
            .collect(),
    )
}

#[cfg(any(windows, test))]
fn windows_dangerous_root(s: &str) -> bool {
    let Some(rel) = windows_parts_after_drive(s) else {
        return true;
    };
    if rel.is_empty() {
        return true; // Selecting an entire drive root D:\ is refused
    }
    if matches!(
        rel[0].as_str(),
        "windows"
            | "windows.old"
            | "winnt"
            | "program files"
            | "program files (x86)"
            | "program files (arm)"
            | "programdata"
            | "recovery"
            | "$recycle.bin"
            | "system volume information"
            | "documents and settings"
            | "perflogs"
            | "boot"
            | "efi"
            | "config.msi"
            | "msocache"
    ) {
        return true;
    }
    if rel[0] == "users" {
        if rel.len() == 1 {
            return true;
        }
        if matches!(
            rel[1].as_str(),
            "default" | "default user" | "all users" | "defaultuser0"
        ) {
            return true;
        }
        if rel.len() == 2 && rel[1] != "public" {
            return true; // Whole user profile root (allow Public and subfolders)
        }
        if rel.len() == 2 && rel[1] == "public" {
            return false;
        }
        for (i, seg) in rel.iter().enumerate() {
            if matches!(
                seg.as_str(),
                "appdata" | "application data" | "local settings"
            ) {
                // Only allow explicitly selected files/subfolders inside Local\Temp, never AppData itself.
                let inside_temp = rel.get(i + 1).map(String::as_str) == Some("local")
                    && rel.get(i + 2).map(String::as_str) == Some("temp")
                    && rel.len() >= i + 4;
                if !inside_temp {
                    return true;
                }
            }
        }
    }
    false
}

#[cfg(any(target_os = "macos", test))]
fn mac_dangerous_root(s: &str) -> bool {
    let parts: Vec<String> = s
        .split('/')
        .filter(|seg| !seg.is_empty())
        .map(|seg| seg.to_ascii_lowercase())
        .collect();
    if parts.is_empty() {
        return true;
    }
    match parts[0].as_str() {
        "system" | "library" | "usr" | "bin" | "sbin" | "etc" | "dev" | "cores" | "opt" => {
            return true
        }
        "volumes" => {
            // Forbid /Volumes itself and selecting an entire mounted volume root
            // /Volumes/<disk>, while allowing explicitly selected subfolders/files inside.
            return parts.len() <= 2;
        }
        "private" => {
            let ok_tmp = parts.len() >= 3 && parts[1] == "tmp";
            let ok_folders = parts.len() >= 5 && parts[1] == "var" && parts[2] == "folders";
            return !ok_tmp && !ok_folders;
        }
        "tmp" => return parts.len() < 2,
        "applications" => return parts.len() <= 1,
        "users" => {
            if parts.len() <= 2 {
                return true; // /Users or an entire home folder root
            }
            if parts.get(2).map(String::as_str) == Some("library") {
                // Library root itself is forbidden; within Library forbid credential stores.
                if parts.len() == 3 {
                    return true;
                }
                if is_mac_library_secret_dir(&parts[3..]) {
                    return true;
                }
            }
            return false;
        }
        _ => return false,
    }
}

#[cfg(any(target_os = "macos", test))]
fn is_mac_library_secret_dir(tail_after_library: &[String]) -> bool {
    let first = tail_after_library[0].as_str();
    if matches!(
        first,
        "keychains"
            | "credentials"
            | "secrets"
            | "passwords"
            | "cookies"
            | "login data"
            | "trustedpeers"
            | "security"
    ) {
        return true;
    }
    if first == "application support" {
        if let Some(sub) = tail_after_library.get(1).map(String::as_str) {
            if matches!(sub, "keychain" | "credentials" | "passwords") {
                return true;
            }
        }
    }
    false
}

fn valid_name(name: &str) -> bool {
    if name.is_empty()
        || name == "."
        || name == ".."
        || name.ends_with('.')
        || name.starts_with('.')
        || name.trim() != name
        || name.contains(['/', '\\', ':', '<', '>', '"', '|', '?', '*'])
        || name.chars().any(char::is_control)
        || name.encode_utf16().count() > 255
    {
        return false;
    }
    let lower = name.to_ascii_lowercase();
    let stem = lower.split('.').next().unwrap_or("");
    !matches!(
        stem,
        "con"
            | "prn"
            | "aux"
            | "nul"
            | "conin$"
            | "conout$"
            | "clock$"
            | "com1"
            | "com2"
            | "com3"
            | "com4"
            | "com5"
            | "com6"
            | "com7"
            | "com8"
            | "com9"
            | "lpt1"
            | "lpt2"
            | "lpt3"
            | "lpt4"
            | "lpt5"
            | "lpt6"
            | "lpt7"
            | "lpt8"
            | "lpt9"
    )
}

fn is_hidden_name(name: &str) -> bool {
    name.starts_with('.')
        || matches!(
            name.to_ascii_lowercase().as_str(),
            "desktop.ini"
                | "thumbs.db"
                | "ehthumbs.db"
                | "__macosx"
                | "$recycle.bin"
                | "system volume information"
                | "recycler"
                | "lost+found"
        )
}

fn is_blocked_name(name: &str) -> bool {
    let lower = name.trim_end_matches([' ', '.']).to_ascii_lowercase();
    matches!(
        lower.as_str(),
        "authorized_keys"
            | "authorized_keys2"
            | "id_rsa"
            | "id_dsa"
            | "id_ecdsa"
            | "id_ed25519"
            | "id_ed25519_sk"
            | "id_ecdsa_sk"
            | "login.keychain-db"
            | "system.keychain"
            | "shadow"
            | "gshadow"
            | "sudoers"
            | "ntuser.dat"
            | "ntuser.ini"
            | "ntuser.pol"
            | "usrclass.dat"
            | "sam"
            | "security"
            | "pagefile.sys"
            | "swapfile.sys"
            | "hiberfil.sys"
            | "bootmgr"
            | "bootmgr.efi"
            | "ntldr"
            | "ntdetect.com"
            | "appdata"
            | "application data"
            | "local settings"
            | ".ssh"
            | ".gnupg"
            | ".aws"
            | ".kube"
            | "keychains"
            | "windows"
            | "system32"
            | "syswow64"
            | "programdata"
            | "winsxs"
            | "launchdaemons"
            | "launchagents"
            | "etc"
            | "proc"
            | "sys"
            | "dev"
            | "boot"
    ) || lower.starts_with("ntuser.dat.")
        || lower.starts_with("ssh_host_")
        || lower.ends_with(".keychain-db")
}

fn is_dangerous_root(canonical: &Path) -> bool {
    let s = canonical.to_string_lossy();
    #[cfg(target_os = "macos")]
    {
        mac_dangerous_root(&s)
    }
    #[cfg(windows)]
    {
        windows_dangerous_root(&s)
    }
    #[cfg(all(unix, not(target_os = "macos")))]
    {
        let parts: Vec<String> = canonical
            .components()
            .filter_map(|c| match c {
                Component::Normal(n) => n.to_str().map(|x| x.to_ascii_lowercase()),
                _ => None,
            })
            .collect();
        parts.is_empty()
            || matches!(
                parts[0].as_str(),
                "etc"
                    | "usr"
                    | "bin"
                    | "sbin"
                    | "lib"
                    | "lib64"
                    | "var"
                    | "proc"
                    | "sys"
                    | "dev"
                    | "boot"
                    | "root"
                    | "run"
            )
    }
}

fn is_link_or_reparse(meta: &fs::Metadata) -> bool {
    if meta.file_type().is_symlink() {
        return true;
    }
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        (meta.file_attributes() & 0x0400) != 0
    }
    #[cfg(unix)]
    {
        false
    }
}

fn is_multi_link(meta: &fs::Metadata) -> bool {
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        meta.nlink() > 1
    }
    #[cfg(windows)]
    {
        let _ = meta;
        false
    }
}

fn verify_ancestors_clean(path: &Path) -> Result<(), ()> {
    let mut cur = PathBuf::new();
    for comp in path.components() {
        match comp {
            Component::RootDir => cur.push("/"),
            Component::Prefix(p) => cur.push(p.as_os_str()),
            Component::Normal(seg) => {
                cur.push(seg);
                if let Ok(lm) = fs::symlink_metadata(&cur) {
                    if is_link_or_reparse(&lm) && !is_platform_alias(&cur) {
                        return Err(());
                    }
                }
            }
            _ => {}
        }
    }
    Ok(())
}

fn is_platform_alias(p: &Path) -> bool {
    #[cfg(target_os = "macos")]
    {
        matches!(
            p.to_str(),
            Some("/tmp") | Some("/var") | Some("/etc") | Some("/home")
        )
    }
    #[cfg(not(target_os = "macos"))]
    {
        let _ = p;
        false
    }
}

// ============================================================================
// Metadata and open primitives using official libc / windows-sys bindings
// ============================================================================

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
struct FileIdentity {
    #[cfg(unix)]
    dev: u64,
    #[cfg(unix)]
    ino: u64,
    #[cfg(windows)]
    volume_serial: u64,
    #[cfg(windows)]
    file_index: u64,
}

#[cfg(unix)]
fn file_identity(file: &File) -> std::io::Result<FileIdentity> {
    use std::os::unix::fs::MetadataExt;
    let m = file.metadata()?;
    Ok(FileIdentity {
        dev: m.dev(),
        ino: m.ino(),
    })
}

enum OpenErr {
    Link,
    Unreadable,
}

fn map_open_err(e: OpenErr) -> SkipKind {
    match e {
        OpenErr::Link => SkipKind::Link,
        OpenErr::Unreadable => SkipKind::Unreadable,
    }
}

#[cfg(unix)]
fn open_checked_file(path: &Path) -> Result<File, OpenErr> {
    use std::os::unix::fs::OpenOptionsExt;
    let f = OpenOptions::new()
        .read(true)
        .custom_flags(libc::O_NOFOLLOW | libc::O_CLOEXEC | libc::O_NONBLOCK)
        .open(path)
        .map_err(|e| {
            if e.raw_os_error() == Some(libc::ELOOP) {
                OpenErr::Link
            } else {
                OpenErr::Unreadable
            }
        })?;
    let meta = f.metadata().map_err(|_| OpenErr::Unreadable)?;
    use std::os::unix::fs::MetadataExt;
    if (meta.mode() & libc::S_IFMT as u32) == libc::S_IFLNK as u32 {
        return Err(OpenErr::Link);
    }
    if !meta.is_file() && !meta.is_dir() {
        return Err(OpenErr::Unreadable);
    }
    // Clear O_NONBLOCK so reads block normally on this descriptor.
    unsafe {
        let fd = std::os::unix::io::AsRawFd::as_raw_fd(&f);
        let flags = libc::fcntl(fd, libc::F_GETFL);
        if flags >= 0 {
            libc::fcntl(fd, libc::F_SETFL, flags & !libc::O_NONBLOCK);
        }
    }
    Ok(f)
}

#[cfg(unix)]
fn snapshot_meta_dir(file: &File) -> std::io::Result<(u64, SystemTime, FileIdentity)> {
    let meta = file.metadata()?;
    if !meta.is_dir() {
        return Err(std::io::Error::new(
            std::io::ErrorKind::InvalidData,
            "not dir",
        ));
    }
    Ok((meta.len(), meta.modified()?, file_identity(file)?))
}

#[cfg(windows)]
fn snapshot_meta_dir(file: &File) -> std::io::Result<(u64, SystemTime, FileIdentity)> {
    let mut basic = win_fs::FILE_BASIC_INFO::default();
    if unsafe {
        win_fs::GetFileInformationByHandleEx(
            win_handle(file),
            win_fs::FileBasicInfo,
            &mut basic as *mut _ as *mut std::ffi::c_void,
            std::mem::size_of::<win_fs::FILE_BASIC_INFO>() as u32,
        )
    } == 0
    {
        return Err(std::io::Error::last_os_error());
    }
    if basic.FileAttributes & win_fs::FILE_ATTRIBUTE_REPARSE_POINT != 0 {
        return Err(std::io::Error::new(
            std::io::ErrorKind::InvalidData,
            "reparse",
        ));
    }
    let info = handle_info(file)?;
    let modified = filetime_to_systemtime(basic.LastWriteTime);
    Ok((
        0,
        modified,
        FileIdentity {
            volume_serial: info.dwVolumeSerialNumber as u64,
            file_index: ((info.nFileIndexHigh as u64) << 32) | info.nFileIndexLow as u64,
        },
    ))
}

#[cfg(unix)]
fn snapshot_meta(file: &File) -> std::io::Result<(u64, SystemTime, FileIdentity)> {
    let meta = file.metadata()?;
    if !meta.is_file() {
        return Err(std::io::Error::new(
            std::io::ErrorKind::InvalidData,
            "not regular",
        ));
    }
    Ok((meta.len(), meta.modified()?, file_identity(file)?))
}

#[cfg(windows)]
fn open_checked_file(path: &Path) -> Result<File, OpenErr> {
    use std::os::windows::ffi::OsStrExt;
    let wide: Vec<u16> = path
        .as_os_str()
        .encode_wide()
        .chain(std::iter::once(0))
        .collect();
    let handle = unsafe {
        win_fs::CreateFileW(
            wide.as_ptr(),
            win_found::GENERIC_READ,
            win_fs::FILE_SHARE_READ | win_fs::FILE_SHARE_WRITE | win_fs::FILE_SHARE_DELETE,
            std::ptr::null(),
            win_fs::OPEN_EXISTING,
            win_fs::FILE_FLAG_OPEN_REPARSE_POINT | win_fs::FILE_FLAG_BACKUP_SEMANTICS,
            std::ptr::null_mut(),
        )
    };
    if handle == win_found::INVALID_HANDLE_VALUE {
        let err = std::io::Error::last_os_error();
        if matches!(err.raw_os_error(), Some(4390) | Some(1920)) {
            return Err(OpenErr::Link);
        }
        return Err(OpenErr::Unreadable);
    }
    use std::os::windows::io::FromRawHandle;
    let file = unsafe { File::from_raw_handle(handle) };
    let meta = file.metadata().map_err(|_| OpenErr::Unreadable)?;
    if is_link_or_reparse(&meta) || (!meta.is_file() && !meta.is_dir()) {
        return Err(OpenErr::Link);
    }
    if unsafe { win_fs::GetFileType(win_handle(&file)) } != win_fs::FILE_TYPE_DISK {
        return Err(OpenErr::Unreadable);
    }
    if meta.is_file()
        && handle_info(&file)
            .map_err(|_| OpenErr::Unreadable)?
            .nNumberOfLinks
            > 1
    {
        return Err(OpenErr::Link);
    }
    Ok(file)
}

fn open_verified_file(record: &TokenRecord) -> Result<File, String> {
    if !is_local_absolute(&record.open_path) {
        return Err("文件位置无效，请重新选择。".to_string());
    }
    let file = open_checked_file(&record.open_path).map_err(|e| match e {
        OpenErr::Link => "文件已被替换为链接，请重新选择。".to_string(),
        OpenErr::Unreadable => "文件不可读取，可能已被移动或删除。".to_string(),
    })?;
    let snap = snapshot_meta(&file).map_err(|_| "无法校验文件状态。".to_string())?;
    if snap.0 != record.size || snap.1 != record.modified || snap.2 != record.identity {
        return Err(if snap.2 != record.identity {
            "文件已被替换，请重新选择。".to_string()
        } else {
            "文件大小或修改时间已变化，请重新选择文件。".to_string()
        });
    }
    verify_ancestors_clean(&record.open_path)
        .map_err(|_| "文件路径包含符号链接，请重新选择。".to_string())?;
    // Canonical path must still resolve to the exact stored open_path inside its root.
    let canon_now = fs::canonicalize(&record.open_path)
        .map_err(|_| "文件位置已变动，请重新选择。".to_string())?;
    let inside_ok = same_canon(&canon_now, &record.open_path)
        && (canon_now == record.canonical_root || canon_now.starts_with(&record.canonical_root));
    if !inside_ok {
        return Err("文件位置已变动或越出所选目录，请重新选择。".to_string());
    }
    Ok(file)
}

fn same_canon(a: &Path, b: &Path) -> bool {
    #[cfg(windows)]
    {
        a.to_string_lossy()
            .eq_ignore_ascii_case(&b.to_string_lossy())
    }
    #[cfg(not(windows))]
    {
        a == b
    }
}

#[cfg(unix)]
fn list_child_names(
    dir: &Path,
    max_raw: usize,
) -> std::io::Result<(Vec<std::ffi::OsString>, bool)> {
    use std::os::unix::ffi::{OsStrExt, OsStringExt};
    let c_path = std::ffi::CString::new(dir.as_os_str().as_bytes())
        .map_err(|_| std::io::Error::new(std::io::ErrorKind::InvalidInput, "nul"))?;
    unsafe {
        let fd = libc::open(
            c_path.as_ptr(),
            libc::O_RDONLY | libc::O_DIRECTORY | libc::O_NOFOLLOW | libc::O_CLOEXEC,
        );
        if fd < 0 {
            return Err(std::io::Error::last_os_error());
        }
        let dup_fd = libc::fcntl(fd, libc::F_DUPFD_CLOEXEC, 0);
        libc::close(fd);
        if dup_fd < 0 {
            return Err(std::io::Error::last_os_error());
        }
        let dirp = libc::fdopendir(dup_fd);
        if dirp.is_null() {
            libc::close(dup_fd);
            return Err(std::io::Error::last_os_error());
        }
        let mut out = Vec::new();
        let mut overflowed = false;
        loop {
            let ent = libc::readdir(dirp);
            if ent.is_null() {
                break;
            }
            let bytes = std::ffi::CStr::from_ptr((*ent).d_name.as_ptr()).to_bytes();
            if bytes.is_empty() || bytes == b"." || bytes == b".." {
                continue;
            }
            if out.len() >= max_raw {
                overflowed = true;
                break;
            }
            out.push(std::ffi::OsString::from_vec(bytes.to_vec()));
        }
        libc::closedir(dirp);
        Ok((out, overflowed))
    }
}

#[cfg(windows)]
fn list_child_names(
    dir: &Path,
    max_raw: usize,
) -> std::io::Result<(Vec<std::ffi::OsString>, bool)> {
    let mut out = Vec::new();
    for entry in fs::read_dir(dir)? {
        if out.len() >= max_raw {
            return Ok((out, true));
        }
        out.push(entry?.file_name());
    }
    Ok((out, false))
}

// Verify mount is local via libc::statfs (macOS uses MNT_LOCAL flag).
#[cfg(target_os = "macos")]
fn check_local_mount(path: &Path) -> bool {
    use std::os::unix::ffi::OsStrExt;
    if let Ok(c) = std::ffi::CString::new(path.as_os_str().as_bytes()) {
        unsafe {
            let mut buf: libc::statfs = std::mem::zeroed();
            if libc::statfs(c.as_ptr(), &mut buf) == 0 {
                return (buf.f_flags as i32 & libc::MNT_LOCAL) != 0;
            }
        }
    }
    false
}

#[cfg(unix)]
fn read_exact_at(file: &File, offset: u64, len: usize) -> Result<Vec<u8>, String> {
    use std::os::unix::io::AsRawFd;
    let fd = file.as_raw_fd();
    let mut buf = vec![0u8; len];
    let mut done = 0usize;
    while done < len {
        let n = unsafe {
            libc::pread(
                fd,
                buf.as_mut_ptr().add(done) as *mut libc::c_void,
                len - done,
                (offset + done as u64) as libc::off_t,
            )
        };
        if n < 0 {
            if std::io::Error::last_os_error().kind() == std::io::ErrorKind::Interrupted {
                continue;
            }
            return Err("读取文件内容失败，请重新选择。".to_string());
        }
        if n == 0 {
            return Err("文件已被截断，请重新选择文件。".to_string());
        }
        done += n as usize;
    }
    Ok(buf)
}

// Windows helpers using windows-sys 0.61.2 official types.
#[cfg(windows)]
mod win_fs {
    pub use windows_sys::Win32::Storage::FileSystem::{
        CreateFileW, FileBasicInfo, GetDriveTypeW, GetFileInformationByHandle,
        GetFileInformationByHandleEx, GetFileType, ReadFile, SetFilePointerEx,
        BY_HANDLE_FILE_INFORMATION, FILE_ATTRIBUTE_REPARSE_POINT, FILE_BASIC_INFO, FILE_BEGIN,
        FILE_FLAG_BACKUP_SEMANTICS, FILE_FLAG_OPEN_REPARSE_POINT, FILE_SHARE_DELETE,
        FILE_SHARE_READ, FILE_SHARE_WRITE, FILE_TYPE_DISK, OPEN_EXISTING,
    };
}
#[cfg(windows)]
use windows_sys::Win32::Foundation as win_found;

#[cfg(windows)]
fn win_handle(file: &File) -> win_found::HANDLE {
    use std::os::windows::io::AsRawHandle;
    file.as_raw_handle()
}

#[cfg(windows)]
fn handle_info(file: &File) -> std::io::Result<win_fs::BY_HANDLE_FILE_INFORMATION> {
    let mut info = win_fs::BY_HANDLE_FILE_INFORMATION::default();
    if unsafe { win_fs::GetFileInformationByHandle(win_handle(file), &mut info) } == 0 {
        Err(std::io::Error::last_os_error())
    } else {
        Ok(info)
    }
}

#[cfg(windows)]
fn snapshot_meta(file: &File) -> std::io::Result<(u64, SystemTime, FileIdentity)> {
    let mut basic = win_fs::FILE_BASIC_INFO::default();
    if unsafe {
        win_fs::GetFileInformationByHandleEx(
            win_handle(file),
            win_fs::FileBasicInfo,
            &mut basic as *mut _ as *mut std::ffi::c_void,
            std::mem::size_of::<win_fs::FILE_BASIC_INFO>() as u32,
        )
    } == 0
    {
        return Err(std::io::Error::last_os_error());
    }
    if basic.FileAttributes & win_fs::FILE_ATTRIBUTE_REPARSE_POINT != 0
        || basic.FileAttributes & 0x10 != 0
    {
        return Err(std::io::Error::new(
            std::io::ErrorKind::InvalidData,
            "link or directory",
        ));
    }
    let info = handle_info(file)?;
    let modified = filetime_to_systemtime(basic.LastWriteTime);
    let size = ((info.nFileSizeHigh as u64) << 32) | info.nFileSizeLow as u64;
    Ok((
        size,
        modified,
        FileIdentity {
            volume_serial: info.dwVolumeSerialNumber as u64,
            file_index: ((info.nFileIndexHigh as u64) << 32) | info.nFileIndexLow as u64,
        },
    ))
}

#[cfg(windows)]
fn filetime_to_systemtime(ft: i64) -> SystemTime {
    if ft < 0 {
        return UNIX_EPOCH;
    }
    let intervals = ft as u64;
    // Windows epoch (1601-01-01) to Unix epoch is 11644473600 seconds.
    let unix_nanos = intervals
        .saturating_mul(100)
        .saturating_sub(11_644_473_600_000_000_000);
    UNIX_EPOCH + Duration::from_nanos(unix_nanos)
}

#[cfg(windows)]
fn read_exact_at(file: &File, offset: u64, len: usize) -> Result<Vec<u8>, String> {
    let mut buf = vec![0u8; len];
    if unsafe {
        win_fs::SetFilePointerEx(
            win_handle(file),
            offset as i64,
            std::ptr::null_mut(),
            win_fs::FILE_BEGIN,
        )
    } == 0
    {
        return Err("无法定位文件读取位置。".to_string());
    }
    let mut read_total = 0usize;
    while read_total < len {
        let mut got = 0u32;
        if unsafe {
            win_fs::ReadFile(
                win_handle(file),
                buf.as_mut_ptr().add(read_total),
                (len - read_total) as u32,
                &mut got,
                std::ptr::null_mut(),
            )
        } == 0
            || got == 0
        {
            return Err("读取文件内容失败或已被截断。".to_string());
        }
        read_total += got as usize;
    }
    Ok(buf)
}

#[cfg(all(unix, not(target_os = "macos")))]
fn check_local_mount(_path: &Path) -> bool {
    true
}

#[cfg(windows)]
fn check_local_mount(path: &Path) -> bool {
    let s = path.to_string_lossy();
    let drive = s.strip_prefix(r"\\?\").unwrap_or(&s);
    let b = drive.as_bytes();
    if b.len() < 3 || !b[0].is_ascii_alphabetic() || b[1] != b':' {
        return false;
    }
    let root: Vec<u16> = format!("{}:\\", b[0] as char)
        .encode_utf16()
        .chain(std::iter::once(0))
        .collect();
    matches!(unsafe { win_fs::GetDriveTypeW(root.as_ptr()) }, 2 | 3) // DRIVE_REMOVABLE / DRIVE_FIXED, never DRIVE_REMOTE
}

// ============================================================================
// Persistent 7-day offline send tickets (park / resume / forget)
// ============================================================================
//
// Tokens themselves remain memory-only registry handles. A ticket persists only
// canonical source snapshots (path, root, size, mtime, file identity), expiry and
// a keyed digest of the caller's binding inside a private per-user subdirectory of
// app_local_data_dir. The ticket store holds a random local MAC key; every ticket
// file carries an HMAC-SHA256 over its canonical payload + ticket id so neither
// content tampering, cross-ticket swaps nor filename replay is trusted. Plaintext
// tokens, plaintext bindings and pairing secrets are never written to disk.

use tauri::Manager as _;

const TICKET_SUBDIR_NAME: &str = "send-tickets-v1";
const TICKET_KEY_FILE: &str = "store.key";
const TICKET_FORMAT_VERSION: u32 = 1;
const TICKET_TTL_MS: u64 = 7 * 24 * 60 * 60 * 1000; // 7 days
const MAX_TICKET_FILE_BYTES: u64 = 96 * 1024 * 1024;
const MAX_TICKET_PATH_BYTES: usize = 32 * 1024;
const MAX_BINDING_BYTES: usize = 1024;
const MAX_SWEEP_ENTRIES: usize = 10_000;
const TMP_PART_TTL_MS: u64 = 60 * 60 * 1000; // abandoned .tmp-*.part files reaped after 1 hour

struct TicketLive {
    binding_hash: String,
    tokens: Vec<String>,
}

struct StoreSweepCache {
    dir: PathBuf,
    initialized: bool,
    next_check_ms: Option<u64>,
    tmp_next_ms: Option<u64>,
    expires: HashMap<String, u64>,
}

impl StoreSweepCache {
    fn recompute_next(&mut self) {
        let min_exp = self.expires.values().copied().min();
        self.next_check_ms = match (min_exp, self.tmp_next_ms) {
            (Some(a), Some(b)) => Some(a.min(b)),
            (Some(a), None) => Some(a),
            (None, Some(b)) => Some(b),
            (None, None) => None,
        };
    }

    fn due_at(&self, now_ms: u64) -> bool {
        self.initialized && self.next_check_ms.is_some_and(|next| now_ms >= next)
    }
}

static TICKET_LIVE: OnceLock<Mutex<HashMap<String, TicketLive>>> = OnceLock::new();
static TICKET_SWEEP_CACHE: OnceLock<Mutex<HashMap<PathBuf, StoreSweepCache>>> = OnceLock::new();
static TICKET_SWEEP_SERIAL: OnceLock<Mutex<()>> = OnceLock::new();

fn lock_ticket_live() -> MutexGuard<'static, HashMap<String, TicketLive>> {
    TICKET_LIVE
        .get_or_init(|| Mutex::new(HashMap::new()))
        .lock()
        .unwrap_or_else(|e| e.into_inner())
}

fn lock_sweep_cache() -> MutexGuard<'static, HashMap<PathBuf, StoreSweepCache>> {
    TICKET_SWEEP_CACHE
        .get_or_init(|| Mutex::new(HashMap::new()))
        .lock()
        .unwrap_or_else(|e| e.into_inner())
}

fn lock_sweep_serial() -> MutexGuard<'static, ()> {
    TICKET_SWEEP_SERIAL
        .get_or_init(|| Mutex::new(()))
        .lock()
        .unwrap_or_else(|e| e.into_inner())
}

fn now_unix_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis()
        .try_into()
        .unwrap_or(u64::MAX)
}

fn is_lower_hex_of(s: &str, len: usize) -> bool {
    s.len() == len
        && s.bytes()
            .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
}

fn new_random_hex(bytes_len: usize) -> Result<String, String> {
    let mut bytes = vec![0u8; bytes_len];
    getrandom::fill(&mut bytes).map_err(|_| "系统随机源不可用，无法生成安全票据。".to_string())?;
    Ok(hex_lower(&bytes))
}

fn hex_lower(bytes: &[u8]) -> String {
    const HEX: &[u8; 16] = b"0123456789abcdef";
    let mut out = String::with_capacity(bytes.len() * 2);
    for b in bytes {
        out.push(HEX[(b >> 4) as usize] as char);
        out.push(HEX[(b & 0xf) as usize] as char);
    }
    out
}

fn decode_hex_32(s: &str) -> Option<[u8; 32]> {
    if !is_lower_hex_of(s, 64) {
        return None;
    }
    let mut out = [0u8; 32];
    for (i, chunk) in s.as_bytes().chunks_exact(2).enumerate() {
        let hi = (chunk[0] as char).to_digit(16)? as u8;
        let lo = (chunk[1] as char).to_digit(16)? as u8;
        out[i] = (hi << 4) | lo;
    }
    Some(out)
}

type HmacSha256 = Hmac<Sha256>;

fn new_ticket_hmac(key: &[u8; 32]) -> Result<HmacSha256, String> {
    HmacSha256::new_from_slice(key).map_err(|_| "无法初始化票据认证密钥。".to_string())
}

// --- Persisted ticket schema ---------------------------------------------------

#[derive(Clone, Debug, Serialize, Deserialize)]
struct TicketEntry {
    open_path: String,
    canonical_root: String,
    size: u64,
    mtime_sec: i64,
    mtime_nsec: u32,
    id_a: u64,
    id_b: u64,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
struct TicketCore {
    v: u32,
    ticket: String,
    created_ms: u64,
    expires_ms: u64,
    binding_hash: String,
    entries: Vec<TicketEntry>,
}

#[derive(Debug, Serialize, Deserialize)]
struct TicketDisk {
    v: u32,
    ticket: String,
    created_ms: u64,
    expires_ms: u64,
    binding_hash: String,
    entries: Vec<TicketEntry>,
    mac: String,
}

impl TicketDisk {
    fn from_core(core: &TicketCore, mac: String) -> Self {
        Self {
            v: core.v,
            ticket: core.ticket.clone(),
            created_ms: core.created_ms,
            expires_ms: core.expires_ms,
            binding_hash: core.binding_hash.clone(),
            entries: core.entries.clone(),
            mac,
        }
    }

    fn core(&self) -> TicketCore {
        TicketCore {
            v: self.v,
            ticket: self.ticket.clone(),
            created_ms: self.created_ms,
            expires_ms: self.expires_ms,
            binding_hash: self.binding_hash.clone(),
            entries: self.entries.clone(),
        }
    }
}

fn systemtime_parts(t: SystemTime) -> (i64, u32) {
    match t.duration_since(UNIX_EPOCH) {
        Ok(d) => (d.as_secs() as i64, d.subsec_nanos()),
        Err(e) => {
            let d = e.duration();
            if d.subsec_nanos() == 0 {
                (-(d.as_secs() as i64), 0)
            } else {
                (-(d.as_secs() as i64) - 1, 1_000_000_000 - d.subsec_nanos())
            }
        }
    }
}

fn parts_systemtime(sec: i64, nsec: u32) -> Option<SystemTime> {
    if nsec >= 1_000_000_000 {
        return None;
    }
    let base = if sec >= 0 {
        UNIX_EPOCH.checked_add(Duration::from_secs(sec as u64))?
    } else {
        UNIX_EPOCH.checked_sub(Duration::from_secs(sec.unsigned_abs()))?
    };
    base.checked_add(Duration::from_nanos(nsec as u64))
}

fn identity_parts(id: FileIdentity) -> (u64, u64) {
    #[cfg(unix)]
    {
        (id.dev, id.ino)
    }
    #[cfg(windows)]
    {
        (id.volume_serial, id.file_index)
    }
}

fn parts_identity(a: u64, b: u64) -> FileIdentity {
    #[cfg(unix)]
    {
        FileIdentity { dev: a, ino: b }
    }
    #[cfg(windows)]
    {
        FileIdentity {
            volume_serial: a,
            file_index: b,
        }
    }
}

fn ticket_entry_from_record(rec: &TokenRecord) -> TicketEntry {
    let (mtime_sec, mtime_nsec) = systemtime_parts(rec.modified);
    let (id_a, id_b) = identity_parts(rec.identity);
    TicketEntry {
        open_path: rec.open_path.to_string_lossy().into_owned(),
        canonical_root: rec.canonical_root.to_string_lossy().into_owned(),
        size: rec.size,
        mtime_sec,
        mtime_nsec,
        id_a,
        id_b,
    }
}

fn token_record_from_ticket_entry(e: &TicketEntry) -> Result<TokenRecord, String> {
    if e.open_path.is_empty()
        || e.canonical_root.is_empty()
        || e.open_path.len() > MAX_TICKET_PATH_BYTES
        || e.canonical_root.len() > MAX_TICKET_PATH_BYTES
        || e.open_path.contains('\0')
        || e.canonical_root.contains('\0')
        || e.size > MAX_ROOT_BYTES
    {
        return Err("票据中的文件记录无效。".to_string());
    }
    let modified =
        parts_systemtime(e.mtime_sec, e.mtime_nsec).ok_or("票据中的文件时间无效。".to_string())?;
    Ok(TokenRecord {
        open_path: PathBuf::from(&e.open_path),
        canonical_root: PathBuf::from(&e.canonical_root),
        size: e.size,
        modified,
        identity: parts_identity(e.id_a, e.id_b),
        last_used: Instant::now(),
    })
}

const BINDING_HMAC_DOMAIN: &[u8] = b"folio-send-ticket-binding-v1\0";
const TICKET_MAC_DOMAIN: &[u8] = b"folio-send-ticket-mac-v1\0";

fn update_ticket_mac(mac: &mut HmacSha256, ticket: &str, core_bytes: &[u8]) {
    mac.update(TICKET_MAC_DOMAIN);
    mac.update(ticket.as_bytes());
    mac.update(b"\0");
    mac.update(core_bytes);
}

fn compute_ticket_mac_hex(key: &[u8; 32], core: &TicketCore) -> Result<String, String> {
    let body = serde_json::to_vec(core).map_err(|_| "票据序列化失败。".to_string())?;
    let mut mac = new_ticket_hmac(key)?;
    update_ticket_mac(&mut mac, &core.ticket, &body);
    Ok(hex_lower(&mac.finalize().into_bytes()))
}

fn verify_ticket_mac(
    key: &[u8; 32],
    core: &TicketCore,
    expected_hex: &str,
) -> Result<bool, String> {
    let Some(expected) = decode_hex_32(expected_hex) else {
        return Ok(false);
    };
    let body = serde_json::to_vec(core).map_err(|_| "票据序列化失败。".to_string())?;
    let mut mac = new_ticket_hmac(key)?;
    update_ticket_mac(&mut mac, &core.ticket, &body);
    Ok(mac.verify_slice(&expected).is_ok())
}

fn compute_binding_digest_hex(key: &[u8; 32], binding: &str) -> Result<String, String> {
    let mut mac = new_ticket_hmac(key)?;
    mac.update(BINDING_HMAC_DOMAIN);
    mac.update(binding.as_bytes());
    Ok(hex_lower(&mac.finalize().into_bytes()))
}

fn verify_binding_digest(
    key: &[u8; 32],
    binding: &str,
    expected_hex: &str,
) -> Result<bool, String> {
    let Some(expected) = decode_hex_32(expected_hex) else {
        return Ok(false);
    };
    let mut mac = new_ticket_hmac(key)?;
    mac.update(BINDING_HMAC_DOMAIN);
    mac.update(binding.as_bytes());
    Ok(mac.verify_slice(&expected).is_ok())
}

fn validate_binding(binding: &str) -> Result<(), String> {
    if binding.is_empty() || binding.len() > MAX_BINDING_BYTES || binding.contains('\0') {
        return Err("票据绑定标识无效。".to_string());
    }
    Ok(())
}

fn validate_ticket_id(ticket: &str) -> Result<(), String> {
    if !is_lower_hex_of(ticket, 64) {
        return Err("无效的文件票据。".to_string());
    }
    Ok(())
}

// --- Private store directory & key --------------------------------------------

fn open_ticket_dir(base_dir: &Path, create: bool) -> Result<Option<PathBuf>, String> {
    if !is_local_absolute(base_dir) {
        return Err("应用数据目录无效。".to_string());
    }
    if create {
        fs::create_dir_all(base_dir).map_err(|_| "无法创建应用数据目录。".to_string())?;
    }
    let base_canon = match fs::canonicalize(base_dir) {
        Ok(p) => p,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound && !create => return Ok(None),
        Err(_) => return Err("无法访问应用数据目录。".to_string()),
    };
    let dir = base_canon.join(TICKET_SUBDIR_NAME);
    if create {
        #[allow(unused_mut)]
        let mut builder = fs::DirBuilder::new();
        #[cfg(unix)]
        {
            use std::os::unix::fs::DirBuilderExt;
            builder.mode(0o700);
        }
        match builder.create(&dir) {
            Ok(()) => {}
            Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => {}
            Err(_) => return Err("无法创建票据存储目录。".to_string()),
        }
    }
    let meta = match fs::symlink_metadata(&dir) {
        Ok(m) => m,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(_) => return Err("无法检查票据存储目录。".to_string()),
    };
    if !meta.is_dir() || is_link_or_reparse(&meta) || meta.file_type().is_symlink() {
        return Err("票据存储目录位置不安全。".to_string());
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::{MetadataExt, PermissionsExt};
        if meta.uid() != unsafe { libc::geteuid() } {
            return Err("票据存储目录归属不安全。".to_string());
        }
        if meta.permissions().mode() & 0o077 != 0 {
            fs::set_permissions(&dir, fs::Permissions::from_mode(0o700))
                .map_err(|_| "无法设置票据存储目录权限。".to_string())?;
            let after =
                fs::symlink_metadata(&dir).map_err(|_| "无法复查票据存储目录权限。".to_string())?;
            if after.permissions().mode() & 0o077 != 0 || after.file_type().is_symlink() {
                return Err("票据存储目录权限不安全。".to_string());
            }
        }
    }
    #[cfg(windows)]
    set_file_hidden_best_effort(&dir);
    let dir_canon = fs::canonicalize(&dir).map_err(|_| "票据存储目录已失效。".to_string())?;
    if !same_canon(&dir_canon, &dir)
        || !dir_canon
            .parent()
            .is_some_and(|p| same_canon(p, &base_canon))
    {
        return Err("票据存储目录发生重定向，已拒绝使用。".to_string());
    }
    Ok(Some(dir_canon))
}

enum StoreKeyLookup {
    Found([u8; 32]),
    Missing,
    Unreadable,
}

fn read_store_key_existing(dir: &Path) -> StoreKeyLookup {
    let key_path = dir.join(TICKET_KEY_FILE);
    let meta = match fs::symlink_metadata(&key_path) {
        Ok(m) => m,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return StoreKeyLookup::Missing,
        Err(_) => return StoreKeyLookup::Unreadable,
    };
    if !meta.is_file()
        || is_link_or_reparse(&meta)
        || meta.file_type().is_symlink()
        || is_multi_link(&meta)
    {
        return StoreKeyLookup::Unreadable;
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::{MetadataExt, PermissionsExt};
        if meta.uid() != unsafe { libc::geteuid() } {
            return StoreKeyLookup::Unreadable;
        }
        if meta.permissions().mode() & 0o077 != 0 {
            if fs::set_permissions(&key_path, fs::Permissions::from_mode(0o600)).is_err() {
                return StoreKeyLookup::Unreadable;
            }
        }
    }
    let file = match open_checked_file(&key_path) {
        Ok(f) => f,
        Err(_) => return StoreKeyLookup::Unreadable,
    };
    let buf = match read_file_limited(file, 256) {
        Ok(b) => b,
        Err(_) => return StoreKeyLookup::Unreadable,
    };
    let Ok(text) = std::str::from_utf8(&buf) else {
        return StoreKeyLookup::Unreadable;
    };
    match decode_hex_32(text.trim()) {
        Some(k) => StoreKeyLookup::Found(k),
        None => StoreKeyLookup::Unreadable,
    }
}

fn load_store_key(dir: &Path) -> Result<[u8; 32], String> {
    for _ in 0..3 {
        match read_store_key_existing(dir) {
            StoreKeyLookup::Found(k) => return Ok(k),
            StoreKeyLookup::Unreadable => return Err("票据密钥文件不安全或已损坏。".to_string()),
            StoreKeyLookup::Missing => {
                let raw: [u8; 32] = {
                    let mut r = [0u8; 32];
                    getrandom::fill(&mut r).map_err(|_| "系统随机源不可用。".to_string())?;
                    r
                };
                let mut hex = hex_lower(&raw).into_bytes();
                hex.push(b'\n');
                let mut opts = OpenOptions::new();
                opts.write(true).create_new(true);
                #[cfg(unix)]
                {
                    use std::os::unix::fs::OpenOptionsExt;
                    opts.mode(0o600).custom_flags(libc::O_NOFOLLOW);
                }
                match opts.open(dir.join(TICKET_KEY_FILE)) {
                    Ok(mut f) => {
                        use std::io::Write;
                        f.write_all(&hex)
                            .and_then(|_| f.sync_all())
                            .map_err(|_| "无法写入票据密钥。".to_string())?;
                        return Ok(raw);
                    }
                    Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => continue,
                    Err(_) => return Err("无法创建票据密钥。".to_string()),
                }
            }
        }
    }
    Err("票据密钥初始化冲突，请重试。".to_string())
}

fn read_file_limited(file: File, max_bytes: u64) -> std::io::Result<Vec<u8>> {
    use std::io::Read;
    let mut limited = file.take(max_bytes.saturating_add(1));
    let mut buf = Vec::new();
    limited.read_to_end(&mut buf)?;
    if buf.len() as u64 > max_bytes {
        return Err(std::io::Error::new(
            std::io::ErrorKind::InvalidData,
            "file too large",
        ));
    }
    Ok(buf)
}

fn ticket_file_path(dir: &Path, ticket: &str) -> PathBuf {
    dir.join(format!("{ticket}.json"))
}

enum TicketLoad {
    Missing,
    Loaded(TicketDisk),
    Corrupt,
}

fn load_ticket_from_dir(dir: &Path, ticket: &str, key: &[u8; 32]) -> TicketLoad {
    if validate_ticket_id(ticket).is_err() {
        return TicketLoad::Corrupt;
    }
    let path = ticket_file_path(dir, ticket);
    let meta = match fs::symlink_metadata(&path) {
        Ok(m) => m,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return TicketLoad::Missing,
        Err(_) => return TicketLoad::Corrupt,
    };
    if !meta.is_file()
        || is_link_or_reparse(&meta)
        || meta.file_type().is_symlink()
        || is_multi_link(&meta)
        || meta.len() > MAX_TICKET_FILE_BYTES
    {
        return TicketLoad::Corrupt;
    }
    let file = match open_checked_file(&path) {
        Ok(f) => f,
        Err(_) => return TicketLoad::Corrupt,
    };
    let Ok(file_meta) = file.metadata() else {
        return TicketLoad::Corrupt;
    };
    if !file_meta.is_file() || file_meta.len() != meta.len() {
        return TicketLoad::Corrupt;
    }
    #[cfg(unix)]
    if {
        use std::os::unix::fs::MetadataExt;
        file_meta.nlink() != 1 || meta.nlink() != 1
    } {
        return TicketLoad::Corrupt;
    }
    #[cfg(unix)]
    if file_identity(&file).ok()
        != Some({
            use std::os::unix::fs::MetadataExt;
            FileIdentity {
                dev: meta.dev(),
                ino: meta.ino(),
            }
        })
    {
        return TicketLoad::Corrupt;
    }
    let bytes = match read_file_limited(file, MAX_TICKET_FILE_BYTES) {
        Ok(b) => b,
        Err(_) => return TicketLoad::Corrupt,
    };
    let disk: TicketDisk = match serde_json::from_slice(&bytes) {
        Ok(d) => d,
        Err(_) => return TicketLoad::Corrupt,
    };
    if disk.v != TICKET_FORMAT_VERSION
        || disk.ticket != ticket
        || !is_lower_hex_of(&disk.binding_hash, 64)
        || disk.expires_ms <= disk.created_ms
        || disk.expires_ms - disk.created_ms > TICKET_TTL_MS
        || disk.entries.len() > MAX_TOKENS
    {
        return TicketLoad::Corrupt;
    }
    let core = disk.core();
    match verify_ticket_mac(key, &core, &disk.mac) {
        Ok(true) => TicketLoad::Loaded(disk),
        Ok(false) | Err(_) => TicketLoad::Corrupt,
    }
}

fn remove_ticket_file(dir: &Path, ticket: &str) {
    if validate_ticket_id(ticket).is_err() {
        return;
    }
    let path = ticket_file_path(dir, ticket);
    if let Ok(meta) = fs::symlink_metadata(&path) {
        if meta.is_file() || meta.file_type().is_symlink() {
            let _ = fs::remove_file(&path);
        }
    }
}

fn write_ticket_atomic(dir: &Path, disk: &TicketDisk) -> Result<(), String> {
    let bytes = serde_json::to_vec(disk).map_err(|_| "票据序列化失败。".to_string())?;
    if bytes.len() as u64 > MAX_TICKET_FILE_BYTES {
        return Err("票据内容超出大小限制。".to_string());
    }
    let tmp = dir.join(format!(
        ".tmp-{}.part",
        new_random_hex(16).map_err(|_| "无法生成临时票据名。".to_string())?
    ));
    let write_result = (|| {
        let mut opts = OpenOptions::new();
        opts.write(true).create_new(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            opts.mode(0o600).custom_flags(libc::O_NOFOLLOW);
        }
        let mut f = opts
            .open(&tmp)
            .map_err(|_| "无法创建票据临时文件。".to_string())?;
        use std::io::Write;
        f.write_all(&bytes)
            .map_err(|_| "写入票据失败。".to_string())?;
        f.sync_all().map_err(|_| "同步票据失败。".to_string())?;
        drop(f);

        let target = ticket_file_path(dir, &disk.ticket);
        #[cfg(windows)]
        unsafe {
            use std::os::windows::ffi::OsStrExt;
            let from: Vec<u16> = tmp
                .as_os_str()
                .encode_wide()
                .chain(std::iter::once(0))
                .collect();
            let to: Vec<u16> = target
                .as_os_str()
                .encode_wide()
                .chain(std::iter::once(0))
                .collect();
            if windows_sys::Win32::Storage::FileSystem::MoveFileExW(
                from.as_ptr(),
                to.as_ptr(),
                windows_sys::Win32::Storage::FileSystem::MOVEFILE_REPLACE_EXISTING
                    | windows_sys::Win32::Storage::FileSystem::MOVEFILE_WRITE_THROUGH,
            ) == 0
            {
                return Err("原子替换票据失败。".to_string());
            }
            set_file_hidden_best_effort(&target);
        }
        #[cfg(unix)]
        {
            fs::rename(&tmp, &target).map_err(|_| "原子替换票据失败。".to_string())?;
            if let Ok(df) = File::open(dir) {
                let _ = df.sync_all();
            }
        }
        Ok(())
    })();
    if write_result.is_err() {
        let _ = fs::remove_file(&tmp);
    }
    write_result
}

#[cfg(windows)]
fn set_file_hidden_best_effort(path: &Path) {
    use std::os::windows::ffi::OsStrExt;
    let wide: Vec<u16> = path
        .as_os_str()
        .encode_wide()
        .chain(std::iter::once(0))
        .collect();
    unsafe {
        let attrs = windows_sys::Win32::Storage::FileSystem::GetFileAttributesW(wide.as_ptr());
        if attrs != u32::MAX {
            let _ = windows_sys::Win32::Storage::FileSystem::SetFileAttributesW(
                wide.as_ptr(),
                attrs | windows_sys::Win32::Storage::FileSystem::FILE_ATTRIBUTE_HIDDEN,
            );
        }
    }
}

fn release_live_tokens_for_ticket(ticket: &str) {
    let removed = {
        let mut live = lock_ticket_live();
        live.remove(ticket).map(|entry| entry.tokens)
    };
    if let Some(tokens) = removed {
        release_tokens(&tokens);
    }
}

fn is_tmp_part_name(name: &str) -> bool {
    name.starts_with(".tmp-") && name.ends_with(".part")
}

fn remove_tmp_part_file(path: &Path) {
    if let Ok(fm) = fs::symlink_metadata(path) {
        if fm.is_file() && !fm.file_type().is_symlink() {
            let _ = fs::remove_file(path);
        }
    }
}

// Full scan of ONE existing canonical store directory. Never creates the
// directory or the key file. Caller must hold `lock_sweep_serial()`.
fn scan_store_dir_at(dir: &Path, now_ms: u64) -> StoreSweepCache {
    let mut cache = StoreSweepCache {
        dir: dir.to_path_buf(),
        initialized: false,
        next_check_ms: None,
        tmp_next_ms: None,
        expires: HashMap::new(),
    };
    let Ok(meta) = fs::symlink_metadata(dir) else {
        return cache;
    };
    if !meta.is_dir() || is_link_or_reparse(&meta) {
        return cache;
    }

    let key_opt = match read_store_key_existing(dir) {
        StoreKeyLookup::Found(k) => Some(k),
        StoreKeyLookup::Missing | StoreKeyLookup::Unreadable => None,
    };

    let Ok(rd) = fs::read_dir(dir) else {
        return cache;
    };
    let mut visited = 0usize;
    let mut to_release: Vec<String> = Vec::new();
    for entry in rd {
        if visited >= MAX_SWEEP_ENTRIES {
            break;
        }
        visited += 1;
        let Ok(entry) = entry else { continue };
        let name = entry.file_name();
        let Some(name) = name.to_str() else { continue };
        if let Some(stem) = name.strip_suffix(".json") {
            if !is_lower_hex_of(stem, 64) {
                continue;
            }
            let Some(key) = &key_opt else {
                // Without a readable local key, never delete persisted tickets.
                continue;
            };
            match load_ticket_from_dir(dir, stem, key) {
                TicketLoad::Missing => {}
                TicketLoad::Corrupt => {
                    remove_ticket_file(dir, stem);
                    to_release.push(stem.to_owned());
                }
                TicketLoad::Loaded(disk) => {
                    if now_ms >= disk.expires_ms {
                        remove_ticket_file(dir, stem);
                        to_release.push(stem.to_owned());
                    } else {
                        cache.expires.insert(stem.to_owned(), disk.expires_ms);
                    }
                }
            }
        } else if is_tmp_part_name(name) {
            if let Ok(meta) = fs::symlink_metadata(entry.path()) {
                if !meta.is_file() || meta.file_type().is_symlink() {
                    continue;
                }
                let mtime_ms = meta
                    .modified()
                    .ok()
                    .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
                    .map(|d| d.as_millis() as u64);
                let Some(mtime_ms) = mtime_ms else { continue };
                let deadline = mtime_ms.saturating_add(TMP_PART_TTL_MS);
                if now_ms >= deadline {
                    remove_tmp_part_file(&entry.path());
                } else {
                    cache.tmp_next_ms = Some(match cache.tmp_next_ms {
                        Some(prev) => prev.min(deadline),
                        None => deadline,
                    });
                }
            }
        }
    }
    cache.initialized = true;
    cache.recompute_next();
    for t in to_release {
        release_live_tokens_for_ticket(&t);
    }
    cache
}

// Incremental bookkeeping for a single ticket known to be written by this call.
fn note_ticket_cached(dir: &Path, ticket: &str, expires_ms: u64) {
    let mut map = lock_sweep_cache();
    if let Some(c) = map.get_mut(dir) {
        if c.initialized {
            c.expires.insert(ticket.to_owned(), expires_ms);
            c.recompute_next();
        }
    }
}

fn note_ticket_removed_cached(dir: &Path, ticket: &str) {
    let mut map = lock_sweep_cache();
    if let Some(c) = map.get_mut(dir) {
        c.expires.remove(ticket);
        c.recompute_next();
    }
}

// Ensure the store's cache is initialized at most once; while initialized and
// not due, never scan the directory. Caller holds `lock_sweep_serial()`.
fn ensure_store_cache_initialized(dir: &Path, now_ms: u64) {
    let needs_scan = !lock_sweep_cache()
        .get(dir)
        .is_some_and(|cache| cache.initialized && !cache.due_at(now_ms));
    if needs_scan {
        let fresh = scan_store_dir_at(dir, now_ms);
        lock_sweep_cache().insert(dir.to_path_buf(), fresh);
    }
}

fn sweep_due_cached_stores_at(now_ms: u64) {
    let due_dirs: Vec<PathBuf> = {
        let map = lock_sweep_cache();
        map.values()
            .filter(|c| c.due_at(now_ms))
            .map(|c| c.dir.clone())
            .collect()
    };
    if due_dirs.is_empty() {
        // Idle fast path: zero filesystem touches, zero key opens, zero serial lock.
        return;
    }

    let _serial = lock_sweep_serial();
    for dir in due_dirs {
        // Re-check due-ness under serial lock and re-verify the directory is still
        // a safe real directory (never follow a swapped symlink).
        let still_due = {
            let map = lock_sweep_cache();
            map.get(&dir).is_some_and(|c| c.due_at(now_ms))
        };
        if !still_due {
            continue;
        }
        let fresh = scan_store_dir_at(&dir, now_ms);
        let mut map = lock_sweep_cache();
        if fresh.initialized {
            map.insert(dir, fresh);
        } else {
            // Directory removed: drop stale cache so nothing points at a nonexistent path.
            map.remove(&dir);
        }
    }
}

fn startup_scan_existing_store(base_dir: &Path) {
    let Ok(Some(dir)) = open_ticket_dir(base_dir, false) else {
        return;
    };
    let now_ms = now_unix_ms();
    let _serial = lock_sweep_serial();
    // Skip if an explicit park/resume already initialized a fresher cache first.
    let already_ready = {
        let map = lock_sweep_cache();
        map.get(&dir)
            .is_some_and(|c| c.initialized && !c.due_at(now_ms))
    };
    if !already_ready {
        let fresh = scan_store_dir_at(&dir, now_ms);
        lock_sweep_cache().insert(dir, fresh);
    }
}

/// Startup hook for both macOS and Windows hosts.
///
/// Starts the single background maintenance loop and schedules one immediate
/// pass on a background thread that ONLY cleans an already-existing ticket
/// directory (never creates an empty directory or a key file, and never touches
/// real shares or user files). Subsequent idle ticks perform zero disk I/O until
/// the earliest cached expiry or tmp-part deadline is reached.
pub fn startup(app: &tauri::AppHandle) {
    ensure_cleanup_thread();
    let Ok(base) = app.path().app_local_data_dir() else {
        return;
    };
    std::thread::spawn(move || {
        startup_scan_existing_store(&base);
    });
}

// --- Ticket core operations (directory-injected for isolated tests) ------------

fn park_in_dir(base_dir: &Path, tokens: &[String], binding: &str) -> Result<String, String> {
    park_in_dir_at(base_dir, tokens, binding, now_unix_ms())
}

fn park_in_dir_at(
    base_dir: &Path,
    tokens: &[String],
    binding: &str,
    created_ms: u64,
) -> Result<String, String> {
    validate_binding(binding)?;
    if tokens.len() > MAX_TOKENS {
        return Err("单次暂存文件数量超出上限。".to_string());
    }
    for t in tokens {
        if !is_lower_hex_of(t, 32) {
            return Err("无效的文件引用。".to_string());
        }
    }

    let records: Vec<TokenRecord> = {
        let guard = lock_registry();
        let mut out = Vec::with_capacity(tokens.len());
        for t in tokens {
            let rec = guard
                .tokens
                .get(t.as_str())
                .ok_or("部分文件引用已失效，无法暂存，请重新选择文件。".to_string())?;
            out.push(rec.clone());
        }
        out
    };

    let dir = open_ticket_dir(base_dir, true)?.ok_or("票据存储目录不可用。".to_string())?;
    let _serial = lock_sweep_serial();
    ensure_store_cache_initialized(&dir, created_ms);
    let key = load_store_key(&dir)?;

    let binding_hash = compute_binding_digest_hex(&key, binding)?;
    let entries: Vec<TicketEntry> = records.iter().map(ticket_entry_from_record).collect();

    for _ in 0..8 {
        let ticket = new_random_hex(32)?;
        if fs::symlink_metadata(ticket_file_path(&dir, &ticket)).is_ok() {
            continue;
        }
        let core = TicketCore {
            v: TICKET_FORMAT_VERSION,
            ticket: ticket.clone(),
            created_ms,
            expires_ms: created_ms.saturating_add(TICKET_TTL_MS),
            binding_hash: binding_hash.clone(),
            entries: entries.clone(),
        };
        let mac = compute_ticket_mac_hex(&key, &core)?;
        let disk = TicketDisk::from_core(&core, mac);
        write_ticket_atomic(&dir, &disk)?;
        note_ticket_cached(&dir, &ticket, core.expires_ms);
        drop(_serial);
        // A freshly parked ticket has no resume-issued memory tokens of its own.
        release_live_tokens_for_ticket(&ticket);
        return Ok(ticket);
    }
    Err("生成安全票据失败，请重试。".to_string())
}

fn verify_ticket_entries(entries: &[TicketEntry]) -> Result<Vec<TokenRecord>, String> {
    if entries.len() > MAX_TOKENS {
        return Err("票据文件数量超出限制。".to_string());
    }
    let mut records = Vec::with_capacity(entries.len());
    for e in entries {
        let rec = token_record_from_ticket_entry(e)?;
        let name = rec
            .open_path
            .file_name()
            .and_then(|n| n.to_str())
            .ok_or("文件名称无效，无法恢复票据。".to_string())?;
        if !valid_name(name) || is_hidden_name(name) || is_blocked_name(name) {
            return Err("文件名称不符合安全规则，无法恢复票据。".to_string());
        }
        if !is_local_absolute(&rec.canonical_root) || is_dangerous_root(&rec.open_path) {
            return Err("文件位于受保护目录，无法恢复票据。".to_string());
        }
        if !(rec.open_path == rec.canonical_root || rec.open_path.starts_with(&rec.canonical_root))
        {
            return Err("票据中的文件越出所选根目录。".to_string());
        }
        let opened = open_verified_file(&rec).map_err(|e| {
            if e.contains("已被移动或删除") {
                "源文件暂时不可访问（可能已被移出或磁盘已卸载），票据已保留，请恢复后重试。"
                    .to_string()
            } else {
                e
            }
        })?;
        let meta = opened
            .metadata()
            .map_err(|_| "无法校验文件状态，请稍后重试。".to_string())?;
        if is_multi_link(&meta) {
            return Err("文件包含多重链接，无法恢复票据。".to_string());
        }
        let canon = fs::canonicalize(&rec.open_path)
            .map_err(|_| "文件暂时不可访问（可能已卸载），票据已保留，请稍后重试。".to_string())?;
        if !check_local_mount(&canon) {
            return Err("文件不在本地磁盘上，无法恢复票据。".to_string());
        }
        records.push(rec);
    }
    Ok(records)
}

fn resume_in_dir(base_dir: &Path, ticket: &str, binding: &str) -> Result<Vec<String>, String> {
    resume_in_dir_at(base_dir, ticket, binding, now_unix_ms())
}

fn resume_in_dir_at(
    base_dir: &Path,
    ticket: &str,
    binding: &str,
    now_ms: u64,
) -> Result<Vec<String>, String> {
    validate_ticket_id(ticket)?;
    validate_binding(binding)?;

    let dir = match open_ticket_dir(base_dir, false)? {
        Some(d) => d,
        None => {
            release_live_tokens_for_ticket(ticket);
            return Err("文件票据不存在或已释放，请重新选择文件。".to_string());
        }
    };
    let key = load_store_key(&dir)?;

    let disk = match load_ticket_from_dir(&dir, ticket, &key) {
        TicketLoad::Missing => {
            release_live_tokens_for_ticket(ticket);
            return Err("文件票据不存在或已释放，请重新选择文件。".to_string());
        }
        TicketLoad::Corrupt => {
            remove_ticket_file(&dir, ticket);
            note_ticket_removed_cached(&dir, ticket);
            release_live_tokens_for_ticket(ticket);
            return Err("文件票据已损坏或无效，已安全清理，请重新选择文件。".to_string());
        }
        TicketLoad::Loaded(d) => d,
    };

    if now_ms >= disk.expires_ms {
        remove_ticket_file(&dir, ticket);
        note_ticket_removed_cached(&dir, ticket);
        release_live_tokens_for_ticket(ticket);
        return Err("文件票据已过期（有效期 7 天），请重新选择文件。".to_string());
    }

    if !verify_binding_digest(&key, binding, &disk.binding_hash)? {
        return Err("票据与当前任务绑定不匹配，已拒绝恢复。".to_string());
    }

    let original_serialized =
        serde_json::to_vec(&disk.core()).map_err(|_| "票据读取失败。".to_string())?;

    // Re-verify all source files against snapshots and limits on EVERY resume.
    let records = verify_ticket_entries(&disk.entries)?;

    // Ensure ticket was neither released nor replaced while files were checked.
    let recheck = match load_ticket_from_dir(&dir, ticket, &key) {
        TicketLoad::Loaded(d) => d,
        _ => {
            note_ticket_removed_cached(&dir, ticket);
            release_live_tokens_for_ticket(ticket);
            return Err("文件票据已被释放，请重新选择文件。".to_string());
        }
    };
    let recheck_bytes =
        serde_json::to_vec(&recheck.core()).map_err(|_| "票据读取失败。".to_string())?;
    if recheck_bytes != original_serialized || now_unix_ms() >= recheck.expires_ms {
        return Err("文件票据状态已变化或已过期，请重试。".to_string());
    }

    // Idempotent resume: reuse live tokens if all are still registered for this ticket.
    {
        let live = lock_ticket_live();
        if let Some(existing) = live.get(ticket) {
            if existing.binding_hash == disk.binding_hash && existing.tokens.len() == records.len()
            {
                let mut guard = lock_registry();
                let mut all_present = true;
                for t in &existing.tokens {
                    if let Some(entry) = guard.tokens.get_mut(t.as_str()) {
                        entry.last_used = Instant::now();
                    } else {
                        all_present = false;
                        break;
                    }
                }
                if all_present {
                    return Ok(existing.tokens.clone());
                }
            }
        }
    }

    // Register fresh tokens from verified snapshots (works after restart too).
    let mut fresh = Vec::with_capacity(records.len());
    for rec in records {
        match register_token(
            rec.open_path,
            rec.canonical_root,
            (rec.size, rec.modified, rec.identity),
        ) {
            Ok(t) => fresh.push(t),
            Err(e) => {
                release_tokens(&fresh);
                return Err(e);
            }
        }
    }
    let previous = {
        let mut live = lock_ticket_live();
        live.insert(
            ticket.to_owned(),
            TicketLive {
                binding_hash: disk.binding_hash,
                tokens: fresh.clone(),
            },
        )
    };
    if let Some(prev) = previous {
        release_tokens(&prev.tokens);
    }
    Ok(fresh)
}

fn forget_in_dir(base_dir: &Path, ticket: &str, binding: &str) -> Result<(), String> {
    validate_ticket_id(ticket)?;
    validate_binding(binding)?;

    let dir_opt = open_ticket_dir(base_dir, false)?;
    if let Some(dir) = &dir_opt {
        let key = load_store_key(dir)?;
        match load_ticket_from_dir(dir, ticket, &key) {
            TicketLoad::Missing => {
                note_ticket_removed_cached(dir, ticket);
            }
            TicketLoad::Corrupt => {
                remove_ticket_file(dir, ticket);
                note_ticket_removed_cached(dir, ticket);
                release_live_tokens_for_ticket(ticket);
                return Ok(());
            }
            TicketLoad::Loaded(disk) => {
                if !verify_binding_digest(&key, binding, &disk.binding_hash)? {
                    return Err("票据与当前任务绑定不匹配，未执行释放。".to_string());
                }
                remove_ticket_file(dir, ticket);
                note_ticket_removed_cached(dir, ticket);
                release_live_tokens_for_ticket(ticket);
                return Ok(());
            }
        }
    }

    // Persisted ticket absent: idempotent repeat forget is safe; only release
    // in-memory tokens if the binding matches what this process issued earlier.
    let mut live = lock_ticket_live();
    if let Some(entry) = live.get(ticket) {
        let dir_for_key = dir_opt;
        let binding_ok = if let Some(dir) = dir_for_key {
            match load_store_key(&dir) {
                Ok(key) => {
                    verify_binding_digest(&key, binding, &entry.binding_hash).unwrap_or(false)
                }
                Err(_) => false,
            }
        } else {
            false
        };
        if binding_ok {
            let tokens = entry.tokens.clone();
            live.remove(ticket);
            drop(live);
            release_tokens(&tokens);
        }
    }
    Ok(())
}

// --- Tauri commands -------------------------------------------------------------

#[allow(dead_code)]
fn ticket_base_dir<R: tauri::Runtime>(window: &tauri::WebviewWindow<R>) -> Result<PathBuf, String> {
    if window.label() != expected_window() {
        return Err("此窗口无权操作文件票据。".to_string());
    }
    window
        .app_handle()
        .path()
        .app_local_data_dir()
        .map_err(|_| "无法定位本机应用数据目录。".to_string())
}

#[allow(dead_code)]
#[tauri::command]
pub async fn park_send_files(
    window: tauri::WebviewWindow,
    tokens: Vec<String>,
    binding: String,
) -> Result<String, String> {
    let base = ticket_base_dir(&window)?;
    tauri::async_runtime::spawn_blocking(move || park_in_dir(&base, &tokens, &binding))
        .await
        .map_err(|_| "暂存文件票据失败，请重试。".to_string())?
}

#[allow(dead_code)]
#[tauri::command]
pub async fn resume_send_files(
    window: tauri::WebviewWindow,
    ticket: String,
    binding: String,
) -> Result<Vec<String>, String> {
    let base = ticket_base_dir(&window)?;
    tauri::async_runtime::spawn_blocking(move || resume_in_dir(&base, &ticket, &binding))
        .await
        .map_err(|_| "恢复文件票据失败，请重试。".to_string())?
}

#[allow(dead_code)]
#[tauri::command]
pub async fn forget_send_files(
    window: tauri::WebviewWindow,
    ticket: String,
    binding: String,
) -> Result<(), String> {
    let base = ticket_base_dir(&window)?;
    tauri::async_runtime::spawn_blocking(move || forget_in_dir(&base, &ticket, &binding))
        .await
        .map_err(|_| "释放文件票据失败，请重试。".to_string())?
}

// ============================================================================
// Unit tests
// ============================================================================

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::{AtomicUsize, Ordering};

    static TEST_LOCK: Mutex<()> = Mutex::new(());

    struct TempDir {
        path: PathBuf,
    }
    impl TempDir {
        fn new(tag: &str) -> Self {
            static SEQ: AtomicUsize = AtomicUsize::new(1);
            let p = std::env::temp_dir().join(format!(
                "folio-send-test-{}-{}-{}",
                std::process::id(),
                tag,
                SEQ.fetch_add(1, Ordering::Relaxed)
            ));
            let _ = fs::remove_dir_all(&p);
            fs::create_dir_all(&p).unwrap();
            let path = fs::canonicalize(&p).unwrap_or(p);
            Self { path }
        }
        fn write(&self, rel: &str, data: &[u8]) -> PathBuf {
            let p = self.path.join(rel);
            fs::create_dir_all(p.parent().unwrap()).unwrap();
            fs::write(&p, data).unwrap();
            p
        }
    }
    impl Drop for TempDir {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.path);
        }
    }

    fn reset() {
        STOP_CLEANUP.store(false, Ordering::Relaxed);
        {
            let mut g = lock_registry();
            g.pending = None;
            g.tokens.clear();
        }
        lock_ticket_live().clear();
        lock_sweep_cache().clear();
    }

    fn simulate_process_restart() {
        let mut g = lock_registry();
        g.tokens.clear();
        g.pending = None;
        drop(g);
        lock_ticket_live().clear();
        lock_sweep_cache().clear();
    }

    fn token_order_paths(tokens: &[String]) -> Vec<PathBuf> {
        let guard = lock_registry();
        tokens
            .iter()
            .map(|t| guard.tokens.get(t).unwrap().open_path.clone())
            .collect()
    }

    fn take_now() -> TakeResult {
        take_for_window(expected_window()).unwrap()
    }

    #[test]
    fn pure_windows_paths_and_dangerous_roots() {
        // Pure path tests only: never touch C:/Windows or D:/.
        assert!(windows_is_local_absolute(r"C:\file.txt"));
        assert!(windows_is_local_absolute(r"D:\资料\a.txt"));
        assert!(windows_is_local_absolute(r"\\?\D:\folder\sub\file.bin"));
        assert!(windows_is_local_absolute("D:/资料/file.txt"));
        assert!(!windows_is_local_absolute(r"\\server\share\a.txt"));
        assert!(!windows_is_local_absolute(r"\\?\UNC\server\share\a"));
        assert!(!windows_is_local_absolute(r"\\.\PhysicalDrive0"));
        assert!(!windows_is_local_absolute(r"D:foo.txt"));
        assert!(!windows_is_local_absolute(r"D:\..\Windows\a"));
        assert!(!windows_is_local_absolute("relative\\a.txt"));

        // Allowed: files/subfolders on any local drive root (including D:\file.txt).
        assert!(!windows_dangerous_root(r"D:\file.txt"));
        assert!(!windows_dangerous_root(r"D:\资料\a.txt"));
        assert!(!windows_dangerous_root(r"E:\Projects\code"));
        assert!(!windows_dangerous_root(
            r"C:\Users\Alice\Documents\report.pdf"
        ));
        assert!(!windows_dangerous_root(r"C:\Users\Public\shared\f.zip"));
        assert!(!windows_dangerous_root(
            r"C:\Users\Alice\AppData\Local\Temp\out.bin"
        ));

        // Forbidden: whole drive roots and system roots regardless of drive letter.
        assert!(windows_dangerous_root(r"D:\"));
        assert!(windows_dangerous_root(r"C:\"));
        assert!(windows_dangerous_root(r"D:\Windows\System32"));
        assert!(windows_dangerous_root(r"D:\Program Files\app"));
        assert!(windows_dangerous_root(r"E:\ProgramData\pkg"));
        assert!(windows_dangerous_root(r"D:\System Volume Information\x"));
        assert!(windows_dangerous_root(r"D:\$Recycle.Bin\S-1"));
        assert!(windows_dangerous_root(r"C:\Users"));
        assert!(windows_dangerous_root(r"C:\Users\Alice"));
        assert!(windows_dangerous_root(
            r"D:\Users\Bob\AppData\Roaming\secret.txt"
        ));
        assert!(windows_dangerous_root(
            r"D:\Users\Bob\AppData\Local\Temp\..\Roaming"
        ));
    }

    #[test]
    fn pure_mac_paths_and_volumes_and_library_secrets() {
        // mac_dangerous_root is a pure cross-platform string policy check; only
        // host-OS is_local_absolute accepts '/' paths on Unix and 'C:' drives on Windows.
        #[cfg(unix)]
        {
            assert!(is_local_absolute(Path::new(
                "/Volumes/MyDrive/资料/file.txt"
            )));
            assert!(!is_local_absolute(Path::new("//nfs/share/file")));
        }
        #[cfg(windows)]
        {
            assert!(!is_local_absolute(Path::new(
                "/Volumes/MyDrive/资料/file.txt"
            )));
            assert!(!is_local_absolute(Path::new("//nfs/share/file")));
        }

        // /Volumes root and whole-volume roots are forbidden, subfolders/files allowed.
        assert!(mac_dangerous_root("/Volumes"));
        assert!(mac_dangerous_root("/Volumes/MyUSB"));
        assert!(!mac_dangerous_root("/Volumes/MyUSB/资料"));
        assert!(!mac_dangerous_root("/Volumes/MyDrive/资料/file.txt"));
        assert!(!mac_dangerous_root("/Volumes/Macintosh HD - Data/Users"));

        // Standard macOS system paths forbidden.
        assert!(mac_dangerous_root("/System/Library"));
        assert!(mac_dangerous_root("/Library/Preferences"));
        assert!(mac_dangerous_root("/usr/local"));
        assert!(mac_dangerous_root("/private/etc"));

        // ~/Library credential directories forbidden, ordinary files under Library/own project allowed.
        assert!(mac_dangerous_root("/Users/alice/Library/Keychains"));
        assert!(mac_dangerous_root(
            "/Users/alice/Library/Keychains/login.keychain-db"
        ));
        assert!(mac_dangerous_root(
            "/Users/alice/Library/Cookies/file.binarycookies"
        ));
        assert!(!mac_dangerous_root("/Users/alice/Library/Notes/myfile.txt"));
        assert!(!mac_dangerous_root("/Users/alice/Documents/report.pdf"));
        assert!(mac_dangerous_root("/Users/alice/Library"));
        assert!(mac_dangerous_root("/Users/alice"));
    }

    #[test]
    fn register_token_never_evicts_unexpired_tokens_when_full() {
        let _l = TEST_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        reset();
        // Fill registry to capacity with pure in-memory placeholder records (no files opened).
        let existing = "0123456789abcdef0123456789abcdef".to_string();
        {
            let mut guard = lock_registry();
            guard.tokens.clear();
            let sentinel_rec = TokenRecord {
                open_path: PathBuf::from("/tmp/keep"),
                canonical_root: PathBuf::from("/tmp"),
                size: 1,
                modified: UNIX_EPOCH,
                identity: FileIdentity {
                    #[cfg(unix)]
                    dev: 9,
                    #[cfg(unix)]
                    ino: 99,
                    #[cfg(windows)]
                    volume_serial: 9,
                    #[cfg(windows)]
                    file_index: 99,
                },
                last_used: Instant::now() - Duration::from_secs(3600), // older
            };
            for i in 1..MAX_TOKENS {
                guard
                    .tokens
                    .insert(format!("{i:032x}"), sentinel_rec.clone());
            }
            guard.tokens.insert(existing.clone(), sentinel_rec);
            assert_eq!(guard.tokens.len(), MAX_TOKENS);
        }
        let err = register_token(
            PathBuf::from("/tmp/y"),
            PathBuf::from("/tmp"),
            (1, UNIX_EPOCH, dummy_id()),
        )
        .unwrap_err();
        assert!(err.contains("上限"));
        // Pre-existing tokens were NOT evicted.
        assert_eq!(lock_registry().tokens.len(), MAX_TOKENS);
        reset();
    }

    #[cfg(unix)]
    fn dummy_id() -> FileIdentity {
        FileIdentity { dev: 1, ino: 1 }
    }
    #[cfg(windows)]
    fn dummy_id() -> FileIdentity {
        FileIdentity {
            volume_serial: 1,
            file_index: 1,
        }
    }

    #[test]
    fn single_file_chunked_and_renamed_path_rejected() {
        let _l = TEST_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        reset();
        let td = TempDir::new("single");
        let data: Vec<u8> = (0..(1024 * 1024 + 17)).map(|i| (i % 241) as u8).collect();
        let p = td.write("hello.txt", &data);
        stage(vec![p.clone()]);
        let res = take_now();
        assert_eq!(res.error, None, "{:?}", res.error);
        assert_eq!(res.files.len(), 1);
        let f = &res.files[0];
        assert_eq!(f.path, "hello.txt");
        assert_eq!(f.size, data.len() as u64);
        assert!(!f.dir);
        let token = f.token.clone().unwrap();

        assert_eq!(
            read_chunk_for_token(&token, 0, MAX_CHUNK).unwrap(),
            data[..MAX_CHUNK as usize]
        );
        assert_eq!(
            read_chunk_for_token(&token, MAX_CHUNK, (data.len() as u64) - MAX_CHUNK).unwrap(),
            data[MAX_CHUNK as usize..]
        );
        assert_eq!(
            read_chunk_for_token(&token, data.len() as u64, 0).unwrap(),
            Vec::<u8>::new()
        );

        let moved = td.path.join("moved.txt");
        fs::rename(&p, &moved).unwrap();
        fs::write(&p, b"replacement-file").unwrap();
        assert!(read_chunk_for_token(&token, 0, 16).is_err());
        assert!(read_chunk_for_token(&token, 0, MAX_CHUNK + 1).is_err());
        assert!(read_chunk_for_token(&token, data.len() as u64 + 1, 1).is_err());
        assert!(read_chunk_for_token("zzzz", 0, 1).is_err());
        assert!(!serde_json::to_string(&res)
            .unwrap()
            .contains(td.path.to_string_lossy().as_ref()));
    }

    #[test]
    fn nested_dirs_empty_dirs_and_explicit_skip_notice_without_partial_loss() {
        let _l = TEST_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        reset();
        let td = TempDir::new("tree");
        td.write("proj/a.txt", b"alpha");
        td.write("proj/sub/b.bin", &[1, 2, 3, 4]);
        td.write("proj/.hidden", b"secret");
        td.write("proj/id_rsa", b"priv");
        fs::create_dir_all(td.path.join("proj/empty/deep")).unwrap();
        #[allow(unused_mut)]
        let mut expect_link_notice = true;
        #[cfg(unix)]
        {
            std::os::unix::fs::symlink(td.path.join("proj/a.txt"), td.path.join("proj/sym"))
                .unwrap();
        }
        #[cfg(windows)]
        {
            match std::os::windows::fs::symlink_file(
                td.path.join("proj/a.txt"),
                td.path.join("proj/sym"),
            ) {
                Ok(()) => {
                    assert!(
                        fs::symlink_metadata(td.path.join("proj/sym"))
                            .unwrap()
                            .file_type()
                            .is_symlink(),
                        "created symlink must be recognized by lstat metadata"
                    );
                }
                Err(_) => {
                    // Unprivileged hosts may refuse symlink creation (Developer Mode off):
                    // fall back to a hard link, which walk_dir also classifies into links
                    // (is_multi_link / nNumberOfLinks > 1) and excludes without partial loss.
                    let target = td.path.join("proj/a.txt");
                    let link = td.path.join("proj/sym");
                    if fs::hard_link(&target, &link).is_ok() {
                        // walk_dir increments skips.links for multi-link files; assert below
                        // verifies notice and exclusion identically.
                    } else {
                        expect_link_notice = false;
                    }
                }
            }
        }
        stage(vec![td.path.join("proj")]);
        let res = take_now();
        // Root is complete: allowed items delivered; hidden/system/link items explicitly noticed.
        assert!(res.error.as_deref().unwrap_or("").contains("隐藏"));
        if expect_link_notice {
            assert!(res.error.as_deref().unwrap_or("").contains("链接"));
        }
        for expected in [
            "proj",
            "proj/a.txt",
            "proj/sub",
            "proj/sub/b.bin",
            "proj/empty",
            "proj/empty/deep",
        ] {
            assert!(
                res.files.iter().any(|f| f.path == expected),
                "missing {expected}"
            );
        }
        assert!(!res.files.iter().any(|f| f.path.contains("hidden")
            || f.path.contains("id_rsa")
            || f.path.ends_with("sym")));
        for f in res.files.iter().filter(|f| f.dir) {
            assert_eq!(f.size, 0);
            assert!(f.token.is_none());
        }

        let token = res
            .files
            .iter()
            .find(|f| f.path == "proj/a.txt")
            .unwrap()
            .token
            .clone()
            .unwrap();
        assert_eq!(read_chunk_for_token(&token, 1, 3).unwrap(), b"lph");
        release_tokens(std::slice::from_ref(&token));
        assert!(read_chunk_for_token(&token, 0, 1).is_err());
        release_tokens(std::slice::from_ref(&token)); // idempotent
    }

    #[test]
    fn depth_or_entry_limit_drops_entire_root_and_revokes_its_tokens() {
        let _l = TEST_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        reset();
        let td = TempDir::new("allornothing");

        // A good standalone file alongside a failing deep tree.
        let good = td.write("standalone.txt", b"standalone-ok");
        let mut deep = String::from("overdeep");
        for i in 1..(MAX_DEPTH + 4) {
            deep.push_str(&format!("/d{i}"));
        }
        td.write(&format!("{deep}/leaf.txt"), b"should-not-be-sent");

        stage(vec![good, td.path.join("overdeep")]);
        let res = take_now();
        let paths: Vec<&str> = res.files.iter().map(|f| f.path.as_str()).collect();
        assert_eq!(
            paths,
            vec!["standalone.txt"],
            "failed root must be excluded in full: {paths:?}"
        );
        assert!(res.error.as_deref().unwrap_or("").contains("整项排除"));

        // None of the partially scanned tokens from `overdeep` remain in the registry.
        assert_eq!(lock_registry().tokens.len(), 1);

        // Exceed entry budget -> whole root dropped.
        reset();
        let mut files = Vec::new();
        for i in 0..(MAX_ROOT_ENTRIES + 10) {
            files.push(format!("huge/f{i:05}.dat"));
        }
        for rel in files {
            td.write(&rel, b"z");
        }
        stage(vec![td.path.join("huge")]);
        let res2 = take_now();
        assert!(
            res2.files.is_empty(),
            "over-budget root must deliver zero partial entries"
        );
        assert!(res2.error.as_deref().unwrap_or("").contains("整项排除"));
        assert_eq!(lock_registry().tokens.len(), 0);
    }

    #[test]
    fn blocks_hidden_sensitive_nonlocal_and_dangerous_roots_with_notice() {
        let _l = TEST_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        reset();
        let td = TempDir::new("sec");
        td.write("keep.txt", b"ok");
        td.write("linked-source.txt", b"other");
        td.write(".env", b"secret");
        td.write("id_rsa", b"key");

        let mut roots = vec![
            td.path.join("keep.txt"),
            td.path.join(".env"),
            td.path.join("id_rsa"),
            PathBuf::from("/"),
            PathBuf::from("relative/a"),
        ];
        #[cfg(unix)]
        {
            std::os::unix::fs::symlink(td.path.join("keep.txt"), td.path.join("sym.txt")).unwrap();
            std::fs::hard_link(td.path.join("linked-source.txt"), td.path.join("hard.txt"))
                .unwrap();
            roots.push(td.path.join("sym.txt"));
            roots.push(td.path.join("hard.txt"));
        }
        #[cfg(windows)]
        {
            roots.push(PathBuf::from(r"\\server\share\a.txt"));
        }
        stage(roots);
        let res = take_now();
        assert!(res.error.is_some());
        let paths: Vec<&str> = res.files.iter().map(|f| f.path.as_str()).collect();
        assert_eq!(paths, vec!["keep.txt"]);
        assert!(is_dangerous_root(Path::new("/")));
        #[cfg(windows)]
        assert!(is_dangerous_root(Path::new(r"C:\Windows")));
        #[cfg(target_os = "macos")]
        {
            assert!(is_dangerous_root(Path::new("/System")));
            assert!(is_dangerous_root(Path::new("/Library")));
            assert!(is_dangerous_root(Path::new("/private/etc")));
        }
    }

    #[test]
    fn detects_size_and_mtime_changes_after_take() {
        let _l = TEST_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        reset();
        let td = TempDir::new("mut");
        let p = td.write("data.bin", b"0123456789");
        stage(vec![p.clone()]);
        let token = take_now().files[0].token.clone().unwrap();

        std::thread::sleep(Duration::from_millis(15));
        fs::write(&p, b"0123456789abcdef").unwrap();
        let future = SystemTime::now() + Duration::from_secs(60);
        OpenOptions::new()
            .write(true)
            .open(&p)
            .unwrap()
            .set_times(fs::FileTimes::new().set_modified(future))
            .unwrap();

        assert!(read_chunk_for_token(&token, 0, 4).is_err());
    }

    #[cfg(unix)]
    #[test]
    fn replacing_path_with_symlink_cannot_redirect_reads() {
        let _l = TEST_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        reset();
        let td = TempDir::new("replace");
        let secret = td.write("secret-target.txt", b"TARGET_SECRET");
        let p = td.write("picked.txt", b"ORIGINAL_DATA_1234");
        stage(vec![p.clone()]);
        let token = take_now().files[0].token.clone().unwrap();

        fs::remove_file(&p).unwrap();
        std::os::unix::fs::symlink(&secret, &p).unwrap();
        assert!(read_chunk_for_token(&token, 0, 8).is_err());
    }

    #[test]
    fn stage_consumed_once_expiry_window_auth_and_root_cap() {
        let _l = TEST_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        reset();
        let td = TempDir::new("misc");
        let p = td.write("a.txt", b"hello");
        stage(vec![p]);
        assert_eq!(take_now().files.len(), 1);
        let again = take_now();
        assert!(again.files.is_empty() && again.error.is_none());

        stage(vec![td.path.join("a.txt")]);
        assert!(take_for_window("other-window").is_err());
        assert_eq!(take_now().files.len(), 1);

        stage(vec![td.path.join("a.txt")]);
        if let Some(pr) = lock_registry().pending.as_mut() {
            pr.created = Instant::now() - PENDING_TTL - Duration::from_secs(1);
        }
        let expired = take_now();
        assert!(expired.files.is_empty() && expired.error.is_some());

        let mut many = Vec::new();
        for i in 0..(MAX_TOP_ITEMS + 5) {
            many.push(td.write(&format!("m{i:03}.txt"), b"x"));
        }
        stage(many);
        let res = take_now();
        assert_eq!(res.files.len(), MAX_TOP_ITEMS);
        assert!(res.error.is_some());
    }

    #[test]
    fn tokens_are_unique_and_well_formed() {
        let mut seen = HashSet::new();
        for _ in 0..256 {
            let t = new_token_hex().unwrap();
            assert_eq!(t.len(), 32);
            assert!(seen.insert(t));
        }
    }

    #[test]
    fn ticket_roundtrip_restart_order_and_disk_secrecy() {
        let _l = TEST_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        reset();
        let td = TempDir::new("ticket-roundtrip");
        let base = td.path.join("local-data");
        let p1 = td.write("alpha.txt", b"alpha-content");
        let p2 = td.write("dir/beta.bin", b"beta-content-123");
        stage(vec![p1.clone(), p2.clone()]);
        let files = take_now().files;
        let orig_tokens: Vec<String> = files.iter().filter_map(|f| f.token.clone()).collect();
        assert_eq!(orig_tokens.len(), 2);

        let binding = new_random_hex(32).unwrap();
        let ticket = park_in_dir(&base, &orig_tokens, &binding).unwrap();
        assert_eq!(ticket.len(), 64);
        assert!(is_lower_hex_of(&ticket, 64));

        // Disk files must never contain plaintext tokens or binding.
        let store = base.join(TICKET_SUBDIR_NAME);
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            assert_eq!(
                fs::metadata(&store).unwrap().permissions().mode() & 0o777,
                0o700
            );
        }
        let ticket_text = fs::read_to_string(store.join(format!("{ticket}.json"))).unwrap();
        for tok in &orig_tokens {
            assert!(!ticket_text.contains(tok), "plaintext token leaked to disk");
        }
        assert!(
            !ticket_text.contains(&binding),
            "plaintext binding leaked to disk"
        );

        // Simulate process restart: all in-memory tokens vanish.
        simulate_process_restart();
        assert!(read_chunk_for_token(&orig_tokens[0], 0, 4).is_err());

        let resumed = resume_in_dir(&base, &ticket, &binding).unwrap();
        assert_eq!(resumed.len(), 2);
        assert_eq!(token_order_paths(&resumed), vec![p1.clone(), p2.clone()]);
        assert_eq!(
            read_chunk_for_token(&resumed[0], 0, 13).unwrap(),
            b"alpha-content"
        );
        assert_eq!(
            read_chunk_for_token(&resumed[1], 0, 16).unwrap(),
            b"beta-content-123"
        );

        // Idempotent resume in the same process returns the same token set.
        let resumed_again = resume_in_dir(&base, &ticket, &binding).unwrap();
        assert_eq!(resumed_again, resumed);

        // Another restart issues fresh working tokens from the same ticket.
        simulate_process_restart();
        let after_restart2 = resume_in_dir(&base, &ticket, &binding).unwrap();
        assert_eq!(token_order_paths(&after_restart2), vec![p1, p2]);

        forget_in_dir(&base, &ticket, &binding).unwrap();
        assert!(!store.join(format!("{ticket}.json")).exists());
        assert!(read_chunk_for_token(&after_restart2[0], 0, 4).is_err());
        // Repeat forget is idempotent.
        forget_in_dir(&base, &ticket, &binding).unwrap();
        reset();
    }

    #[test]
    fn ticket_binding_isolation_and_cross_ticket_non_reuse() {
        let _l = TEST_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        reset();
        let td = TempDir::new("ticket-binding");
        let base = td.path.join("local-data");
        let a = td.write("a.txt", b"aaa");
        let b = td.write("b.txt", b"bbbb");
        stage(vec![a.clone(), b.clone()]);
        let files = take_now().files;
        let ta = files[0].token.clone().unwrap();
        let tb = files[1].token.clone().unwrap();

        let bind_a = "binding-alpha".to_string();
        let bind_b = "binding-beta".to_string();
        let ticket_a = park_in_dir(&base, std::slice::from_ref(&ta), &bind_a).unwrap();
        let ticket_b = park_in_dir(&base, std::slice::from_ref(&tb), &bind_b).unwrap();

        assert_ne!(ticket_a, ticket_b);
        assert!(resume_in_dir(&base, &ticket_a, &bind_b).is_err());
        assert!(resume_in_dir(&base, &ticket_b, &bind_a).is_err());
        assert!(resume_in_dir(&base, &ticket_a, "").is_err());
        assert!(resume_in_dir(&base, "../etc/passwd", &bind_a).is_err());
        assert!(resume_in_dir(&base, &ticket_a.to_uppercase(), &bind_a).is_err());

        // Wrong-binding forget must neither delete nor release the other ticket.
        assert!(forget_in_dir(&base, &ticket_a, &bind_b).is_err());

        // Copying A's file onto B's filename breaks the ticket id MAC binding:
        // neither A's binding nor B's binding can resume a file renamed to another ticket id.
        let store = base.join(TICKET_SUBDIR_NAME);
        fs::copy(
            store.join(format!("{ticket_a}.json")),
            store.join(format!("{ticket_b}.json")),
        )
        .unwrap();
        assert!(resume_in_dir(&base, &ticket_b, &bind_b).is_err());
        assert!(!store.join(format!("{ticket_b}.json")).exists());
        assert!(resume_in_dir(&base, &ticket_b, &bind_b).is_err());

        // Original ticket A is still valid, and now correct forget works.
        assert!(resume_in_dir(&base, &ticket_a, &bind_a).is_ok());
        assert!(forget_in_dir(&base, &ticket_a, &bind_a).is_ok());
        assert!(!store.join(format!("{ticket_a}.json")).exists());
        reset();
    }

    #[test]
    fn ticket_rejects_tampered_content_mtime_change_and_symlink_swap() {
        let _l = TEST_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        reset();
        let td = TempDir::new("ticket-tamper");
        let base = td.path.join("local-data");
        let p = td.write("data.txt", b"0123456789");
        stage(vec![p.clone()]);
        let tok = take_now().files[0].token.clone().unwrap();
        let binding = "bind-tamper".to_string();

        // 1) Content tampering: even editing size in JSON is caught by MAC.
        let t1 = park_in_dir(&base, std::slice::from_ref(&tok), &binding).unwrap();
        let f1 = base.join(TICKET_SUBDIR_NAME).join(format!("{t1}.json"));
        let orig = fs::read_to_string(&f1).unwrap();
        let mut parsed: serde_json::Value = serde_json::from_str(&orig).unwrap();
        parsed["entries"][0]["size"] = serde_json::json!(1);
        fs::write(&f1, serde_json::to_vec(&parsed).unwrap()).unwrap();
        assert!(resume_in_dir(&base, &t1, &binding).is_err());
        assert!(!f1.exists(), "tampered ticket must be cleaned up");

        // 2) Source mtime/size change: ticket is KEPT on disk, but resume fails safely.
        let t2 = park_in_dir(&base, std::slice::from_ref(&tok), &binding).unwrap();
        let f2 = base.join(TICKET_SUBDIR_NAME).join(format!("{t2}.json"));
        std::thread::sleep(Duration::from_millis(15));
        fs::write(&p, b"0123456789CHANGED").unwrap();
        assert!(resume_in_dir(&base, &t2, &binding).is_err());
        assert!(
            f2.exists(),
            "modified source must not destroy an otherwise valid ticket"
        );

        // 3) Replacing path with symlink is refused.
        #[cfg(unix)]
        {
            fs::remove_file(&p).unwrap();
            let target = td.write("target.txt", b"0123456789");
            std::os::unix::fs::symlink(&target, &p).unwrap();
            assert!(resume_in_dir(&base, &t2, &binding).is_err());
            assert!(f2.exists());
        }
        reset();
    }

    #[test]
    fn ticket_unmounted_source_preserved_then_recovered_and_expiry_reaped() {
        let _l = TEST_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        reset();
        let td = TempDir::new("ticket-unmount");
        let base = td.path.join("local-data");
        let mount = td.path.join("fake-mount");
        fs::create_dir_all(&mount).unwrap();
        let p = mount.join("usb-file.txt");
        fs::write(&p, b"usb-payload").unwrap();
        stage(vec![p.clone()]);
        let tok = take_now().files[0].token.clone().unwrap();
        let binding = "bind-unmount".to_string();
        let now_ms = now_unix_ms();
        let ticket = park_in_dir_at(&base, std::slice::from_ref(&tok), &binding, now_ms).unwrap();
        let ticket_file = base.join(TICKET_SUBDIR_NAME).join(format!("{ticket}.json"));

        // Unmount: move entire directory away. Resume fails without destroying ticket.
        let parked_mount = td.path.join("unmounted-shelf");
        fs::rename(&mount, &parked_mount).unwrap();
        assert!(!p.exists(), "p must be absent while unmounted");
        let err = resume_in_dir_at(&base, &ticket, &binding, now_ms + 1000).unwrap_err();
        assert!(
            ticket_file.exists(),
            "unmount must not destroy ticket: {err}"
        );
        assert!(err.contains("稍后重试") || err.contains("已保留"), "{err}");

        // Remount: path is available again and same bytes / inode / mtime resume cleanly.
        fs::rename(&parked_mount, &mount).unwrap();
        assert!(p.exists(), "p should exist after remount: {:?}", p);
        let resumed = resume_in_dir_at(&base, &ticket, &binding, now_ms + 2000).unwrap();
        assert_eq!(
            read_chunk_for_token(&resumed[0], 0, 11).unwrap(),
            b"usb-payload"
        );

        // Expiry: beyond 7 days, ticket is deleted and live tokens released.
        let expired =
            resume_in_dir_at(&base, &ticket, &binding, now_ms + TICKET_TTL_MS + 1).unwrap_err();
        assert!(expired.contains("过期"), "{expired}");
        assert!(!ticket_file.exists());
        assert!(read_chunk_for_token(&resumed[0], 0, 4).is_err());
        reset();
    }

    #[test]
    fn ticket_store_directory_symlink_redirect_refused() {
        let _l = TEST_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        reset();
        let td = TempDir::new("ticket-redirect");
        let base = td.path.join("local-data");
        fs::create_dir_all(&base).unwrap();
        let attacker = td.path.join("attacker-dir");
        fs::create_dir_all(&attacker).unwrap();
        #[cfg(unix)]
        {
            std::os::unix::fs::symlink(&attacker, base.join(TICKET_SUBDIR_NAME)).unwrap();
            let p = td.write("x.txt", b"secret-x");
            stage(vec![p]);
            let tok = take_now().files[0].token.clone().unwrap();
            assert!(park_in_dir(&base, &[tok], "bind-redir").is_err());
            // Attacker directory must not receive any ticket files.
            assert_eq!(fs::read_dir(&attacker).unwrap().count(), 0);
        }
        reset();
    }

    #[test]
    fn ticket_rejects_absolute_traversal_ids_and_oversize_entries() {
        let _l = TEST_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        reset();
        let td = TempDir::new("ticket-ids");
        let base = td.path.join("local-data");
        let dir = open_ticket_dir(&base, true).unwrap().unwrap();
        let _key = load_store_key(&dir).unwrap();
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            assert_eq!(
                fs::metadata(dir.join(TICKET_KEY_FILE))
                    .unwrap()
                    .permissions()
                    .mode()
                    & 0o777,
                0o600
            );
        }
        for bad in [
            "/etc/passwd",
            "..",
            "../ticket",
            "a/b",
            r"C:\Windows\x",
            "",
            &"A".repeat(64),
            &"0".repeat(63),
            &"g".repeat(64),
        ] {
            assert!(resume_in_dir(&base, bad, "b").is_err(), "must reject {bad}");
            assert!(
                forget_in_dir(&base, bad, "b").is_err(),
                "forget must reject malformed ticket {bad}"
            );
        }
        assert!(forget_in_dir(&base, &"0".repeat(64), "b").is_ok());
        assert!(park_in_dir(&base, &[], &"x".repeat(MAX_BINDING_BYTES + 1)).is_err());

        // Entry-level quota and path bounds are re-enforced on decode.
        let mut e = TicketEntry {
            open_path: td.path.join("a.txt").to_string_lossy().into_owned(),
            canonical_root: td.path.to_string_lossy().into_owned(),
            size: MAX_ROOT_BYTES + 1,
            mtime_sec: 1,
            mtime_nsec: 0,
            id_a: 1,
            id_b: 1,
        };
        assert!(token_record_from_ticket_entry(&e).is_err());
        e.size = 1;
        e.open_path = format!("/tmp/{}", "a".repeat(MAX_TICKET_PATH_BYTES));
        assert!(token_record_from_ticket_entry(&e).is_err());
        e.open_path = "/tmp/nul\0byte".to_string();
        assert!(token_record_from_ticket_entry(&e).is_err());

        // Sweep cleans expired tickets without touching fresh ones.
        let f = td.write("s.txt", b"sweep-me");
        stage(vec![f]);
        let tok = take_now().files[0].token.clone().unwrap();
        let now_ms = now_unix_ms();
        let t_old = park_in_dir_at(
            &base,
            std::slice::from_ref(&tok),
            "old-bind",
            now_ms - TICKET_TTL_MS - 10,
        )
        .unwrap();
        let t_new = park_in_dir_at(&base, std::slice::from_ref(&tok), "new-bind", now_ms).unwrap();
        // Background tick before t_old is due (its created+TTL is in the past here so already due);
        // use sweep_due_cached_stores_at with cache-driven due check.
        sweep_due_cached_stores_at(now_ms);
        assert!(!dir.join(format!("{t_old}.json")).exists());
        assert!(dir.join(format!("{t_new}.json")).exists());
        reset();
    }
    #[test]
    fn ticket_large_multichunk_file_survives_restart_and_rejects_replacement() {
        let _l = TEST_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        reset();
        let td = TempDir::new("ticket-large");
        let base = td.path.join("local-data");
        // Multi-chunk payload (3 * MAX_CHUNK + tail) generated deterministically.
        let total_len = (MAX_CHUNK as usize) * 3 + 12345;
        let data: Vec<u8> = (0..total_len).map(|i| ((i * 31 + 7) % 251) as u8).collect();
        let p = td.write("large-video.bin", &data);
        stage(vec![p.clone()]);
        let orig = take_now().files[0].token.clone().unwrap();
        let binding = "large-file-binding-64hex".to_string();
        let ticket = park_in_dir(&base, std::slice::from_ref(&orig), &binding).unwrap();

        simulate_process_restart();
        let tokens = resume_in_dir(&base, &ticket, &binding).unwrap();
        assert_eq!(tokens.len(), 1);
        // Verify non-contiguous chunk offsets across boundaries and EOF.
        for (off, len) in [
            (0u64, MAX_CHUNK),
            (MAX_CHUNK, MAX_CHUNK),
            (MAX_CHUNK * 2, MAX_CHUNK),
            (MAX_CHUNK * 3, 12345),
            (total_len as u64, 0),
        ] {
            let expected_end = if len == 0 {
                off as usize
            } else {
                (off + len) as usize
            };
            let got = read_chunk_for_token(&tokens[0], off, len).unwrap();
            assert_eq!(got, data[off as usize..expected_end]);
        }
        // Out-of-bounds beyond snapshotted size is refused.
        assert!(read_chunk_for_token(&tokens[0], total_len as u64, 1).is_err());

        // Append + mtime tamper attempt cannot be read with cross-session tokens.
        {
            use std::io::Write;
            let mut f = OpenOptions::new().append(true).open(&p).unwrap();
            f.write_all(b"extra").unwrap();
        }
        assert!(read_chunk_for_token(&tokens[0], 0, 16).is_err());
        assert!(resume_in_dir(&base, &ticket, &binding).is_err());
        // Ticket itself remains parked (source changed, ticket not forged/expired).
        assert!(base
            .join(TICKET_SUBDIR_NAME)
            .join(format!("{ticket}.json"))
            .exists());
        reset();
    }
    #[test]
    fn local_absolute_matches_host_os_policy() {
        if cfg!(windows) {
            assert!(is_local_absolute(Path::new(r"C:\Users\Alice\file.txt")));
            assert!(is_local_absolute(Path::new("D:/资料/a.bin")));
            assert!(!is_local_absolute(Path::new("/Volumes/USB/a.txt")));
            assert!(!is_local_absolute(Path::new("//server/share/a")));
            assert!(!is_local_absolute(Path::new(r"\\server\share\a")));
        } else {
            assert!(is_local_absolute(Path::new("/Volumes/USB/a.txt")));
            assert!(is_local_absolute(Path::new("/tmp/a")));
            assert!(!is_local_absolute(Path::new("//server/share/a")));
            assert!(!is_local_absolute(Path::new(r"C:\Users\Alice\file.txt")));
        }
        // mac_dangerous_root itself is platform-independent pure logic and still blocks secrets.
        assert!(mac_dangerous_root("/Volumes/USB"));
        assert!(mac_dangerous_root("/Users/a/Library/Keychains"));
    }

    fn write_raw_ticket_with_key(
        dir: &Path,
        key: &[u8; 32],
        ticket: &str,
        expires_ms: u64,
    ) -> TicketDisk {
        let core = TicketCore {
            v: TICKET_FORMAT_VERSION,
            ticket: ticket.to_owned(),
            created_ms: expires_ms.saturating_sub(TICKET_TTL_MS),
            expires_ms,
            binding_hash: "a".repeat(64),
            entries: Vec::new(),
        };
        let mac = compute_ticket_mac_hex(key, &core).unwrap();
        let disk = TicketDisk::from_core(&core, mac);
        write_ticket_atomic(dir, &disk).unwrap();
        disk
    }

    #[test]
    fn startup_cleanup_never_creates_dir_or_key_and_cleans_existing_without_key_safety() {
        let _l = TEST_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        reset();

        // 1) Neither base dir nor ticket dir exists: must create nothing at all.
        let td = TempDir::new("startup-nonexistent");
        let base = td.path.join("not-yet-created");
        startup_scan_existing_store(&base);
        assert!(!base.exists(), "startup must not create app_local_data_dir");
        let dir_path = base.join(TICKET_SUBDIR_NAME);
        startup_scan_existing_store(&base);
        assert!(
            !dir_path.exists(),
            "startup must not create send-tickets-v1"
        );

        // 2) Ticket subdir exists, but store.key does NOT exist: startup must NOT create a key
        // and must NOT delete unverifiable ticket files (key may simply be temporarily unreadable).
        let dir = open_ticket_dir(&base, true).unwrap().unwrap();
        let orphan_ticket = "ab".repeat(32);
        write_raw_ticket_with_key(&dir, &[9u8; 32], &orphan_ticket, now_unix_ms() + 100_000);
        startup_scan_existing_store(&base);
        assert!(
            !dir.join(TICKET_KEY_FILE).exists(),
            "startup must not create store.key"
        );
        assert!(
            dir.join(format!("{orphan_ticket}.json")).exists(),
            "must not delete tickets when key is absent"
        );
        // Cache initialized with no tickets tracked and no pending check (no tmp files).
        {
            let map = lock_sweep_cache();
            let c = map.get(&dir).unwrap();
            assert!(c.initialized && c.next_check_ms.is_none());
        }

        // 3) Now key exists with expired & fresh tickets plus old & young .tmp files.
        reset();
        let key = load_store_key(&dir).unwrap();
        let now_ms = now_unix_ms();
        let exp_t = "11".repeat(32);
        let fresh_t = "22".repeat(32);
        write_raw_ticket_with_key(&dir, &key, &exp_t, now_ms - 5_000);
        write_raw_ticket_with_key(&dir, &key, &fresh_t, now_ms + 3_600_000);

        let tmp_old = dir.join(".tmp-11111111111111111111111111111111.part");
        fs::write(&tmp_old, b"partial").unwrap();
        OpenOptions::new()
            .write(true)
            .open(&tmp_old)
            .unwrap()
            .set_times(
                fs::FileTimes::new()
                    .set_modified(UNIX_EPOCH + Duration::from_millis(now_ms - 2 * TMP_PART_TTL_MS)),
            )
            .unwrap();
        let tmp_young = dir.join(".tmp-22222222222222222222222222222222.part");
        fs::write(&tmp_young, b"partial").unwrap();

        startup_scan_existing_store(&base);
        assert!(!dir.join(format!("{exp_t}.json")).exists());
        assert!(dir.join(format!("{fresh_t}.json")).exists());
        assert!(
            !tmp_old.exists(),
            "tmp part older than 1h cleaned at startup"
        );
        assert!(
            tmp_young.exists(),
            "fresh tmp part must remain until 1h TTL"
        );

        // Cache's next_check_ms equals min(earliest ticket expiry, young tmp 1h deadline).
        let expected_tmp_deadline = fs::metadata(&tmp_young)
            .unwrap()
            .modified()
            .unwrap()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_millis() as u64
            + TMP_PART_TTL_MS;
        {
            let map = lock_sweep_cache();
            let c = map.get(&dir).unwrap();
            let expected_next = (now_ms + 3_600_000).min(expected_tmp_deadline);
            assert_eq!(c.next_check_ms, Some(expected_next));
            assert!(!c.due_at(now_ms), "not due immediately after cleanup");
        }
        reset();
    }

    #[test]
    fn cache_driven_sweep_is_idle_without_disk_scan_until_earliest_deadline() {
        let _l = TEST_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        reset();
        let td = TempDir::new("cache-idle");
        let base = td.path.join("local-data");
        let f = td.write("idle.txt", b"idle-content");
        stage(vec![f]);
        let tok = take_now().files[0].token.clone().unwrap();
        let now_ms = now_unix_ms();

        // Park two tickets via public path; second park must NOT full-scan the directory.
        let t1 = park_in_dir_at(&base, std::slice::from_ref(&tok), "b1", now_ms).unwrap();
        let dir = open_ticket_dir(&base, false).unwrap().unwrap();
        // Drop an expired ticket directly onto disk bypassing park (not in cache).
        let key = load_store_key(&dir).unwrap();
        let external_exp = "ee".repeat(32);
        write_raw_ticket_with_key(&dir, &key, &external_exp, now_ms - 100);

        let t2 = park_in_dir_at(&base, std::slice::from_ref(&tok), "b2", now_ms).unwrap();
        {
            let map = lock_sweep_cache();
            let c = map.get(&dir).unwrap();
            // t1 was in cache, external_exp was NOT discovered because park skipped full scan.
            assert!(c.expires.contains_key(&t1) && c.expires.contains_key(&t2));
            assert!(
                !c.expires.contains_key(&external_exp),
                "park must not full-scan dir"
            );
            assert_eq!(c.next_check_ms, Some(now_ms + TICKET_TTL_MS));
        }

        // Idle background tick before next_check_ms: must NOT touch external_exp on disk.
        sweep_due_cached_stores_at(now_ms + 60_000);
        assert!(
            dir.join(format!("{external_exp}.json")).exists(),
            "no disk scan should occur while nothing is due in cache"
        );

        // Once earliest cached expiry is reached, re-scan runs and removes expired items.
        sweep_due_cached_stores_at(now_ms + TICKET_TTL_MS + 1);
        assert!(!dir.join(format!("{external_exp}.json")).exists());
        assert!(!dir.join(format!("{t1}.json")).exists());
        assert!(!dir.join(format!("{t2}.json")).exists());

        // Resume / forget cache maintenance: valid forget removes from cache; wrong-binding keeps.
        // (Above full expiry scan released expired live tokens; use the surviving t2 tokens or re-take.)
        reset();
        stage(vec![td.path.join("idle.txt")]);
        let tok = take_now().files[0].token.clone().unwrap();
        let t3 = park_in_dir(&base, std::slice::from_ref(&tok), "bind-3").unwrap();
        assert!(lock_sweep_cache()
            .get(&dir)
            .unwrap()
            .expires
            .contains_key(&t3));
        assert!(forget_in_dir(&base, &t3, "wrong-binding").is_err());
        assert!(lock_sweep_cache()
            .get(&dir)
            .unwrap()
            .expires
            .contains_key(&t3));
        forget_in_dir(&base, &t3, "bind-3").unwrap();
        assert!(!lock_sweep_cache()
            .get(&dir)
            .unwrap()
            .expires
            .contains_key(&t3));
        reset();
    }

    #[test]
    fn startup_scan_is_idempotent_and_keeps_tmp_deadline_after_restart_simulation() {
        let _l = TEST_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        reset();
        let td = TempDir::new("startup-repeat");
        let base = td.path.join("local-data");
        let dir = open_ticket_dir(&base, true).unwrap().unwrap();
        let key = load_store_key(&dir).unwrap();
        let now_ms = now_unix_ms();
        let exp_t = "33".repeat(32);
        write_raw_ticket_with_key(&dir, &key, &exp_t, now_ms + 60_000);

        startup_scan_existing_store(&base);
        // Simulate restart (cache dropped) and run startup again: still idempotent.
        lock_sweep_cache().clear();
        startup_scan_existing_store(&base);
        assert!(dir.join(format!("{exp_t}.json")).exists());
        let next = lock_sweep_cache().get(&dir).unwrap().next_check_ms;
        assert_eq!(next, Some(now_ms + 60_000));

        // Concurrent parks and forgets never panic or deadlock with concurrent due sweeps.
        let f = td.write("conc.txt", b"concurrent-payload");
        stage(vec![f]);
        let tok = take_now().files[0].token.clone().unwrap();
        let base_c = base.clone();
        let dir_c = dir.clone();
        let mut handles = Vec::new();
        for i in 0..4 {
            let b = base_c.clone();
            let t = tok.clone();
            let d = dir_c.clone();
            handles.push(std::thread::spawn(move || {
                for j in 0..8 {
                    let bind = format!("bind-{i}-{j}");
                    let tk = park_in_dir(&b, std::slice::from_ref(&t), &bind).unwrap();
                    let _ = resume_in_dir(&b, &tk, &bind);
                    forget_in_dir(&b, &tk, &bind).unwrap();
                }
                let _ = sweep_due_cached_stores_at(now_unix_ms() + i as u64);
                drop(d);
            }));
        }
        for h in handles {
            h.join().unwrap();
        }
        // Only the pre-existing fresh ticket remains on disk.
        assert!(dir.join(format!("{exp_t}.json")).exists());
        assert_eq!(
            fs::read_dir(&dir)
                .unwrap()
                .filter_map(|e| e.ok())
                .filter(|e| e.file_name().to_string_lossy().ends_with(".json"))
                .count(),
            1
        );
        reset();
    }
}

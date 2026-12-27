#!/usr/bin/env python3
"""Offline brand, upgrade-compatibility and NSIS static regression for Folio 书匣.

By default this compiles disposable dummy variants when makensis is present.
FOLIO_AUMID_WINE=1 also tests installation and removal in a fresh Wine prefix
with private shell folders. No system installation or notifications are needed.
"""
import json
import os
from pathlib import Path
import re
import shutil
import struct
import subprocess
import sys
import tempfile
import time

PROJECT = Path(__file__).resolve().parents[1]


def check(condition, message):
    if not condition:
        raise AssertionError(message)


def static_checks():
    raw_nsi = (PROJECT / "installer.nsi").read_bytes()
    check(raw_nsi.startswith(b"\xef\xbb\xbf"), "installer.nsi must keep UTF-8 BOM for makensis")
    # A fresh checkout follows .gitattributes and uses CRLF for NSIS.
    nsi = raw_nsi.decode("utf-8-sig").replace("\r\n", "\n")

    for needle in (
        '!define PRODUCT_NAME "Folio 书匣"',
        '!define PRODUCT_SHORT_NAME "Folio"',
        '!define PRODUCT_FULL_NAME "Folio 书匣"',
        '!define PRODUCT_VERSION "1.5.0"',
        'OutFile "Folio-Setup-${PRODUCT_VERSION}-x64.exe"',
        'OutFile "Folio-Setup-${PRODUCT_VERSION}-x64-NoWinFsp.exe"',
        'VIAddVersionKey "ProductName" "Folio 书匣"',
        'VIAddVersionKey "LegalCopyright" "IsletDrive contributors"',
        'MUI_FINISHPAGE_TITLE "Folio 书匣安装完成"',
        'CreateShortCut "$DESKTOP\\${PRODUCT_SHORT_NAME}.lnk"',
        'CreateShortCut "$SMPROGRAMS\\${PRODUCT_SHORT_NAME}.lnk"',
        '!insertmacro RemoveOwnedShortcut "$DESKTOP\\${PRODUCT_SHORT_NAME}.lnk" "${SENDTO_LINK_TARGET}"',
        '!insertmacro RemoveOwnedShortcut "$SMPROGRAMS\\${PRODUCT_SHORT_NAME}.lnk" "${SENDTO_LINK_TARGET}"',
        'https://github.com/winfsp/winfsp',
        'WinFsp - Windows File System Proxy, Copyright (C) Bill Zissimopoulos',
    ):
        check(needle in nsi, f"installer.nsi missing: {needle}")

    # Technical identifiers and install state paths must remain unchanged.
    for needle in (
        '!define DEFAULT_DIR "$LOCALAPPDATA\\Programs\\IsletDrive"',
        '!define UNINSTALL_KEY "Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\IsletDrive"',
        '"$INSTDIR\\islet-desktop.exe"',
        '"$INSTDIR\\islet-storage.exe"',
        '"Software\\Microsoft\\Windows\\CurrentVersion\\Run" "IsletDrive"',
        r'Software\Classes\Directory\shell\IsletDrive.Share',
        r'Software\Classes\Directory\Background\shell\IsletDrive.Share',
        'File /oname=islet-desktop.exe',
        'File /oname=islet-storage.exe',
    ):
        check(needle in nsi, f"compatibility identifier missing: {needle}")

    for folder in ("$DESKTOP", "$SMPROGRAMS"):
        link = folder + r"\${PRODUCT_SHORT_NAME}.lnk"
        guard = '${IfNot} ${FileExists} "' + link + '"'
        check(guard + '\n      CreateShortCut "' + link + '"' in nsi,
              f"installer must preserve a pre-existing {folder} link")
        check('Delete "' + link + '"' not in nsi,
              f"uninstaller must check ownership of {folder} link")
    # Legacy shortcuts are only removed via target-checked macro, never unconditionally.
    macro_start = nsi.index("!macro RemoveOwnedShortcut")
    macro_end = nsi.index("!macroend", macro_start)
    macro = nsi[macro_start:macro_end]
    for needle in (
        '${If} ${FileExists} $0',
        'IPersistFile',
        'IShellLink',
        'shlwapi::StrCmpIW(w r4, w "${TARGETPATH}")',
        'Delete $0',
    ):
        check(needle in macro, f"RemoveOwnedShortcut missing safety check: {needle}")
    check('Delete "$DESKTOP\\屿盘.lnk"' not in nsi, "legacy desktop shortcut deleted unconditionally")
    check('Delete "$SMPROGRAMS\\屿盘.lnk"' not in nsi, "legacy start-menu shortcut deleted unconditionally")
    check(nsi.count('!insertmacro RemoveOwnedShortcut "$DESKTOP\\${LEGACY_SHORTCUT_NAME}.lnk" "${SENDTO_LINK_TARGET}"') == 2,
          "legacy shortcut cleanup must run in both install and uninstall")

    # Windows SendTo menu shortcut for right-click multi-file/folder delivery.
    for needle in (
        '!define SENDTO_LINK_NAME "Folio.lnk"',
        '!define SENDTO_LINK_ARGS "--send"',
        '!macro ResolveSendToPath',
        '"$SENDTO\\${SENDTO_LINK_NAME}"',
        '!macro CreateOwnedSendToShortcut',
        '!macro RemoveOwnedSendToShortcut',
    ):
        check(needle in nsi, f"SendTo shortcut wiring missing: {needle}")
    sendto_create = nsi[nsi.index("!macro CreateOwnedSendToShortcut"):nsi.index("Section \"Folio 书匣\"")]
    check(sendto_create.count("CreateShortCut") == 1, "SendTo shortcut must only be created in guarded macro")
    check('CreateShortCut "$6" "${SENDTO_LINK_TARGET}" "${SENDTO_LINK_ARGS}" "${SENDTO_LINK_TARGET}" 0' in sendto_create,
          "SendTo shortcut must pass --send to islet-desktop.exe without shell command strings")
    check("StrCmpIW" in sendto_create and "${SENDTO_LINK_TARGET}" in sendto_create,
          "SendTo shortcut overwrite must be guarded by exact target match")
    check(nsi.count("!insertmacro CreateOwnedSendToShortcut") == 1,
          "SendTo shortcut creation must run on install/upgrade")
    check(nsi.count("!insertmacro RemoveOwnedSendToShortcut") == 2,
          "SendTo shortcut cleanup must run on uninstall (including isolated runs)")
    sendto_remove = nsi[nsi.index("!macro RemoveOwnedSendToShortcut"):nsi.index("Section \"Folio 书匣\"")]
    check('RemoveOwnedShortcut "$0" "${SENDTO_LINK_TARGET}"' in sendto_remove,
          "SendTo uninstall cleanup must only remove links targeting our exe")
    check('Delete "$SENDTO' not in nsi, "SendTo shortcut must never be deleted unconditionally")
    check("RMDir /r" not in nsi and "%APPDATA%\\IsletDrive" not in nsi,
          "uninstaller must not wipe user profile data")
    # Ensure uninstaller only removes Run/menu keys pointing to this $INSTDIR.
    uninstall = nsi[nsi.index('Section "Uninstall"'):]
    check(uninstall.count('If') >= 8 and '"$\\"$INSTDIR\\islet-desktop.exe$\\"' in uninstall,
          "uninstaller registry cleanup must stay conditional on $INSTDIR")

    tauri = json.loads((PROJECT / "host/tauri.conf.json").read_text(encoding="utf-8"))
    check(tauri["productName"] == "Folio 书匣", "tauri productName")
    check(tauri["version"] == "1.5.0", "tauri version")
    check(tauri["identifier"] == "app.isletdrive.desktop", "tauri identifier must stay app.isletdrive.desktop")
    check(tauri["app"]["windows"][0]["title"] == "Folio 书匣", "tauri window title")

    cargo = (PROJECT / "host/Cargo.toml").read_text(encoding="utf-8")
    check('name = "islet-desktop"' in cargo and 'version = "1.5.0"' in cargo, "Cargo package name/version")
    check('authors = ["IsletDrive contributors"]' in cargo, "Cargo authors attribution")
    lock = (PROJECT / "host/Cargo.lock").read_text(encoding="utf-8")
    check('name = "islet-desktop"\nversion = "1.5.0"' in lock, "Cargo.lock version")

    html = (PROJECT / "ui/index.html").read_text(encoding="utf-8")
    check("<title>Folio 书匣</title>" in html, "index.html title")
    appjs = (PROJECT / "ui/app.js").read_text(encoding="utf-8")
    check("h('span', {class: 'brand-name'}, 'Folio')" in appjs, "brand-name Folio")
    check("h('span', {class: 'brand-sub'}, '书匣')" in appjs, "brand-sub 书匣")
    settings = (PROJECT / "ui/settings.js").read_text(encoding="utf-8")
    check("Folio 书匣" in settings and "1.5.0" in settings and "退出 Folio" in settings, "settings about/quit strings")

    main_rs = (PROJECT / "host/src/main.rs").read_text(encoding="utf-8")
    check('".tooltip("' not in main_rs and '.tooltip("Folio 书匣")' in main_rs, "tray tooltip")
    for needle in (
        '"send" => trigger_send(app)',
        'MenuItemBuilder::with_id("send", "发送文件…")',
        '"--send"',
        'crate::send_files::stage(paths);',
        'json!({"page": "send"})',
        'tauri_plugin_single_instance::init',
    ):
        check(needle in main_rs, f"host --send/tray integration missing: {needle}")

    mac_root = PROJECT.parent / "macos" / "desktop"
    swift_bridge = (mac_root / "macos/Host/AggregationBridge.swift").read_text(encoding="utf-8")
    info_plist_path = mac_root / "macos/Host/Info.plist"
    info_plist = info_plist_path.read_text(encoding="utf-8")
    for needle in (
        "sendWithFolio",
        "urls.count <= 100",
        "crfp_register_send_service",
        "shareCloudreveFolder",
    ):
        check(needle in swift_bridge, f"AggregationBridge.swift missing {needle}")
    for needle in ("用 Folio 发送文件", "sendWithFolio", "用书匣共享此文件夹…", "shareCloudreveFolder", "1.5.0", "1500"):
        check(needle in info_plist, f"Info.plist missing {needle}")
    import plistlib
    plist = plistlib.loads(info_plist_path.read_bytes())
    check(plist["CFBundleShortVersionString"] == "1.5.0" and plist["CFBundleVersion"] == "1500",
          "macOS bundle version must not change")
    services = {entry.get("NSMessage"): entry for entry in plist.get("NSServices", [])}
    check("shareCloudreveFolder" in services and "sendWithFolio" in services,
          "Info.plist NSServices must keep shareCloudreveFolder and add sendWithFolio")
    check(services["sendWithFolio"]["NSMenuItem"]["default"] == "用 Folio 发送文件",
          "Finder send service label mismatch")
    check("public.file-url" in services["sendWithFolio"].get("NSSendTypes", []),
          "Finder send service must accept file URLs")
    mac_lib = (mac_root / "src-tauri/src/lib.rs").read_text(encoding="utf-8")
    mac_target = (mac_root / "src-tauri/src/settings_target.rs").read_text(encoding="utf-8")
    for needle in ('MenuItem::with_id(app,"send","发送文件…"', '"send" => settings_target::show_send(app,Vec::new())', 'settings_target::handle(app,&argv)'):
        check(needle in mac_lib, f"mac lib.rs missing {needle}")
    for needle in ('pub fn show_send(', 'crate::send_files::stage(paths);', 'show(app,"send",None)', 'crate::native::register_send_service(mac_send)'):
        check(needle in mac_target, f"mac settings_target.rs missing {needle}")
    system_rs = (PROJECT / "host/src/system.rs").read_text(encoding="utf-8")
    for needle in (
        r'const STARTUP_NAME: &str = "IsletDrive";',
        'IsletDrive.Share',
        'MENU_LABEL: &str = "用书匣共享此文件夹…"',
        'LEGACY_MENU_LABEL',
        'fn legacy_menu_label_can_upgrade(',
        'fn migrate_legacy_menu_labels(',
        'CURRENT_USER.options().write().open(path)',
        'key.get_string("").ok().as_deref() != Some(LEGACY_MENU_LABEL)',
    ):
        check(needle in system_rs, f"system.rs compatibility missing: {needle}")
    check('remove_tree' not in system_rs[system_rs.index('fn migrate_legacy_menu_labels'):system_rs.index('fn classify_menu')],
          "legacy menu label migration must never remove or recreate keys")

    ps1 = (PROJECT / "build-windows.ps1").read_text(encoding="utf-8")
    for needle in ('Folio-Setup-$version-x64.exe', 'Folio-Setup-$version-x64-NoWinFsp.exe',
                   "ProductName -ne 'Folio 书匣'", "FileVersion", "LegalCopyright -ne 'IsletDrive contributors'", 'islet-desktop.exe'):
        check(needle in ps1, f"build-windows.ps1 missing: {needle}")

    cb = (PROJECT / "tools/cross-build.py").read_text(encoding="utf-8")
    check('Folio-Setup-{version}-x64{suffix}.exe' in cb and '"Folio 书匣", version' in cb,
          "cross-build.py installer naming/version checks")
    check('path.name.startswith(("IsletDrive-Setup-", "Folio-Setup-"))' in cb,
          "cross-build.py PE stub detection must still recognize Folio-Setup")

    # AUMID wiring: must match host notify.rs and tauri identifier, be set via standard
    # COM IPropertyStore/IPersistFile on the Start Menu Folio.lnk only, best-effort,
    # and never touch other shortcuts or run in /ISOLATED mode.
    aumid_checks(nsi)

    lic = (PROJECT / "LICENSE").read_text(encoding="utf-8")
    check(lic == (PROJECT.parent / "LICENSE").read_text(encoding="utf-8")
          and "GNU GENERAL PUBLIC LICENSE" in lic and "Version 3, 29 June 2007" in lic
          and "END OF TERMS AND CONDITIONS" in lic, "installer must include the complete project GPLv3")
    check('license = "GPL-3.0-only"' in cargo, "Cargo license mismatch")
    check((PROJECT / "NOTICE.md").read_bytes() == (PROJECT.parent / "NOTICE.md").read_bytes(),
          "Windows distribution notice must match the project notice")
    notices = (PROJECT / "THIRD_PARTY_NOTICES.txt").read_text(encoding="utf-8")
    check("Copyright (c) 2026 IsletDrive contributors" in notices, "project copyright notice")
    check("Bill Zissimopoulos" in notices and notices.startswith("Folio 书匣"), "THIRD_PARTY_NOTICES header/upstream notice")

    py_files = ("tests/migration.py", "tests/downloads.py")
    for rel in py_files:
        check("IsletDrive" in (PROJECT / rel).read_text(encoding="utf-8"), f"{rel} profile paths must remain IsletDrive")
    print("PASS static brand, compatibility and attribution checks")


def pe_arch(path):
    data = path.read_bytes()
    off = struct.unpack_from("<I", data, 60)[0]
    return struct.unpack_from("<H", data, off + 4)[0]


def aumid_checks(nsi):
    tauri_id = json.loads((PROJECT / "host/tauri.conf.json").read_text(encoding="utf-8"))["identifier"]
    notify_rs = (PROJECT / "host/src/notify.rs").read_text(encoding="utf-8")
    m = re.search(r'const APP_USER_MODEL_ID:\s*&str\s*=\s*"([^"]+)";', notify_rs)
    check(m is not None, "notify.rs APP_USER_MODEL_ID constant not found")
    expected_aumid = m.group(1)
    check(expected_aumid == tauri_id == "app.isletdrive.desktop",
          f"AUMID mismatch between notify.rs ({expected_aumid}) and tauri identifier ({tauri_id})")
    check(f'!define APP_USER_MODEL_ID "{expected_aumid}"' in nsi,
          "installer APP_USER_MODEL_ID must match notify.rs APP_USER_MODEL_ID")

    for needle in (
        '!include "Win\\Propkey.nsh"',
        '${PKEY_AppUserModel_ID}',
        '${IID_IPropertyStore}',
        '${IID_IPersistFile}',
        'OLE32::PropVariantClear',
        'shlwapi::SHStrDupW',
        'VT_LPWSTR',
        'SHStrDupW',
        'StrCmpIW',
        'IPersistFile::Load',
        'IPersistFile::Save',
        'IPropertyStore::SetValue',
        'IPropertyStore::Commit',
        '!define AUMID_PV_PWSTR_OFFSET 8',
    ):
        check(needle in nsi, f"AUMID wiring missing: {needle}")

    # No external scripts/tools for AUMID (no PowerShell, VBScript, mshta, rundll32, or WriteRegStr for AUMID).
    macro_start = nsi.index("!macro SetShortcutAppUserModelID")
    macro_end = nsi.index("!macroend", macro_start)
    macro = nsi[macro_start:macro_end]
    for forbidden in ("powershell", "wscript", "cscript", "mshta", "rundll32", "regsvr32", "WriteRegStr", "Exec", "Abort", "Delete"):
        check(forbidden not in macro, f"AUMID macro must not use {forbidden}")

    # Only IPropertyStore SetValue (slot 6) and Commit (slot 7), IPersistFile Load(5)/Save(6),
    # IShellLink GetPath(3)/QueryInterface(0). No x64-only struct sizes.
    check("->6(p r3, p r4)" in macro and "->7() i.r5" in macro, "IPropertyStore SetValue/Commit vtable slots")
    check("$1->5(w" in macro and "$1->6(w" in macro, "IPersistFile Load/Save vtable slots")
    check("->3(p r9, i 1024" in macro, "IShellLink::GetPath slot 3 required before writing")
    check('StrCmpIW(w r7, w "${SENDTO_LINK_TARGET}")' in macro,
          "AUMID must only be written when link target equals this install's exe")
    check("0x80010106" in macro and "$6 = 1" in macro,
          "CoInitializeEx must handle S_FALSE and RPC_E_CHANGED_MODE without unbalanced CoUninitialize")

    # Call site: only Start Menu Folio.lnk, only in non-isolated branch of main Section, exactly once.
    section_start = nsi.index('Section "Folio 书匣"')
    section_end = nsi.index("SectionEnd", section_start)
    section = nsi[section_start:section_end]
    call = '!insertmacro SetShortcutAppUserModelID "$SMPROGRAMS\\${PRODUCT_SHORT_NAME}.lnk"'
    check(nsi.count("!insertmacro SetShortcutAppUserModelID") == 1, "AUMID macro call site must be exactly one")
    check(section.count(call) == 1, "Start Menu Folio.lnk AUMID call missing in Section")
    pos_sm = section.index('CreateShortCut "$SMPROGRAMS\\${PRODUCT_SHORT_NAME}.lnk"')
    pos_isolated_else = section.index("${Else}", section.index("${If} $Isolated = 1"))
    pos_isolated_endif = section.rindex("${EndIf}")
    pos_call = section.index(call)
    check(pos_sm < pos_call and pos_isolated_else < pos_call < pos_isolated_endif,
          "AUMID must run only in non-isolated install branch after Start Menu CreateShortCut")
    # Uninstall must not call AUMID macro or add new registry/config writes.
    uninstall = nsi[nsi.index('Section "Uninstall"'):]
    check("SetShortcutAppUserModelID" not in uninstall, "uninstall must not write AUMID")

    # Isolation guard for uninstaller: un.onInit must set $Isolated from $INSTDIR\.isolated
    # so isolated uninstall only removes $INSTDIR\SendTo\Folio.lnk and never touches user $SENDTO.
    un_oninit = nsi[nsi.index("Function un.onInit"):nsi.index("FunctionEnd", nsi.index("Function un.onInit"))]
    check('${If} ${FileExists} "$INSTDIR\\.isolated"' in un_oninit and "StrCpy $Isolated 1" in un_oninit,
          "un.onInit must detect .isolated marker and set $Isolated=1")
    print("PASS AUMID static safety and host identifier consistency checks")


def find_wine_tools():
    """Locate wine and wineserver without downloading or installing anything.

    Checks WINE env var, PATH, and a local Whisky library path on macOS.
    """
    candidates = [
        os.environ.get("WINE"),
        shutil.which("wine64"),
        shutil.which("wine"),
    ]
    if sys.platform == "darwin" and os.environ.get("FOLIO_AUMID_WINE") == "1":
        # Only auto-probe a host user's Whisky path when explicitly opted into Wine testing
        # via FOLIO_AUMID_WINE (never merely because a WINE variable happens to exist).
        candidates.append(str(Path.home() / "Library/Application Support/com.franke.Whisky/Libraries/Wine/bin/wine64"))
    wine = next((p for p in candidates if p and Path(p).is_file() and os.access(p, os.X_OK)), None)
    if not wine:
        return None, None
    wineserver = os.environ.get("WINESERVER") or shutil.which("wineserver")
    if not wineserver:
        candidate = Path(wine).parent / "wineserver"
        if candidate.is_file():
            wineserver = str(candidate)
    return str(wine), wineserver


def wine_prefix_env(base, wine, wineserver):
    """Environment that pins Wine prefix, HOME, TMPDIR and XDG dirs to an isolated temp root.

    winemenubuilder.exe is disabled so Wine never writes .desktop launchers anywhere,
    and mscoree/mshtml are disabled to avoid Mono/Gecko prompts or downloads.
    Also sets DYLD_FALLBACK_LIBRARY_PATH / WINEDLLPATH for Whisky-style relocations.
    """
    base = Path(base)
    for sub in ("home", "tmp", "xdg/data", "xdg/config", "xdg/cache", "prefix"):
        (base / sub).mkdir(parents=True, exist_ok=True)
    env = dict(os.environ)
    env["HOME"] = str(base / "home")
    env["TMPDIR"] = str(base / "tmp")
    env["XDG_DATA_HOME"] = str(base / "xdg/data")
    env["XDG_CONFIG_HOME"] = str(base / "xdg/config")
    env["XDG_CACHE_HOME"] = str(base / "xdg/cache")
    env["WINEPREFIX"] = str(base / "prefix")
    env["WINEARCH"] = "win64"
    env["WINEDEBUG"] = "-all"
    env["WINEDLLOVERRIDES"] = "mscoree=d;mshtml=d;winemenubuilder.exe=d"
    env["MVK_CONFIG_LOG_LEVEL"] = "0"

    lib_dir = os.environ.get("WINE_LIB_DIR")
    if not lib_dir:
        # .../Libraries/Wine/bin/wine64 -> .../Libraries/Wine/lib
        cand = Path(wine).parent.parent / "lib"
        if (cand / "wine").is_dir():
            lib_dir = str(cand)
    if lib_dir:
        old = env.get("DYLD_FALLBACK_LIBRARY_PATH", "")
        env["DYLD_FALLBACK_LIBRARY_PATH"] = f"{lib_dir}:{old}" if old else lib_dir
        env["WINEDLLPATH"] = f"{lib_dir}/wine"
    if wineserver:
        env["PATH"] = str(Path(wineserver).parent) + os.pathsep + env.get("PATH", "")
    return env


def run_wine(env, wine, args, wineserver, timeout=90, check_rc=0, trace_path=None):
    # Redirect output to a regular file, never PIPE: Wine background daemons
    # (wineserver, winedevice, services.exe) inherit pipe fds and would otherwise
    # keep subprocess.run(PIPE) blocked waiting for pipe EOF until timeout.
    e = dict(env)
    if trace_path is not None:
        e["WINEDEBUG"] = "+shell"
    with tempfile.TemporaryDirectory(prefix="wine-run-") as tmp:
        log = Path(tmp) / "out.log"
        with log.open("wb") as fh:
            r = subprocess.run(
                [wine, *args], env=e, stdin=subprocess.DEVNULL, stdout=fh, stderr=subprocess.STDOUT,
                timeout=timeout,
            )
        out = log.read_bytes().decode("utf-8", errors="replace")
    if trace_path is not None:
        Path(trace_path).parent.mkdir(parents=True, exist_ok=True)
        Path(trace_path).write_text(out, encoding="utf-8", errors="replace")
    if check_rc is not None:
        check(r.returncode == check_rc, f"wine {args} failed rc={r.returncode} (expected {check_rc}):\n{out[-3000:]}")
    return r.returncode, out


def stop_wineserver(env, wineserver):
    if not wineserver:
        return
    try:
        with open(os.devnull, "wb") as devnull:
            subprocess.run([wineserver, "-k"], env=env, stdin=subprocess.DEVNULL,
                           stdout=devnull, stderr=subprocess.STDOUT, timeout=20)
    except Exception:
        pass
    time.sleep(1.0)


def wine_isolated_check(env, wine, wineserver, installers, work_root):
    """Exercise both built installers inside a throwaway Wine prefix only.

    Never runs a non-isolated installer outside the disposable prefix, and never
    passes Z: paths: /D= is always C:\\isotest\\... inside the prefix's drive_c.
    """
    work_root = Path(work_root)
    prefix = Path(env["WINEPREFIX"])
    run_wine(env, wine, ["wineboot.exe", "--init"], wineserver, timeout=180, check_rc=0)
    stop_wineserver(env, wineserver)  # settle prefix updates

    # Redirect all per-user shell folders inside this disposable prefix to C:\testprofile
    folders = {
        "AppData": r"C:\testprofile\AppData\Roaming",
        "Local AppData": r"C:\testprofile\AppData\Local",
        "Start Menu": r"C:\testprofile\AppData\Roaming\Microsoft\Windows\Start Menu",
        "Programs": r"C:\testprofile\AppData\Roaming\Microsoft\Windows\Start Menu\Programs",
        "Desktop": r"C:\testprofile\Desktop",
        "SendTo": r"C:\testprofile\AppData\Roaming\Microsoft\Windows\SendTo",
        "Startup": r"C:\testprofile\AppData\Roaming\Microsoft\Windows\Start Menu\Programs\Startup",
    }
    for key in (
        r"HKCU\Software\Microsoft\Windows\CurrentVersion\Explorer\User Shell Folders",
        r"HKCU\Software\Microsoft\Windows\CurrentVersion\Explorer\Shell Folders",
    ):
        for name, val in folders.items():
            typ = "REG_EXPAND_SZ" if key.endswith("User Shell Folders") else "REG_SZ"
            run_wine(env, wine, ["reg", "add", key, "/v", name, "/t", typ, "/d", val, "/f"], wineserver)
    for name, rel in (
        ("SendTo", "AppData/Roaming/Microsoft/Windows/SendTo"),
        ("Programs", "AppData/Roaming/Microsoft/Windows/Start Menu/Programs"),
        ("Desktop", "Desktop"),
    ):
        (prefix / "drive_c/testprofile" / rel).mkdir(parents=True, exist_ok=True)
    stop_wineserver(env, wineserver)

    drive_c = prefix / "drive_c"
    # Stage installers inside the disposable prefix's own C:\isotest\pkg so Wine never
    # needs to read Z:\ host paths (works for paths with non-ASCII or outside dosdevices).
    pkg_dir = drive_c / "isotest/pkg"
    pkg_dir.mkdir(parents=True, exist_ok=True)
    staged = []
    for inst in installers:
        dst = pkg_dir / Path(inst).name
        shutil.copyfile(inst, dst)
        staged.append(dst)
    installers = staged
    # Convert Unix absolute path of staged files into C:\isotest\pkg\... Windows paths for Wine argv
    def wpath(posix):
        rel = Path(posix).resolve().relative_to(drive_c.resolve())
        return "C:\\" + str(rel).replace("/", "\\")

    programs_dir = drive_c / "testprofile/AppData/Roaming/Microsoft/Windows/Start Menu/Programs"
    desktop_dir = drive_c / "testprofile/Desktop"
    sendto_dir = drive_c / "testprofile/AppData/Roaming/Microsoft/Windows/SendTo"

    # Foreign / user shortcuts that must NEVER be modified or deleted.
    sentinel_files = {
        programs_dir / "Folio.lnk": b"user-owned start menu Folio sentinel",
        programs_dir / "屿盘.lnk": b"user-owned legacy Yupan sentinel",
        desktop_dir / "Folio.lnk": b"user-owned desktop Folio sentinel",
        sendto_dir / "Folio.lnk": b"user-owned SendTo Folio sentinel",
        drive_c / "testprofile/Sentinel.txt": b"outside-install-root sentinel",
    }
    for p, b in sentinel_files.items():
        p.parent.mkdir(parents=True, exist_ok=True)
        p.write_bytes(b)

    # 1. /ISOLATED without custom /D must abort with exit code 21 and touch nothing.
    rc, _ = run_wine(env, wine, [wpath(installers[0]), "/S", "/ISOLATED"], wineserver, check_rc=21)
    check(not (drive_c / "Programs/IsletDrive").exists(), "isolated default-dir abort must not install files")

    # Helper to synchronously run an NSIS uninstaller from outside $INSTDIR (avoids NSIS self-copy
    # re-exec under Wine returning before completion). Only inside drive_c of the throwaway prefix.
    def run_uninstaller(inst_dir_win, inst_dir_posix):
        tmp_un = drive_c / "windows/temp/Uninstall.exe"
        tmp_un.parent.mkdir(parents=True, exist_ok=True)
        shutil.copyfile(inst_dir_posix / "Uninstall.exe", tmp_un)
        run_wine(env, wine, [r"C:\windows\temp\Uninstall.exe", "/S", f"_?={inst_dir_win}"], wineserver, timeout=90)
        check(not (inst_dir_posix / "islet-desktop.exe").exists(), f"uninstall left exe behind in {inst_dir_win}")

    for idx, inst in enumerate(installers):
        tag = f"iso{idx}"
        idir_win = rf"C:\isotest\{tag}"
        idir = drive_c / "isotest" / tag
        run_wine(env, wine, [wpath(inst), "/S", "/ISOLATED", f"/D={idir_win}"], wineserver, timeout=90)
        check((idir / ".isolated").is_file() and (idir / "islet-desktop.exe").is_file(),
              f"isolated install payload missing for {inst.name}")
        lnk = idir / "SendTo/Folio.lnk"
        check(lnk.is_file() and lnk.read_bytes()[:4] == b"L\x00\x00\x00",
              f"isolated install must create a valid SendTo Folio.lnk for {inst.name}")
        # In isolated mode, the AUMID macro must never run on $SMPROGRAMS / $DESKTOP / $SENDTO.
        run_uninstaller(idir_win, idir)
        check(not lnk.exists(), f"isolated uninstall must remove $INSTDIR\\SendTo\\Folio.lnk for {inst.name}")

    for p, b in sentinel_files.items():
        check(p.read_bytes() == b, f"isolated install/uninstall modified sentinel {p}")

    # 2. Non-isolated silent install inside the disposable prefix (all shell folders redirected
    # under C:\testprofile inside drive_c, /D=C:\... inside drive_c). Desktop and SendTo sentinels
    # remain in place to verify AUMID never touches non-Start-Menu links or user shortcuts.
    (programs_dir / "Folio.lnk").unlink()
    sentinel_files.pop(programs_dir / "Folio.lnk")
    for idx, inst in enumerate(installers):
        tag = f"norm{idx}"
        idir_win = rf"C:\isotest\{tag}"
        idir = drive_c / "isotest" / tag
        trace_file = work_root / f"norm{idx}_install_trace.txt"
        run_wine(
            env, wine, [wpath(inst), "/S", f"/D={idir_win}"], wineserver, timeout=120, trace_path=trace_file,
        )
        out = trace_file.read_text(encoding="utf-8", errors="replace")
        sm_lnk = programs_dir / "Folio.lnk"
        check(sm_lnk.is_file(), f"Start Menu Folio.lnk missing after normal install ({inst.name})")

        # Wine records these COM calls but does not persist the shell-link property.
        # The memory-store probe below independently checks the property format.
        sv_lines = [ln for ln in out.splitlines() if "propertystore_SetValue" in ln]
        cm_lines = [ln for ln in out.splitlines() if "propertystore_Commit" in ln]
        check(len(sv_lines) == 1 and len(cm_lines) == 1,
              f"expected exactly one AUMID SetValue+Commit, got {len(sv_lines)}/{len(cm_lines)}")
        getpath_lines = [ln for ln in out.splitlines() if "IShellLinkW_fnGetPath" in ln]
        norm_paths = [ln.lower().replace("\\\\", "\\") for ln in getpath_lines]
        check(any(f"{idir_win}\\islet-desktop.exe".lower() in ln for ln in norm_paths),
              f"trace must show IShellLink GetPath resolving {idir_win}\\islet-desktop.exe; got {getpath_lines}")

        run_uninstaller(idir_win, idir)
        check(not sm_lnk.exists(), "normal uninstall must delete owned Start Menu Folio.lnk")
        check((sendto_dir / "Folio.lnk").read_bytes() == sentinel_files[sendto_dir / "Folio.lnk"],
              "SendTo user sentinel modified by normal install/uninstall")
        check((drive_c / "testprofile/Sentinel.txt").read_bytes() == sentinel_files[drive_c / "testprofile/Sentinel.txt"],
              "outside-install-root sentinel modified")

    # A name collision is not authorization to replace a different shortcut.
    # Test both install and uninstall, even when the existing .lnk is unreadable.
    start = programs_dir / "Folio.lnk"
    desktop = desktop_dir / "Folio.lnk"
    start.write_bytes(b"foreign start menu link")
    desktop.write_bytes(b"foreign desktop link")
    original = {p: p.read_bytes() for p in (start, desktop, sendto_dir / "Folio.lnk")}
    collision = r"C:\isotest\collision"
    run_wine(env, wine, [wpath(installers[0]), "/S", f"/D={collision}"], wineserver)
    for p, b in original.items():
        check(p.read_bytes() == b, f"installer replaced an unrelated {p.parent.name} link")
    run_uninstaller(collision, drive_c / "isotest/collision")
    for p, b in original.items():
        check(p.is_file() and p.read_bytes() == b, f"uninstaller deleted an unrelated {p.parent.name} link")

    # Verify the exact PROPVARIANT layout built by the macro round-trips through a real
    # IPropertyStore (propsys!PSCreateMemoryPropertyStore is fully implemented in Wine).
    aumid_from_nsi = "app.isletdrive.desktop"
    run_pv_roundtrip_check(env, wine, wineserver, work_root, aumid_from_nsi)
    print("PASS isolated Wine prefix installer tests (both variants, isolation, target guards, AUMID COM calls)")


def run_pv_roundtrip_check(env, wine, wineserver, work_root, expected_aumid):
    """Compile and run an NSIS probe that uses the exact PROPVARIANT buffer layout from
    installer.nsi against propsys!PSCreateMemoryPropertyStore and also exercises the
    SetShortcutAppUserModelID macro for register/stack preservation and target guard.
    """
    nsi = (PROJECT / "installer.nsi").read_text(encoding="utf-8-sig")
    m_start = nsi.index("!macro SetShortcutAppUserModelID")
    m_end = nsi.index("!macroend", m_start) + len("!macroend")
    macro_src = nsi[m_start:m_end]
    # Substitute expected target into a local define matching the harness INSTDIR
    macro_src = macro_src.replace("${SENDTO_LINK_TARGET}", "$EXEDIR\\islet-desktop.exe")

    probe_nsi = f'''Unicode true
RequestExecutionLevel user
!include "LogicLib.nsh"
!include "Win\\COM.nsh"
!include "Win\\Propkey.nsh"
!define APP_USER_MODEL_ID "{expected_aumid}"
!define AUMID_PV_PWSTR_OFFSET 8
OutFile "probe.exe"
SilentInstall silent
{macro_src}

Section
  SetOutPath "$EXEDIR"
  CreateDirectory "$EXEDIR\\wtest"
  FileOpen $R9 "$EXEDIR\\probe_result.txt" w
  ; Create matching and non-matching links
  CreateShortCut "$EXEDIR\\wtest\\owned.lnk" "$EXEDIR\\islet-desktop.exe" "--send" "$EXEDIR\\islet-desktop.exe" 0
  CreateShortCut "$EXEDIR\\wtest\\other.lnk" "C:\\Windows\\System32\\notepad.exe" "" "" 0
  ; Run macro repeatedly with sentinel register values to verify stack and register preservation
  StrCpy $0 1111
  StrCpy $1 2222
  StrCpy $2 3333
  StrCpy $3 4444
  StrCpy $4 5555
  StrCpy $5 6666
  StrCpy $6 7777
  StrCpy $7 8888
  StrCpy $8 9999
  StrCpy $9 1010
  !insertmacro SetShortcutAppUserModelID "$EXEDIR\\wtest\\owned.lnk"
  !insertmacro SetShortcutAppUserModelID "$EXEDIR\\wtest\\other.lnk"
  !insertmacro SetShortcutAppUserModelID "$EXEDIR\\wtest\\missing.lnk"
  ${{If}} $0 = 1111
  ${{AndIf}} $1 = 2222
  ${{AndIf}} $2 = 3333
  ${{AndIf}} $3 = 4444
  ${{AndIf}} $4 = 5555
  ${{AndIf}} $5 = 6666
  ${{AndIf}} $6 = 7777
  ${{AndIf}} $7 = 8888
  ${{AndIf}} $8 = 9999
  ${{AndIf}} $9 = 1010
    FileWrite $R9 "REGS_OK$\\r$\\n"
  ${{Else}}
    FileWrite $R9 "REGS_BAD $0 $1 $2 $3 $4 $5 $6 $7 $8 $9$\\r$\\n"
  ${{EndIf}}
  ${{If}} ${{FileExists}} "$EXEDIR\\wtest\\owned.lnk"
    FileWrite $R9 "OWNED_EXISTS$\\r$\\n"
  ${{EndIf}}
  ${{If}} ${{FileExists}} "$EXEDIR\\wtest\\missing.lnk"
    FileWrite $R9 "MISSING_CREATED_BAD$\\r$\\n"
  ${{EndIf}}

  ; Real IPropertyStore round-trip using propsys!PSCreateMemoryPropertyStore
  System::Call 'OLE32::CoInitializeEx(p 0, i 0) i.r6'
  System::Alloc 4
  Pop $R1
  System::Call 'kernel32::ZeroMemory(p R1, i 4)'
  System::Call 'propsys::PSCreateMemoryPropertyStore(g"${{IID_IPropertyStore}}", p R1) i.r5'
  System::Call '*$R1(p .r2)'
  System::Free $R1
  ${{If}} $5 = 0
  ${{AndIf}} $2 P<> 0
    System::Call '*${{SYSSTRUCT_PROPERTYKEY}}(${{PKEY_AppUserModel_ID}})p.r3'
    System::Alloc ${{SYSSIZEOF_PROPVARIANT}}
    Pop $4
    System::Call 'kernel32::ZeroMemory(p r4, i ${{SYSSIZEOF_PROPVARIANT}})'
    System::Call '*$4(&i2 ${{VT_LPWSTR}})'
    IntOp $7 $4 + ${{AUMID_PV_PWSTR_OFFSET}}
    System::Call 'shlwapi::SHStrDupW(w "${{APP_USER_MODEL_ID}}", p r7) i.r5'
    System::Call '$2->6(p r3, p r4) i.r5'
    System::Call '$2->7() i.r5'
    System::Call 'OLE32::PropVariantClear(p r4)'
    System::Call 'kernel32::ZeroMemory(p r4, i ${{SYSSIZEOF_PROPVARIANT}})'
    System::Call '$2->5(p r3, p r4) i.r0'
    StrCpy $8 0
    StrCpy $9 0
    IntOp $7 $4 + ${{AUMID_PV_PWSTR_OFFSET}}
    System::Call '*$7(p .r8)'
    System::Call '*$4(&i2 .r5)'
    ${{If}} $8 P<> 0
      System::Call '*$8(&w64 .r9)'
    ${{EndIf}}
    FileWrite $R9 "PV_HR=[$0]$\\r$\\n"
    FileWrite $R9 "PV_VT=[$5]$\\r$\\n"
    FileWrite $R9 "PV_VAL=[$9]$\\r$\\n"
    System::Call 'OLE32::PropVariantClear(p r4)'
    System::Free $4
    System::Free $3
    System::Call '$2->2()'
  ${{EndIf}}
  FileClose $R9
SectionEnd
'''
    pdir = work_root / "pvprobe"
    pdir.mkdir(parents=True, exist_ok=True)
    (pdir / "probe.nsi").write_text(probe_nsi, encoding="utf-8")
    (pdir / "islet-desktop.exe").write_bytes(b"MZ" + b"\0" * 256)
    makensis = os.environ.get("MAKENSIS") or shutil.which("makensis")
    nsi_env = dict(env)
    nsi_env.setdefault("NSISDIR", os.environ.get("NSISDIR", ""))
    r = subprocess.run([makensis, "-V2", "-WX", "probe.nsi"], cwd=pdir, env=nsi_env, capture_output=True, text=True)
    check(r.returncode == 0, f"probe compile failed: {r.stdout}\n{r.stderr}")
    # Stage probe inside the prefix C:\ windows dir so Z: drives are never needed.
    drive_c = Path(env["WINEPREFIX"]) / "drive_c"
    c_probe = drive_c / "aumid_probe"
    c_probe.mkdir(parents=True, exist_ok=True)
    for fn in ("probe.exe", "islet-desktop.exe"):
        shutil.copyfile(pdir / fn, c_probe / fn)
    run_wine(nsi_env, wine, [r"C:\aumid_probe\probe.exe"], wineserver, timeout=60)
    shutil.copyfile(c_probe / "probe_result.txt", pdir / "probe_result.txt")
    result = (pdir / "probe_result.txt").read_text(encoding="utf-8", errors="replace")
    check("REGS_OK" in result, f"macro clobbered registers or stack: {result}")
    check("OWNED_EXISTS" in result and "MISSING_CREATED_BAD" not in result, f"macro touched links unexpectedly: {result}")
    check(f"PV_VAL=[{expected_aumid}]" in result and "PV_VT=[31]" in result and "PV_HR=[0]" in result,
          f"PROPVARIANT round-trip mismatch: {result}")


def nsis_smoke():
    makensis = os.environ.get("MAKENSIS") or shutil.which("makensis")
    nsisdir = os.environ.get("NSISDIR")
    if not makensis and nsisdir and (Path(nsisdir).parent.parent / "bin/makensis").is_file():
        makensis = str(Path(nsisdir).parent.parent / "bin/makensis")
    if not makensis:
        print("SKIP makensis compile smoke (makensis not found)")
        return

    env = dict(os.environ)
    if not nsisdir:
        # Homebrew-style keg or extracted makensis layout: <prefix>/bin/makensis -> <prefix>/share/nsis
        candidate = Path(makensis).resolve().parent.parent / "share/nsis"
        if candidate.is_dir():
            env["NSISDIR"] = str(candidate)

    with tempfile.TemporaryDirectory(prefix="folio-nsis-static-") as temp:
        root = Path(temp)
        shutil.copyfile(PROJECT / "installer.nsi", root / "installer.nsi")
        (root / "host/icons").mkdir(parents=True)
        shutil.copyfile(PROJECT / "host/icons/icon.ico", root / "host/icons/icon.ico")
        for payload in ("payload", "build/without-winfsp/payload"):
            pdir = root / payload
            (pdir / "licenses").mkdir(parents=True)
            # Minimal valid x64 PE stubs with matching version strings for verification.
            pe = bytearray(1024)
            pe[:2] = b"MZ"
            struct.pack_into("<I", pe, 60, 0x80)
            pe[0x80:0x84] = b"PE\0\0"
            struct.pack_into("<HH", pe, 0x84, 0x8664, 0)
            struct.pack_into("<H", pe, 0x98, 0x20B)
            struct.pack_into("<HH", pe, 0x80 + 24 + 68, 2, 0x160)
            (pdir / "islet-desktop.exe").write_bytes(bytes(pe) + "Folio 书匣".encode("utf-16le") + "1.5.0".encode("utf-16le"))
            (pdir / "islet-storage.exe").write_bytes(bytes(pe))
            (pdir / "licenses/LICENSE.txt").write_bytes((PROJECT / "LICENSE").read_bytes())
            (pdir / "licenses/NOTICE.md").write_bytes((PROJECT / "NOTICE.md").read_bytes())
            (pdir / "licenses/THIRD_PARTY_NOTICES.txt").write_bytes((PROJECT / "THIRD_PARTY_NOTICES.txt").read_bytes())

        seven = os.environ.get("SEVENZIP") or shutil.which("7zz") or shutil.which("7z")
        built_installers = []
        for extra, expected in (
            ([], "Folio-Setup-1.5.0-x64.exe"),
            (["-DWITHOUT_WINFSP"], "Folio-Setup-1.5.0-x64-NoWinFsp.exe"),
        ):
            for old in root.glob("Folio-Setup-*.exe"):
                old.unlink()
            r = subprocess.run([makensis, "-V2", "-WX", *extra, "installer.nsi"],
                               cwd=root, env=env, capture_output=True, text=True)
            check(r.returncode == 0, f"makensis failed for {expected}: {r.stdout}\n{r.stderr}")
            out = root / expected
            check(out.is_file(), f"expected installer name missing: {expected}")
            check(pe_arch(out) == 0x14C, "NSIS stub must stay x86 for cross-platform stub compatibility")
            data = out.read_bytes()
            for s in ("Folio 书匣", "IsletDrive contributors", "1.5.0"):
                check(s.encode("utf-16le") in data, f"{expected} missing version string {s}")
            if seven:
                extract_dir = root / ("x-" + expected)
                subprocess.run([seven, "t", str(out)], check=True, capture_output=True)
                subprocess.run([seven, "x", "-y", f"-o{extract_dir}", str(out)], check=True, capture_output=True)
                names = {str(p.relative_to(extract_dir)) for p in extract_dir.rglob("*") if p.is_file()}
                check("islet-desktop.exe" in names and "Uninstall.exe" in names and {"licenses/LICENSE.txt", "licenses/NOTICE.md", "licenses/THIRD_PARTY_NOTICES.txt"} <= set(names),
                      f"unexpected NSIS contents: {names}")
            keep = root / "built-variants"
            keep.mkdir(exist_ok=True)
            shutil.copyfile(out, keep / expected)
            built_installers.append(keep / expected)
            print(f"PASS makensis compile + version strings ({expected})")

        # Running the installers always needs an explicit opt-in.
        # Never auto-run Wine in ordinary static/compile checks.
        wine_opt_in = os.environ.get("FOLIO_AUMID_WINE") == "1"
        if wine_opt_in:
            wine_test_base = os.environ.get("AUMID_WINE_TMP")
            if wine_test_base:
                Path(wine_test_base).mkdir(parents=True, exist_ok=True)
            with tempfile.TemporaryDirectory(prefix="wine-aumid-", dir=wine_test_base or None) as wtmp:
                wine, wineserver = find_wine_tools()
                if not wine:
                    print("SKIP isolated Wine test (FOLIO_AUMID_WINE requested but wine binary not found)")
                else:
                    wenv = wine_prefix_env(wtmp, wine, wineserver)
                    try:
                        wine_isolated_check(wenv, wine, wineserver, built_installers, Path(wtmp) / "logs")
                    finally:
                        stop_wineserver(wenv, wineserver)
        else:
            print("SKIP isolated Wine prefix test (set FOLIO_AUMID_WINE=1 to enable)")


if __name__ == "__main__":
    static_checks()
    nsis_smoke()

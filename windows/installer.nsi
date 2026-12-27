Unicode true
RequestExecutionLevel user

!include "MUI2.nsh"
!include "LogicLib.nsh"
!include "FileFunc.nsh"
!include "x64.nsh"
!include "Win\COM.nsh"
!include "Win\Propkey.nsh"

!define PRODUCT_NAME "Folio 书匣"
!define PRODUCT_SHORT_NAME "Folio"
!define PRODUCT_FULL_NAME "Folio 书匣"
!define LEGACY_SHORTCUT_NAME "屿盘"
!define PRODUCT_VERSION "1.5.0"
!define PRODUCT_VERSION_4 "${PRODUCT_VERSION}.0"
!define DEFAULT_DIR "$LOCALAPPDATA\Programs\IsletDrive"
!define ICON_FILE "host\icons\icon.ico"
!define UNINSTALL_KEY "Software\Microsoft\Windows\CurrentVersion\Uninstall\IsletDrive"
!define SENDTO_LINK_NAME "Folio.lnk"
!define SENDTO_LINK_TARGET "$INSTDIR\islet-desktop.exe"
!define SENDTO_LINK_ARGS "--send"
; Must match tauri.conf.json identifier and notify.rs APP_USER_MODEL_ID.
!define APP_USER_MODEL_ID "app.isletdrive.desktop"
; NSIS installers use the x86 stub (32-bit pointers): x86 PROPVARIANT pwszVal is at byte 8.
!if ${NSIS_PTR_SIZE} != 4
  !error "AUMID PROPVARIANT offset assumes the 32-bit NSIS installer stub"
!endif
!define AUMID_PV_PWSTR_OFFSET 8

Name "${PRODUCT_FULL_NAME}"
Caption "${PRODUCT_FULL_NAME} 安装程序"
!ifdef WITHOUT_WINFSP
  !define PAYLOAD_DIR "build\without-winfsp\payload"
  OutFile "Folio-Setup-${PRODUCT_VERSION}-x64-NoWinFsp.exe"
!else
  !define PAYLOAD_DIR "payload"
  OutFile "Folio-Setup-${PRODUCT_VERSION}-x64.exe"
!endif
VIProductVersion "${PRODUCT_VERSION_4}"
VIAddVersionKey "ProductName" "Folio 书匣"
VIAddVersionKey "CompanyName" "Folio"
VIAddVersionKey "FileDescription" "Folio 书匣 Windows x64 安装程序"
VIAddVersionKey "LegalCopyright" "IsletDrive contributors"
VIAddVersionKey "FileVersion" "${PRODUCT_VERSION_4}"
VIAddVersionKey "ProductVersion" "${PRODUCT_VERSION}"
InstallDir "${DEFAULT_DIR}"
ShowInstDetails show
SetCompressor /SOLID lzma
BrandingText "${PRODUCT_FULL_NAME} ${PRODUCT_VERSION}"

!define MUI_ABORTWARNING
!define MUI_ICON "${ICON_FILE}"
!define MUI_UNICON "${ICON_FILE}"

!define MUI_WELCOMEPAGE_TITLE "欢迎安装 Folio 书匣"
!ifdef WITHOUT_WINFSP
  !define MUI_WELCOMEPAGE_TEXT "此版本支持应用内浏览、下载、磁盘共享和文件夹右键菜单，不包含设备盘。$\r$\n$\r$\n会沿用原配对、共享和设备盘设置，保留已有盘符偏好。请先从托盘退出旧版。$\r$\n$\r$\n需要 Microsoft Edge WebView2 运行时。$\r$\n$\r$\n安装位置为 $INSTDIR"
  !define MUI_FINISHPAGE_TEXT "可以在「设置」中管理登录自启动和文件夹右键菜单。关闭窗口后仍会驻留托盘。"
!else
  !define MUI_WELCOMEPAGE_TEXT "按设备浏览 NAS 和电脑，选择磁盘和文件夹进行共享。$\r$\n$\r$\n请先退出旧版并关闭旧版自启动。升级安装沿用原有配置、配对和设备盘设置；从更早版本升级时，首次启动会迁移配对、共享和设备盘设置。$\r$\n$\r$\n需要 WebView2。只读设备盘另需 WinFsp x64。$\r$\nWinFsp - Windows File System Proxy, Copyright (C) Bill Zissimopoulos$\r$\nhttps://github.com/winfsp/winfsp$\r$\n$\r$\n安装位置为 $INSTDIR"
  !define MUI_FINISHPAGE_TEXT "可以在「设置」中管理登录自启动、文件夹右键菜单和资源管理器设备盘。关闭主窗口后，Folio 书匣会继续在系统托盘运行。"
!endif
!define MUI_FINISHPAGE_TITLE "Folio 书匣安装完成"
!define MUI_FINISHPAGE_RUN
!define MUI_FINISHPAGE_RUN_TEXT "启动 Folio 书匣"
!define MUI_FINISHPAGE_RUN_FUNCTION LaunchApp

!define MUI_UNCONFIRMPAGE_TEXT_TOP "将卸载 Folio 书匣及其安装文件。$\r$\n$\r$\n用户配置、下载和其他文件会保留。"

!insertmacro MUI_PAGE_WELCOME
!insertmacro MUI_PAGE_INSTFILES
!insertmacro MUI_PAGE_FINISH

!insertmacro MUI_UNPAGE_CONFIRM
!insertmacro MUI_UNPAGE_INSTFILES

!insertmacro MUI_LANGUAGE "SimpChinese"

Var Isolated

!macro CheckIdle FILEPATH
  ${If} ${FileExists} "${FILEPATH}"
    System::Call 'kernel32::CreateFileW(w "${FILEPATH}", i 0x40000000, i 0, p 0, i 3, i 0, p 0) p.r0'
    ${If} $0 = -1
      MessageBox MB_ICONSTOP|MB_OK "程序仍在运行或无法更新。请从托盘退出客户端后重试。$\r$\n$\r$\n${FILEPATH}" /SD IDOK
      SetErrorLevel 20
      Abort
    ${EndIf}
    System::Call 'kernel32::CloseHandle(p r0)'
  ${EndIf}
!macroend

!macro CheckCurrent
  !insertmacro CheckIdle "$INSTDIR\islet-desktop.exe"
  !insertmacro CheckIdle "$INSTDIR\islet-storage.exe"
  !insertmacro CheckIdle "$INSTDIR\WebView2Loader.dll"
!macroend

Function .onInit
  SetShellVarContext current

  ${IfNot} ${RunningX64}
    MessageBox MB_ICONSTOP|MB_OK "Folio 书匣 ${PRODUCT_VERSION} 仅支持 64 位 Windows。" /SD IDOK
    Abort
  ${EndIf}

  SetRegView 64
  StrCpy $Isolated 0

  ClearErrors
  ${GetParameters} $0
  ${GetOptions} $0 "/ISOLATED" $1

  ${IfNot} ${Errors}
    StrCpy $Isolated 1
  ${EndIf}

  ${If} $Isolated = 1
    ${If} $INSTDIR == "${DEFAULT_DIR}"
      SetErrorLevel 21
      Abort
    ${EndIf}
    ${If} ${FileExists} "$INSTDIR\islet-desktop.exe"
    ${AndIfNot} ${FileExists} "$INSTDIR\.isolated"
      SetErrorLevel 21
      Abort
    ${EndIf}
  ${Else}
    ${If} ${FileExists} "$INSTDIR\.isolated"
      SetErrorLevel 21
      Abort
    ${EndIf}
    !insertmacro CheckIdle "$LOCALAPPDATA\Programs\Cloudreve Desktop Link\cloudreve-desktop.exe"
    !insertmacro CheckIdle "$LOCALAPPDATA\Programs\Cloudreve Desktop Link\cloudreve-storage.exe"
  ${EndIf}
  !insertmacro CheckCurrent
FunctionEnd

Function un.onInit
  SetShellVarContext current
  SetRegView 64
  ; Uninstaller must know whether this is an /ISOLATED installation so cleanup
  ; stays strictly under $INSTDIR\SendTo and never touches the user's $SENDTO.
  StrCpy $Isolated 0
  ${If} ${FileExists} "$INSTDIR\.isolated"
    StrCpy $Isolated 1
  ${EndIf}
  !insertmacro CheckCurrent
FunctionEnd

Function LaunchApp
  ${If} $Isolated = 1
    Return
  ${EndIf}

  IfSilent launch_done
  SetOutPath "$INSTDIR"
  ExecShell open "$INSTDIR\islet-desktop.exe" "" SW_SHOWNORMAL
launch_done:
FunctionEnd

!include "StrFunc.nsh"

Var SendToLinkPath

; In normal installs use the per-user SendTo folder. In /ISOLATED smoke runs never
; touch $SENDTO; scope the shortcut under $INSTDIR\SendTo instead.
!macro ResolveSendToPath
  ${If} $Isolated = 1
    StrCpy $SendToLinkPath "$INSTDIR\SendTo\${SENDTO_LINK_NAME}"
  ${Else}
    StrCpy $SendToLinkPath "$SENDTO\${SENDTO_LINK_NAME}"
  ${EndIf}
!macroend

; Deletes the shortcut at LINKPATH only when it resolves to $INSTDIR\islet-desktop.exe.
; User-created shortcuts or shortcuts belonging to other products are left untouched.
!macro RemoveOwnedShortcut LINKPATH TARGETPATH
  Push $0   ; lnk path
  Push $1   ; IShellLink*
  Push $2   ; IPersistFile*
  Push $3   ; path buffer pointer
  Push $4   ; HRESULT / string temp

  Push $5   ; COM initialization result
  StrCpy $0 "${LINKPATH}"
  ${If} ${FileExists} $0
    System::Call 'OLE32::CoInitializeEx(p 0, i 0) i.r5'
    System::Call 'OLE32::CoCreateInstance(g"${CLSID_ShellLink}", p 0, i ${CLSCTX_INPROC_SERVER}, g"${IID_IShellLink}", *p.r1) i.r4'
    ${If} $4 = 0
    ${AndIf} $1 P<> 0
      System::Call '$1->0(g"${IID_IPersistFile}", *p.r2) i.r4'
      ${If} $4 = 0
      ${AndIf} $2 P<> 0
        System::Call '$2->5(w r0, i 0) i.r4'   ; IPersistFile::Load (STGM_READ)
        ${If} $4 = 0
          System::Call '*(&t1024 "")p.r3'
          ${If} $3 P<> 0
            System::Call '$1->3(p r3, i 1024, p 0, i 0) i.r4'  ; IShellLink::GetPath
            ${If} $4 = 0
              System::Call '*$3(&t1024 .r4)'
              System::Call 'shlwapi::StrCmpIW(w r4, w "${TARGETPATH}")i.r4'
              ${If} $4 = 0
                Delete $0
              ${EndIf}
            ${EndIf}
            System::Free $3
          ${EndIf}
        ${EndIf}
        System::Call '$2->2() i'   ; IUnknown::Release (IPersistFile)
      ${EndIf}
      System::Call '$1->2() i'     ; IUnknown::Release (IShellLink)
    ${EndIf}
    ${If} $5 = 0
    ${OrIf} $5 = 1
      System::Call 'OLE32::CoUninitialize()'
    ${EndIf}
  ${EndIf}

  Pop $5
  Pop $4
  Pop $3
  Pop $2
  Pop $1
  Pop $0
!macroend

; Creates $INSTDIR\SendTo\Folio.lnk (or $SENDTO\Folio.lnk) only when absent or when
; an existing shortcut already points at this installation's exe. Never overwrites
; another product's or user's same-name shortcut. Arguments are always `--send`.
!macro CreateOwnedSendToShortcut
  Push $0
  Push $1
  Push $2
  Push $3
  Push $4
  Push $5
  Push $6
  !insertmacro ResolveSendToPath
  StrCpy $6 "$SendToLinkPath"
  StrCpy $5 1
  ${If} ${FileExists} $6
    StrCpy $5 0
    System::Call 'OLE32::CoInitializeEx(p 0, i 0) i.r4'
    ${If} $4 = 0
    ${OrIf} $4 = 1
      System::Call 'OLE32::CoCreateInstance(g"${CLSID_ShellLink}", p 0, i ${CLSCTX_INPROC_SERVER}, g"${IID_IShellLink}", *p.r1) i.r4'
      ${If} $4 = 0
      ${AndIf} $1 P<> 0
        System::Call '$1->0(g"${IID_IPersistFile}", *p.r2) i.r4'
        ${If} $4 = 0
        ${AndIf} $2 P<> 0
          System::Call '$2->5(w r6, i 0x10) i.r4'
          ${If} $4 = 0
            System::Call '*(&t1024 "")p.r3'
            ${If} $3 P<> 0
              System::Call '$1->3(p r3, i 1024, p 0, i 0) i.r4'
              ${If} $4 = 0
                System::Call '*$3(&t1024 .r4)'
                System::Call 'shlwapi::StrCmpIW(w r4, w "${SENDTO_LINK_TARGET}")i.r4'
                ${If} $4 = 0
                  StrCpy $5 1
                ${EndIf}
              ${EndIf}
              System::Free $3
            ${EndIf}
          ${EndIf}
          System::Call '$2->2() i'
        ${EndIf}
        System::Call '$1->2() i'
      ${EndIf}
      System::Call 'OLE32::CoUninitialize()'
    ${EndIf}
  ${EndIf}
  ${If} $5 = 1
    ${GetParent} "$6" $0
    CreateDirectory "$0"
    CreateShortCut "$6" "${SENDTO_LINK_TARGET}" "${SENDTO_LINK_ARGS}" "${SENDTO_LINK_TARGET}" 0
  ${EndIf}
  Pop $6
  Pop $5
  Pop $4
  Pop $3
  Pop $2
  Pop $1
  Pop $0
!macroend

!macro RemoveOwnedSendToShortcut
  Push $0
  !insertmacro ResolveSendToPath
  StrCpy $0 "$SendToLinkPath"
  ${If} $Isolated = 1
    Delete $0
  ${Else}
    !insertmacro RemoveOwnedShortcut "$0" "${SENDTO_LINK_TARGET}"
  ${EndIf}
  Pop $0
!macroend

; Best-effort PKEY_AppUserModel_ID on a single existing shortcut whose target is
; exactly ${SENDTO_LINK_TARGET}. Uses standard IShellLink / IPersistFile /
; IPropertyStore COM vtables with explicit 32-bit NSIS-safe buffers (no external
; scripts or tools, no registry changes). Never aborts or deletes the shortcut:
; if COM / property store is unavailable or unsupported, the shortcut remains
; valid and the host falls back to clickable tray balloons.
!macro SetShortcutAppUserModelID LINKPATH
  Push $0   ; IShellLink*
  Push $1   ; IPersistFile*
  Push $2   ; IPropertyStore*
  Push $3   ; PROPERTYKEY*
  Push $4   ; PROPVARIANT*
  Push $5   ; HRESULT / scratch
  Push $6   ; CoInitializeEx result
  Push $7   ; pwszVal slot address / scratch string
  Push $9   ; GetPath buffer pointer

  StrCpy $0 0
  StrCpy $1 0
  StrCpy $2 0
  StrCpy $3 0
  StrCpy $4 0
  StrCpy $6 0
  StrCpy $7 0
  StrCpy $9 0

  System::Call 'OLE32::CoInitializeEx(p 0, i 0) i.r6'
  ${If} $6 = 0
  ${OrIf} $6 = 1
  ${OrIf} $6 = 0x80010106
    System::Call 'OLE32::CoCreateInstance(g"${CLSID_ShellLink}", p 0, i ${CLSCTX_INPROC_SERVER}, g"${IID_IShellLink}", *p.r0) i.r5'
    ${If} $5 = 0
    ${AndIf} $0 P<> 0
      System::Call '$0->0(g"${IID_IPersistFile}", *p.r1) i.r5'
      ${If} $5 = 0
      ${AndIf} $1 P<> 0
        System::Call '$1->5(w "${LINKPATH}", i ${STGM_READ}) i.r5'  ; IPersistFile::Load (STGM_READ)
        ${If} $5 = 0
          System::Call '*(&t1024 "")p.r9'
          ${If} $9 P<> 0
            System::Call '$0->3(p r9, i 1024, p 0, i 0) i.r5'       ; IShellLink::GetPath
            ${If} $5 = 0
              System::Call '*$9(&t1024 .r7)'
              System::Call 'shlwapi::StrCmpIW(w r7, w "${SENDTO_LINK_TARGET}")i.r5'
              ${If} $5 = 0
                System::Call '$0->0(g"${IID_IPropertyStore}", *p.r2) i.r5'
                ${If} $5 = 0
                ${AndIf} $2 P<> 0
                  System::Call '*${SYSSTRUCT_PROPERTYKEY}(${PKEY_AppUserModel_ID})p.r3'
                  ${If} $3 P<> 0
                    System::Alloc ${SYSSIZEOF_PROPVARIANT}
                    Pop $4
                    ${If} $4 P<> 0
                      System::Call 'kernel32::ZeroMemory(p r4, i ${SYSSIZEOF_PROPVARIANT})'
                      System::Call '*$4(&i2 ${VT_LPWSTR})'
                      IntOp $7 $4 + ${AUMID_PV_PWSTR_OFFSET}
                      System::Call 'shlwapi::SHStrDupW(w "${APP_USER_MODEL_ID}", p r7) i.r5'
                      ${If} $5 = 0
                        System::Call '$2->6(p r3, p r4) i.r5'       ; IPropertyStore::SetValue
                        ${If} $5 = 0
                          System::Call '$2->7() i.r5'               ; IPropertyStore::Commit
                          ${If} $5 = 0
                            System::Call '$1->6(w "${LINKPATH}", i 1) i.r5'  ; IPersistFile::Save
                          ${EndIf}
                        ${EndIf}
                      ${EndIf}
                    ${EndIf}
                  ${EndIf}
                ${EndIf}
              ${EndIf}
            ${EndIf}
          ${EndIf}
        ${EndIf}
      ${EndIf}
    ${EndIf}

    ${If} $4 P<> 0
      System::Call 'OLE32::PropVariantClear(p r4)'
      System::Free $4
    ${EndIf}
    ${If} $3 P<> 0
      System::Free $3
    ${EndIf}
    ${If} $2 P<> 0
      System::Call '$2->2() i'
    ${EndIf}
    ${If} $9 P<> 0
      System::Free $9
    ${EndIf}
    ${If} $1 P<> 0
      System::Call '$1->2() i'
    ${EndIf}
    ${If} $0 P<> 0
      System::Call '$0->2() i'
    ${EndIf}
  ${EndIf}
  ${If} $6 = 0
  ${OrIf} $6 = 1
    System::Call 'OLE32::CoUninitialize()'
  ${EndIf}

  Pop $9
  Pop $7
  Pop $6
  Pop $5
  Pop $4
  Pop $3
  Pop $2
  Pop $1
  Pop $0
!macroend

Section "Folio 书匣"
  !insertmacro CheckCurrent
  SetOutPath "$INSTDIR"

  File /oname=islet-desktop.exe "${PAYLOAD_DIR}\islet-desktop.exe"
  File /oname=islet-storage.exe "${PAYLOAD_DIR}\islet-storage.exe"
!ifdef ISLET_WEBVIEW2_DLL
  File /oname=WebView2Loader.dll "${PAYLOAD_DIR}\WebView2Loader.dll"
!else
  Delete "$INSTDIR\WebView2Loader.dll"
!endif
  File /oname=icon.ico "${ICON_FILE}"

  SetOutPath "$INSTDIR\licenses"
  File "${PAYLOAD_DIR}\licenses\LICENSE.txt"
  File "${PAYLOAD_DIR}\licenses\THIRD_PARTY_NOTICES.txt"
  File "${PAYLOAD_DIR}\licenses\NOTICE.md"

  SetOutPath "$INSTDIR"
  WriteUninstaller "$INSTDIR\Uninstall.exe"

  ${If} $Isolated = 1
    FileOpen $0 "$INSTDIR\.isolated" w
    FileWrite $0 "IsletDrive isolated installation$\r$\n"
    FileClose $0
  ${Else}
    ${IfNot} ${FileExists} "$DESKTOP\${PRODUCT_SHORT_NAME}.lnk"
      CreateShortCut "$DESKTOP\${PRODUCT_SHORT_NAME}.lnk" "$INSTDIR\islet-desktop.exe" "" "$INSTDIR\icon.ico"
    ${EndIf}
    ${IfNot} ${FileExists} "$SMPROGRAMS\${PRODUCT_SHORT_NAME}.lnk"
      CreateShortCut "$SMPROGRAMS\${PRODUCT_SHORT_NAME}.lnk" "$INSTDIR\islet-desktop.exe" "" "$INSTDIR\icon.ico"
    ${EndIf}
    !insertmacro SetShortcutAppUserModelID "$SMPROGRAMS\${PRODUCT_SHORT_NAME}.lnk"

    ; Remove legacy 屿盘.lnk shortcuts only when they point to this installation's exe.
    ; Shortcuts created by users or pointing to another product are left untouched.
    !insertmacro RemoveOwnedShortcut "$DESKTOP\${LEGACY_SHORTCUT_NAME}.lnk" "${SENDTO_LINK_TARGET}"
    !insertmacro RemoveOwnedShortcut "$SMPROGRAMS\${LEGACY_SHORTCUT_NAME}.lnk" "${SENDTO_LINK_TARGET}"
    System::Call 'shell32::SHChangeNotify(i 0x08000000, i 0, p 0, p 0)'

    WriteRegStr HKCU "${UNINSTALL_KEY}" "DisplayName" "${PRODUCT_NAME}"
    WriteRegStr HKCU "${UNINSTALL_KEY}" "DisplayVersion" "${PRODUCT_VERSION_4}"
    WriteRegStr HKCU "${UNINSTALL_KEY}" "Version" "${PRODUCT_VERSION_4}"
    WriteRegStr HKCU "${UNINSTALL_KEY}" "Publisher" "Folio"
    WriteRegStr HKCU "${UNINSTALL_KEY}" "InstallLocation" "$INSTDIR"
    WriteRegStr HKCU "${UNINSTALL_KEY}" "DisplayIcon" "$\"$INSTDIR\icon.ico$\""
    WriteRegStr HKCU "${UNINSTALL_KEY}" "UninstallString" "$\"$INSTDIR\Uninstall.exe$\""
    WriteRegStr HKCU "${UNINSTALL_KEY}" "QuietUninstallString" "$\"$INSTDIR\Uninstall.exe$\" /S"
    WriteRegDWORD HKCU "${UNINSTALL_KEY}" "NoModify" 1
    WriteRegDWORD HKCU "${UNINSTALL_KEY}" "NoRepair" 1
  ${EndIf}
  !insertmacro CreateOwnedSendToShortcut
SectionEnd

Section "Uninstall"
  !insertmacro CheckCurrent
  ${If} ${FileExists} "$INSTDIR\.isolated"
    Delete "$INSTDIR\.isolated"
    !insertmacro RemoveOwnedSendToShortcut
    RMDir "$INSTDIR\SendTo"
  ${Else}
    !insertmacro RemoveOwnedSendToShortcut
    ReadRegStr $0 HKCU "${UNINSTALL_KEY}" "InstallLocation"

    ${If} $0 == "$INSTDIR"
      !insertmacro RemoveOwnedShortcut "$DESKTOP\${PRODUCT_SHORT_NAME}.lnk" "${SENDTO_LINK_TARGET}"
      !insertmacro RemoveOwnedShortcut "$SMPROGRAMS\${PRODUCT_SHORT_NAME}.lnk" "${SENDTO_LINK_TARGET}"
      !insertmacro RemoveOwnedShortcut "$DESKTOP\${LEGACY_SHORTCUT_NAME}.lnk" "${SENDTO_LINK_TARGET}"
      !insertmacro RemoveOwnedShortcut "$SMPROGRAMS\${LEGACY_SHORTCUT_NAME}.lnk" "${SENDTO_LINK_TARGET}"
      DeleteRegKey HKCU "${UNINSTALL_KEY}"
    ${EndIf}

    ReadRegStr $0 HKCU "Software\Microsoft\Windows\CurrentVersion\Run" "IsletDrive"

    ${If} $0 == "$\"$INSTDIR\islet-desktop.exe$\" --autostart"
      DeleteRegValue HKCU "Software\Microsoft\Windows\CurrentVersion\Run" "IsletDrive"
    ${EndIf}

    ReadRegStr $0 HKCU "Software\Classes\Directory\shell\IsletDrive.Share\command" ""

    ${If} $0 == "$\"$INSTDIR\islet-desktop.exe$\" --share-folder $\"%1$\""
      DeleteRegKey HKCU "Software\Classes\Directory\shell\IsletDrive.Share"
    ${EndIf}

    ReadRegStr $0 HKCU "Software\Classes\Directory\Background\shell\IsletDrive.Share\command" ""

    ${If} $0 == "$\"$INSTDIR\islet-desktop.exe$\" --share-folder $\"%V$\""
      DeleteRegKey HKCU "Software\Classes\Directory\Background\shell\IsletDrive.Share"
    ${EndIf}
  ${EndIf}

  Delete "$INSTDIR\islet-desktop.exe"
  Delete "$INSTDIR\islet-storage.exe"
  Delete "$INSTDIR\WebView2Loader.dll"
  Delete "$INSTDIR\icon.ico"
  Delete "$INSTDIR\Uninstall.exe"
  Delete "$INSTDIR\licenses\LICENSE.txt"
  Delete "$INSTDIR\licenses\THIRD_PARTY_NOTICES.txt"
  Delete "$INSTDIR\licenses\NOTICE.md"

  System::Call 'shell32::SHChangeNotify(i 0x08000000, i 0, p 0, p 0)'
  RMDir "$INSTDIR\licenses"
  RMDir "$INSTDIR"
SectionEnd

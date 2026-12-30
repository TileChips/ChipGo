; Custom NSIS hooks for ChipGO.
;
; The interactive uninstaller and the silent updater share a path-scoped
; process check and an embedded inventory. An upgrade must never move a live
; profile to %TEMP% or remove user files from the selected installation folder.
!include "installer-theme.nsh"

; Both keys may survive an older install. Validate each before trusting its path.
!macro READ_CHIPGO_KEY OUT KEY
  ReadRegStr ${OUT} SHELL_CONTEXT "${KEY}" InstallLocation
  ${If} ${OUT} != ""
    ${If} ${FileExists} "${OUT}\${APP_EXECUTABLE_FILENAME}"
    ${AndIf} ${FileExists} "${OUT}\${UNINSTALL_FILENAME}"
      ; Current installation.
    ${Else}
      StrCpy ${OUT} ""
    ${EndIf}
  ${EndIf}
!macroend

!macro READ_REGISTERED_INSTALL_DIR OUT
  !insertmacro READ_CHIPGO_KEY ${OUT} "${INSTALL_REGISTRY_KEY}"
  ${If} ${OUT} == ""
    !insertmacro READ_CHIPGO_KEY ${OUT} "${UNINSTALL_REGISTRY_KEY}"
  ${EndIf}
!macroend

!ifndef BUILD_UNINSTALLER
  Var ChipGOOldUninstallString
  ; The temporary 7z-out + CopyFiles pass can quietly omit paths over MAX_PATH.
  ; Read the same embedded archive directly and leave all existing files intact.
  !macro customFiles_x64
    File "/oname=$PLUGINSDIR\chipgo-7za.exe" "${BUILD_RESOURCES_DIR}\..\.runtime\nsis\7za.exe"
    nsExec::Exec '"$PLUGINSDIR\chipgo-7za.exe" x -aos -y -bd -bso0 -bsp0 "-o$INSTDIR" "$PLUGINSDIR\app-$packageArch.${COMPRESSION_METHOD}"'
    Pop $R0
    ${If} $R0 != 0
      MessageBox MB_OK|MB_ICONSTOP "$(decompressionFailed)$\n$R0" /SD IDOK
      SetErrorLevel 1
      Abort
    ${EndIf}
  !macroend

  ; Only the fresh-install default changes. The assisted installer still uses
  ; the same executable, product name, registry keys and registered paths.
  !undef APP_FILENAME
  !define APP_FILENAME "ChipGO"

  ; electron-builder pre-fills INSTDIR from InstallLocation even if the old
  ; program is gone. Keep the parent directory, never the obsolete leaf.
  ; A /D override or the user's later edits must remain untouched.
  !macro ChipGOSelectDefault
    !insertmacro READ_REGISTERED_INSTALL_DIR $R2
    !insertmacro GetDParameter $R3
    ${If} $R3 == ""
      ${If} $R2 != ""
        StrCpy $INSTDIR $R2
      ${Else}
        ReadRegStr $R3 SHELL_CONTEXT "${INSTALL_REGISTRY_KEY}" InstallLocation
        ${If} $R3 != ""
          ${GetParent} "$R3" $R3
          ${If} $R3 != ""
            StrCpy $INSTDIR "$R3\${APP_FILENAME}"
          ${EndIf}
        ${EndIf}
      ${EndIf}
    ${EndIf}
  !macroend

  !macro customInit
    ${If} ${Silent}
      !insertmacro ChipGOSelectDefault
      ; An elevated silent install would otherwise re-read the stale HKLM
      ; location in the install section. Keep elevation for non-admins.
      ${If} $installMode == "all"
      ${AndIf} ${UAC_IsAdmin}
        StrCpy $hasPerMachineInstallation "0"
      ${EndIf}
    ${EndIf}
  !macroend

  !ifdef allowToChangeInstallationDirectory
    ; Use the standard localized directory page for fresh installs. The template's
    ; directory normalization would append the new product folder to older install paths.
    !undef allowToChangeInstallationDirectory
    !macro customPageAfterChangeDir
      !define MUI_PAGE_CUSTOMFUNCTION_PRE ChipGODirectoryPre
      !define MUI_PAGE_CUSTOMFUNCTION_SHOW ChipGODirectoryShow
      !define MUI_DIRECTORYPAGE_TEXT_TOP "$(ChipGODirectoryText)"
      !insertmacro MUI_PAGE_DIRECTORY
      !define MUI_PAGE_CUSTOMFUNCTION_SHOW ChipGOProgressShow

      Function ChipGODirectoryPre
        !insertmacro ChipGOSelectDefault
        ${If} $R2 != ""
          StrCpy $INSTDIR $R2
          Abort
        ${EndIf}
      FunctionEnd
    !macroend
  !endif
!endif

!macro customHeader
  !insertmacro ChipGOInstallerTheme
  LangString ChipGOMaintenanceError 1033 "Close ChipGO and any files open in its installation folder. Choose Retry to continue. Your projects and conversations are retained."
  LangString ChipGOMaintenanceError 2052 "请退出 ChipGO，并关闭安装目录中正在使用的文件，再选择重试。你的项目和对话会保留。"
  LangString ChipGOInvalidLocation 1033 "This location does not match the registered ChipGO installation. No files have been removed."
  LangString ChipGOInvalidLocation 2052 "当前目录与已登记的 ChipGO 安装位置不符。没有删除任何文件。"
  !ifndef BUILD_UNINSTALLER
    LangString ChipGODirectoryText 1033 "Choose a new or empty folder."
    LangString ChipGODirectoryText 2052 "请选择一个新建或空文件夹。"
    LangString ChipGORegisteredPath 1033 "This installation is already registered at $R2. Use that folder to upgrade."
    LangString ChipGORegisteredPath 2052 "ChipGO 已安装在 $R2，请在原目录升级。"

    Function .onInstFailed
      ${If} $ChipGOOldUninstallString != ""
        SetOutPath "$TEMP"
        nsExec::ExecToLog '"$PLUGINSDIR\chipgo-maintenance.exe" rollback "$INSTDIR"'
        Pop $R0
        WriteRegStr SHELL_CONTEXT "${UNINSTALL_REGISTRY_KEY}" UninstallString "$ChipGOOldUninstallString"
      ${EndIf}
    FunctionEnd

    Function .onVerifyInstDir
      Push $R2
      Push $R3
      Push $R4
      Push $R5
      StrCpy $R4 ""
      !insertmacro CHECK_CHIPGO_DIRECTORY
      ${If} $R4 != ""
        SetErrors
      ${EndIf}
      Pop $R5
      Pop $R4
      Pop $R3
      Pop $R2
      ${If} ${Errors}
        Abort
      ${EndIf}
    FunctionEnd
  !endif
!macroend

!macro customInstall
  ${If} $ChipGOOldUninstallString != ""
    ; The replacement and its registration are now complete. Only remove
    ; known files from the previous package, leaving unknown files alone.
    nsExec::ExecToLog '"$PLUGINSDIR\chipgo-maintenance.exe" commit "$INSTDIR"'
    Pop $R0
    StrCpy $ChipGOOldUninstallString ""
  ${EndIf}
  WriteRegStr SHELL_CONTEXT "${UNINSTALL_REGISTRY_KEY}" InstallLocation "$INSTDIR"
  WriteRegStr SHELL_CONTEXT "${INSTALL_REGISTRY_KEY}" InstallLocation "$INSTDIR"
!macroend

; Return 1 for a real directory and 0 for a missing path. Never follow a
; reparse point at a profile root, including when making a recovery marker.
!macro ChipGOProfileDirectory FOLDER RESULT
  System::Call 'kernel32::GetFileAttributesW(w "${FOLDER}") i .r8 ?e'
  Pop $9
  ${If} $8 == -1
    ; ERROR_FILE_NOT_FOUND / ERROR_PATH_NOT_FOUND
    ${If} $9 != 2
    ${AndIf} $9 != 3
      SetErrorLevel 2
      Abort "Cannot inspect the ChipGO profile.$\n无法检查 ChipGO 数据目录。"
    ${EndIf}
    StrCpy ${RESULT} 0
  ${Else}
    ; FILE_ATTRIBUTE_REPARSE_POINT | FILE_ATTRIBUTE_DIRECTORY
    IntOp $9 $8 & 0x410
    ${If} $9 != 16
      SetErrorLevel 2
      Abort "ChipGO requires a regular data directory.$\nChipGO 数据目录不能是文件或目录链接。"
    ${EndIf}
    StrCpy ${RESULT} 1
  ${EndIf}
!macroend

; Move the portable profile and its recovery marker together on the same volume.
; If a previous backup and a live profile coexist, neither can replace the other.
!macro PRESERVE_USER_DATA
  Push $8
  Push $9
  !insertmacro ChipGOProfileDirectory "$INSTDIR\user-data" $R7
  !insertmacro ChipGOProfileDirectory "$INSTDIR.user-data-backup" $R8
  ${If} $R8 == 1
    System::Call 'kernel32::GetFileAttributesW(w "$INSTDIR.user-data-backup\.restore-pending") i .r8'
    IntOp $9 $8 & 0x410
    ${If} $R7 == 1
    ${OrIf} $8 == -1
    ${OrIf} $9 != 0
      SetErrorLevel 2
      Abort "Review the existing ChipGO backup before continuing.$\n已有 ChipGO 备份，请先核对并恢复数据。"
    ${EndIf}
  ${ElseIf} $R7 == 1
    ; CREATE_NEW refuses to open an existing file or link.
    System::Call 'kernel32::CreateFileW(w "$INSTDIR\user-data\.restore-pending", i 0x40000000, i 0, p 0, i 1, i 0x80, p 0) p .r9'
    ${If} $9 == -1
      SetErrorLevel 2
      Abort "Could not prepare ChipGO profile recovery.$\n无法准备 ChipGO 数据恢复。"
    ${EndIf}
    System::Call 'kernel32::CloseHandle(p r9)'
    ClearErrors
    Rename "$INSTDIR\user-data" "$INSTDIR.user-data-backup"
    ${If} ${Errors}
      Delete "$INSTDIR\user-data\.restore-pending"
      SetErrorLevel 2
      Abort "Close programs using the ChipGO data folder and try again.$\n请关闭占用 ChipGO 数据目录的程序后重试。"
    ${EndIf}
  ${EndIf}
  Pop $9
  Pop $8
!macroend

!macro ChipGOMaintain ACTION
  InitPluginsDir
  SetOutPath "$PLUGINSDIR"
  File "/oname=$PLUGINSDIR\chipgo-maintenance.exe" "${BUILD_RESOURCES_DIR}\..\.runtime\nsis\chipgo-maintenance.exe"
  ${Do}
    nsExec::ExecToLog '"$PLUGINSDIR\chipgo-maintenance.exe" ${ACTION} "$INSTDIR"'
    Pop $R0
    ${If} $R0 == 0
      ${ExitDo}
    ${EndIf}
    MessageBox MB_RETRYCANCEL|MB_ICONEXCLAMATION "$(ChipGOMaintenanceError)" /SD IDCANCEL IDRETRY +3
    SetErrorLevel 2
    Abort "$(ChipGOMaintenanceError)"
  ${Loop}
!macroend

; Called from the stock uninstaller after the user selects the install scope.
; The file list is embedded in the helper, never read from the target folder.
!macro customRemoveFiles
  ReadRegStr $R2 SHELL_CONTEXT "${UNINSTALL_REGISTRY_KEY}" InstallLocation
  ${If} $R2 == ""
  ${OrIf} $R2 != $INSTDIR
    SetErrorLevel 2
    Abort "$(ChipGOInvalidLocation)"
  ${EndIf}
  !insertmacro ChipGOMaintain check
  ${IfNot} ${isUpdated}
    !insertmacro PRESERVE_USER_DATA
  ${EndIf}
  !insertmacro ChipGOMaintain remove
  SetOutPath "$TEMP"
  ClearErrors
  Delete "$INSTDIR\${UNINSTALL_FILENAME}"
  ${If} ${Errors}
    SetErrorLevel 2
    Abort "$(ChipGOMaintenanceError)"
  ${EndIf}
  ; electron-builder caches this exact installer for the current account.
  ; Never clear a shared cache tree or follow a redirected cache directory.
  !ifdef APP_INSTALLER_STORE_FILE
    ${IfNot} ${isUpdated}
      SetShellVarContext current
      ${GetParent} "$LOCALAPPDATA\${APP_INSTALLER_STORE_FILE}" $R1
      System::Call 'kernel32::GetFileAttributesW(w "$R1") i .r8'
      IntOp $8 $8 & 0x410
      ${If} $8 == 16
        Delete "$LOCALAPPDATA\${APP_INSTALLER_STORE_FILE}"
        RMDir "$R1"
      ${EndIf}
      ${If} $installMode == "all"
        SetShellVarContext all
      ${EndIf}
    ${EndIf}
  !endif
  ; Remove only empty directories. Unrelated user files deliberately survive.
  RMDir "$INSTDIR"
  ClearErrors
!macroend

!ifdef BUILD_UNINSTALLER
  ; The stock matcher also catches similarly named sibling folders and the uninstaller itself.
  ; Wait for this install's own processes in customRemoveFiles instead.
  !macro customCheckAppRunning
    Nop
  !macroend
!else
!macro CHECK_CHIPGO_DIRECTORY
  !insertmacro READ_REGISTERED_INSTALL_DIR $R2
  ${If} $R2 != ""
    ${If} $R2 != $INSTDIR
      StrCpy $R4 "$(ChipGORegisteredPath)"
    ${EndIf}
  ${Else}
    ClearErrors
    FindFirst $R3 $R5 "$INSTDIR\*"
    ${IfNot} ${Errors}
      ${DoWhile} $R5 != ""
        ${If} $R5 != "."
        ${AndIf} $R5 != ".."
          StrCpy $R4 "$(ChipGODirectoryText)"
          ${ExitDo}
        ${EndIf}
        FindNext $R3 $R5
        ${If} ${Errors}
          ${ExitDo}
        ${EndIf}
      ${Loop}
      FindClose $R3
    ${EndIf}
  ${EndIf}
  ClearErrors
!macroend

!macro customCheckAppRunning
  StrCpy $R4 ""
  !insertmacro CHECK_CHIPGO_DIRECTORY
  ${If} $R4 != ""
    MessageBox MB_OK|MB_ICONSTOP "$R4" /SD IDOK
    SetErrorLevel 2
    Quit
  ${EndIf}
  ${If} $R2 != ""
  ${AndIf} $R2 == $INSTDIR
    ; Preserve registered paths and the old uninstaller until the staged
    ; program has been replaced. Do not invoke an older destructive uninstaller.
    ReadRegStr $R3 SHELL_CONTEXT "${UNINSTALL_REGISTRY_KEY}" UninstallString
    ${If} $R3 == ""
      SetErrorLevel 2
      Abort "$(ChipGOInvalidLocation)"
    ${EndIf}
    !insertmacro ChipGOMaintain upgrade
    ReadRegStr $ChipGOOldUninstallString SHELL_CONTEXT "${UNINSTALL_REGISTRY_KEY}" UninstallString
    ClearErrors
    DeleteRegValue SHELL_CONTEXT "${UNINSTALL_REGISTRY_KEY}" UninstallString
    ${If} ${Errors}
      SetErrorLevel 2
      Abort "$(ChipGOMaintenanceError)"
    ${EndIf}
  ${EndIf}
!macroend
!endif

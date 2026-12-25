; Custom NSIS hooks for ChipGO.
;
; Why this file exists:
; electron-builder's stock uninstaller implements the "--updated" (in-place upgrade) path by
; atomically RENAMING the whole installation directory into "$PLUGINSDIR\old-install", and
; $PLUGINSDIR lives under %TEMP%. Windows cannot rename a directory across volumes, so when
; the installation and the user's temporary directory are on different volumes,
; every in-app update failed with:
;   "Failed to uninstall old application files. Please try running the installer again.: 2"
;
; Remove the old installation in place only after the user commits to installing.
; Opening or cancelling the directory wizard must leave the old installation intact.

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
  ; Only the fresh-install default changes. The assisted installer still uses
  ; the same executable, product name, registry keys and registered paths.
  !undef APP_FILENAME
  !define APP_FILENAME "ChipGO"
  !include "installer-theme.nsh"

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
  !ifndef BUILD_UNINSTALLER
    !insertmacro ChipGOInstallerTheme
    LangString ChipGODirectoryText 1033 "Choose a new or empty folder."
    LangString ChipGODirectoryText 2052 "请选择一个新建或空文件夹。"
    LangString ChipGORegisteredPath 1033 "This installation is already registered at $R2. Use that folder to upgrade."
    LangString ChipGORegisteredPath 2052 "ChipGO 已安装在 $R2，请在原目录升级。"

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
  ; Remember where this version is installed. The stock electron-builder registration does
  ; not store InstallLocation, and in-app silent upgrades pass only /S (no /D), so the next
  ; installer uses this value to update the same directory instead of the default location.
  WriteRegStr SHELL_CONTEXT "${UNINSTALL_REGISTRY_KEY}" InstallLocation "$INSTDIR"
  WriteRegStr SHELL_CONTEXT "${INSTALL_REGISTRY_KEY}" InstallLocation "$INSTDIR"
  ${If} ${FileExists} "$INSTDIR\resources\eda-setup\mode.txt"
    ClearErrors
    FileOpen $R9 "$INSTDIR\resources\eda-setup\volumes.txt" w
    ${If} ${Errors}
      Abort "Cannot record the ChipGO setup source."
    ${EndIf}
    FileWriteUTF16LE /BOM $R9 "$EXEDIR"
    FileClose $R9
  ${EndIf}
!macroend

; The profile may live inside the installation directory (<install dir>\user-data is the
; default since 1.0.3). A manual installer run replaces the whole directory, so move the
; profile to the sibling backup path the application restores on first launch.
; The installer owns this step for manual installs and in-app updates alike.
!macro PRESERVE_USER_DATA
  ${IfNot} ${FileExists} "$INSTDIR.user-data-backup\.restore-pending"
    ${If} ${FileExists} "$INSTDIR\user-data\*.*"
      ${If} ${FileExists} "$INSTDIR.user-data-backup\*.*"
        Abort "A previous ChipGO profile backup needs recovery before upgrading."
      ${EndIf}
      ClearErrors
      Rename "$INSTDIR\user-data" "$INSTDIR.user-data-backup"
      ${If} ${Errors}
        nsExec::Exec `"$SYSDIR\robocopy.exe" "$INSTDIR\user-data" "$INSTDIR.user-data-backup" /E /XJ /SL /R:1 /W:1 /NFL /NDL /NJH /NJS`
        Pop $R8
        ${If} $R8 == "error"
        ${OrIf} $R8 == "timeout"
        ${OrIf} $R8 >= 8
          Abort "Could not back up the ChipGO profile. The existing installation was preserved."
        ${EndIf}
      ${EndIf}
      ClearErrors
      FileOpen $R9 "$INSTDIR.user-data-backup\.restore-pending" w
      ${If} ${Errors}
        Abort "Could not record the ChipGO profile backup."
      ${EndIf}
      FileWrite $R9 "pending"
      FileClose $R9
    ${EndIf}
  ${EndIf}
!macroend

!macro customRemoveFiles
  !insertmacro PRESERVE_USER_DATA
  SetOutPath $TEMP
  RMDir /r "$INSTDIR"
!macroend

!ifndef BUILD_UNINSTALLER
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
    ; The running application quits asynchronously while it stops its Host process, so stop
    ; every executable that lives under the old installation directory before touching it.
    System::Call 'Kernel32::SetEnvironmentVariable(t "CHIPGO_UPGRADE_DIR", t "$INSTDIR") i .r0'
    nsExec::Exec `"$SYSDIR\WindowsPowerShell\v1.0\powershell.exe" -NoProfile -Command "$$prefix = [IO.Path]::GetFullPath($$env:CHIPGO_UPGRADE_DIR).TrimEnd('\') + '\'; Get-CimInstance Win32_Process | Where-Object { $$_.ExecutablePath -and $$_.ExecutablePath.StartsWith($$prefix, 'OrdinalIgnoreCase') } | ForEach-Object { Stop-Process -Id $$_.ProcessId -Force -ErrorAction SilentlyContinue }"`
    Pop $R0
    System::Call 'Kernel32::SetEnvironmentVariable(t "CHIPGO_UPGRADE_DIR", p 0) i .r0'
    Sleep 800

    ; Keep the profile when it lives inside the directory being replaced.
    !insertmacro PRESERVE_USER_DATA

    ; Remove the old files in place (no cross-volume rename) and drop the old registration.
    RMDir /r "$INSTDIR"
    DeleteRegKey SHELL_CONTEXT "${UNINSTALL_REGISTRY_KEY}"
    DeleteRegKey SHELL_CONTEXT "${INSTALL_REGISTRY_KEY}"
  ${endif}
!macroend
!endif

; Native equivalents of the Glacier palette in eda-client/src/glass.css.
!define CHIPGO_SETUP_INK "192B3B"
!define CHIPGO_SETUP_MUTED "445665"
!define CHIPGO_SETUP_SURFACE "FBFCFE"
!define CHIPGO_SETUP_HEADER "EDF4FB"
!define CHIPGO_SETUP_OPTION "EBF3FB"
!define MUI_BGCOLOR ${CHIPGO_SETUP_SURFACE}
!define MUI_TEXTCOLOR ${CHIPGO_SETUP_INK}
!define MUI_DIRECTORYPAGE_BGCOLOR "FFFFFF"
!define MUI_DIRECTORYPAGE_TEXTCOLOR ${CHIPGO_SETUP_INK}
!define MUI_INSTFILESPAGE_COLORS "${CHIPGO_SETUP_INK} ${CHIPGO_SETUP_SURFACE}"
!define MUI_FINISHPAGE_TITLE "$(ChipGOFinishTitle)"
!define MUI_FINISHPAGE_TEXT "$(ChipGOFinishText)"
!define MUI_WELCOMEPAGE_TITLE "$(ChipGOWelcomeTitle)"
!define MUI_WELCOMEPAGE_TEXT "$(ChipGOWelcomeText)"

!ifdef BUILD_UNINSTALLER
  !define MUI_CUSTOMFUNCTION_UNGUIINIT un.ChipGOSetupChrome
  !define ChipGOFunctionPrefix "un."
  !define MUI_FINISHPAGE_RUN
  !define MUI_FINISHPAGE_RUN_NOTCHECKED
  !define MUI_FINISHPAGE_RUN_TEXT "$(ChipGOOpenProfile)"
  !define MUI_FINISHPAGE_RUN_FUNCTION un.ChipGOOpenProfile
  !macro customUninstallPage
    !define MUI_PAGE_CUSTOMFUNCTION_SHOW un.ChipGOFinishShow
  !macroend
!else
  !define MUI_CUSTOMFUNCTION_GUIINIT ChipGOSetupChrome
  !define ChipGOFunctionPrefix ""
  !macro customWelcomePage
    !define MUI_PAGE_CUSTOMFUNCTION_PRE ChipGOWelcomePre
    !insertmacro MUI_PAGE_WELCOME
    !ifndef INSTALL_MODE_PER_ALL_USERS
      !define MUI_PAGE_CUSTOMFUNCTION_SHOW ChipGOScopeShow
    !endif
  !macroend
!endif

SetFont /LANG=1033 "Segoe UI" 9
SetFont /LANG=2052 "Microsoft YaHei UI" 9

; Keep the original native controls and tab order. Geometry is in dialog units
; so it scales with the active language font and Windows display scale.
!macro ChipGOPlace DIALOG CONTROL X Y WIDTH HEIGHT
  System::Call '*(i ${X}, i ${Y}, i ${WIDTH}, i ${HEIGHT}) p.r1'
  System::Call 'user32::MapDialogRect(p ${DIALOG}, p r1) i'
  System::Call '*$1(i .r2, i .r3, i .r4, i .r5)'
  System::Free $1
  System::Call 'user32::MoveWindow(p ${CONTROL}, i r2, i r3, i r4, i r5, i 1) i'
!macroend

!macro ChipGOPlaceChoice CONTROL Y
  ; Round the original control itself so painting and focus share the same bounds.
  !insertmacro ChipGOPlace $MultiUser.InstallModePage ${CONTROL} 0 ${Y} 292 27
  IntOp $4 $4 + 1
  IntOp $5 $5 + 1
  IntOp $6 $5 / 4
  System::Call 'gdi32::CreateRoundRectRgn(i 0, i 0, i r4, i r5, i r6, i r6) p.r1'
  ${If} $1 != 0
    System::Call 'user32::SetWindowRgn(p ${CONTROL}, p r1, i 1) i.r2'
    ${If} $2 == 0
      System::Call 'gdi32::DeleteObject(p r1) i'
    ${EndIf}
  ${EndIf}
  SetCtlColors ${CONTROL} ${CHIPGO_SETUP_INK} ${CHIPGO_SETUP_OPTION}
!macroend

!macro ChipGOInstallerTheme
  Var ChipGOTitleFont
  !ifdef BUILD_UNINSTALLER
    LangString ChipGOWelcomeTitle 1033 "Uninstall ChipGO"
    LangString ChipGOWelcomeTitle 2052 "卸载 ChipGO"
    LangString ChipGOWelcomeText 1033 "Save your work and quit ChipGO before continuing.$\r$\n$\r$\nProjects, conversations and settings will be kept. Docker and your tool images will remain installed."
    LangString ChipGOWelcomeText 2052 "请先保存工作并退出 ChipGO。$\r$\n$\r$\n卸载后会保留项目、对话和设置。Docker 和工具镜像也会保留。"
    LangString ChipGOFinishTitle 1033 "ChipGO removed"
    LangString ChipGOFinishTitle 2052 "ChipGO 已卸载"
    LangString ChipGOFinishText 1033 "Your projects and conversations are safe. Reinstall in the same folder to restore the default profile."
    LangString ChipGOFinishText 2052 "项目与对话已保留。下次安装到相同位置时，ChipGO 会恢复默认数据目录。"
    LangString ChipGOOpenProfile 1033 "Show the saved data folder"
    LangString ChipGOOpenProfile 2052 "打开保留的数据目录"
    Function un.ChipGOFinishShow
      IfFileExists "$INSTDIR.user-data-backup\.restore-pending" +2
        ShowWindow $mui.FinishPage.Run ${SW_HIDE}
    FunctionEnd
    Function un.ChipGOOpenProfile
      IfFileExists "$INSTDIR.user-data-backup\.restore-pending" 0 +2
        ExecShell "open" "$INSTDIR.user-data-backup"
    FunctionEnd
  !else
    LangString ChipGOWelcomeTitle 1033 "Set up ChipGO"
    LangString ChipGOWelcomeTitle 2052 "安装 ChipGO"
    LangString ChipGOWelcomeText 1033 "Choose who can use ChipGO and where to install the app.$\r$\n$\r$\nOn first launch, ChipGO prepares the Docker environment for your design tools."
    LangString ChipGOWelcomeText 2052 "选择使用此应用的用户和安装位置。$\r$\n$\r$\n首次启动时，ChipGO 会为芯片设计工具准备 Docker 运行环境。"
    LangString ChipGOFinishTitle 1033 "ChipGO is ready"
    LangString ChipGOFinishTitle 2052 "ChipGO 安装完成"
    LangString ChipGOFinishText 1033 "Open ChipGO to start a project or continue your work."
    LangString ChipGOFinishText 2052 "打开 ChipGO，开始新项目或继续之前的工作。"
    Function ChipGOWelcomePre
      ${If} ${UAC_IsInnerInstance}
      ${OrIf} $hasPerUserInstallation == "1"
      ${OrIf} $hasPerMachineInstallation == "1"
        Abort
      ${EndIf}
    FunctionEnd
  !endif

  Function ${ChipGOFunctionPrefix}ChipGOSetupChrome
    SetCtlColors $HWNDPARENT "" ${CHIPGO_SETUP_SURFACE}
    GetDlgItem $R0 $HWNDPARENT 1028 ; MUI branding background
    SetCtlColors $R0 "" ${CHIPGO_SETUP_SURFACE}
    GetDlgItem $R0 $HWNDPARENT 1256 ; MUI version text
    SetCtlColors $R0 ${CHIPGO_SETUP_MUTED} "transparent"
    GetDlgItem $R0 $HWNDPARENT 1034 ; MUI header background
    SetCtlColors $R0 "" ${CHIPGO_SETUP_HEADER}
    GetDlgItem $R0 $HWNDPARENT 1037 ; MUI page heading
    SetCtlColors $R0 ${CHIPGO_SETUP_INK} ${CHIPGO_SETUP_HEADER}
    CreateFont $ChipGOTitleFont "$(^Font)" "15" "700"
    SendMessage $R0 ${WM_SETFONT} $ChipGOTitleFont 1
    !insertmacro ChipGOPlace $HWNDPARENT $R0 13 4 194 18
    GetDlgItem $R0 $HWNDPARENT 1038 ; MUI page subtitle
    SetCtlColors $R0 ${CHIPGO_SETUP_MUTED} ${CHIPGO_SETUP_HEADER}
    !insertmacro ChipGOPlace $HWNDPARENT $R0 13 23 198 13

    ; Keep system buttons, shadows and hit testing native. Windows 11 draws the
    ; rounded frame with a soft Glacier outline. DWM colors use BGR order.
    System::Call 'dwmapi::DwmSetWindowAttribute(p $HWNDPARENT, i 33, *i 2, i 4) i'
    System::Call 'dwmapi::DwmSetWindowAttribute(p $HWNDPARENT, i 34, *i 0x00F0E5D9, i 4) i'
    System::Call 'dwmapi::DwmSetWindowAttribute(p $HWNDPARENT, i 35, *i 0x00FBF4ED, i 4) i'
  FunctionEnd

  !ifndef BUILD_UNINSTALLER
    Function ChipGOScopeShow
      SetCtlColors $MultiUser.InstallModePage "" ${CHIPGO_SETUP_SURFACE}
      ; The subtitle already asks who will use the application.
      ShowWindow $MultiUser.InstallModePage.Text ${SW_HIDE}
      !insertmacro ChipGOPlaceChoice $MultiUser.InstallModePage.AllUsers 12
      !insertmacro ChipGOPlaceChoice $MultiUser.InstallModePage.CurrentUser 46
      !insertmacro ChipGOPlace $MultiUser.InstallModePage $RadioButtonLabel1 4 86 286 40
      SetCtlColors $RadioButtonLabel1 ${CHIPGO_SETUP_MUTED} ${CHIPGO_SETUP_SURFACE}
    FunctionEnd
  !endif

  !ifmacrodef customPageAfterChangeDir
    Function ChipGODirectoryShow
      SetCtlColors $mui.DirectoryPage "" ${CHIPGO_SETUP_SURFACE}
      SetCtlColors $mui.DirectoryPage.Text ${CHIPGO_SETUP_INK} ${CHIPGO_SETUP_SURFACE}
      SetCtlColors $mui.DirectoryPage.DirectoryBox ${CHIPGO_SETUP_INK} ${CHIPGO_SETUP_SURFACE}
      SetCtlColors $mui.DirectoryPage.SpaceRequired ${CHIPGO_SETUP_MUTED} ${CHIPGO_SETUP_SURFACE}
      SetCtlColors $mui.DirectoryPage.SpaceAvailable ${CHIPGO_SETUP_MUTED} ${CHIPGO_SETUP_SURFACE}
      !insertmacro ChipGOPlace $mui.DirectoryPage $mui.DirectoryPage.Text 0 12 278 24
      !insertmacro ChipGOPlace $mui.DirectoryPage $mui.DirectoryPage.DirectoryBox 0 43 292 38
      !insertmacro ChipGOPlace $mui.DirectoryPage $mui.DirectoryPage.Directory 9 56 205 15
      !insertmacro ChipGOPlace $mui.DirectoryPage $mui.DirectoryPage.BrowseButton 222 54 61 18
      !insertmacro ChipGOPlace $mui.DirectoryPage $mui.DirectoryPage.SpaceRequired 0 96 278 12
      !insertmacro ChipGOPlace $mui.DirectoryPage $mui.DirectoryPage.SpaceAvailable 0 110 278 12
    FunctionEnd

    Function ChipGOProgressShow
      SetCtlColors $mui.InstFilesPage "" ${CHIPGO_SETUP_SURFACE}
      SetCtlColors $mui.InstFilesPage.Text ${CHIPGO_SETUP_INK} ${CHIPGO_SETUP_SURFACE}
    FunctionEnd
  !endif
!macroend

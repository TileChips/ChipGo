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
!define MUI_CUSTOMFUNCTION_GUIINIT ChipGOSetupChrome

; The first assisted page is electron-builder's native installation-scope page.
!ifndef INSTALL_MODE_PER_ALL_USERS
  !define MUI_PAGE_CUSTOMFUNCTION_SHOW ChipGOScopeShow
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
  !insertmacro ChipGOPlace $MultiUser.InstallModePage ${CONTROL} 0 ${Y} 340 30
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
  LangString ChipGOFinishTitle 1033 "ChipGO is installed"
  LangString ChipGOFinishTitle 2052 "ChipGO 安装完成"

  Function ChipGOSetupChrome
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
    !insertmacro ChipGOPlace $HWNDPARENT $R0 13 6 198 21
    GetDlgItem $R0 $HWNDPARENT 1038 ; MUI page subtitle
    SetCtlColors $R0 ${CHIPGO_SETUP_MUTED} ${CHIPGO_SETUP_HEADER}
    !insertmacro ChipGOPlace $HWNDPARENT $R0 13 24 198 10

    ; Keep system buttons, shadows and hit testing native. Windows 11 draws the
    ; rounded frame with a soft Glacier outline. DWM colors use BGR order.
    System::Call 'dwmapi::DwmSetWindowAttribute(p $HWNDPARENT, i 33, *i 2, i 4) i'
    System::Call 'dwmapi::DwmSetWindowAttribute(p $HWNDPARENT, i 34, *i 0x00F0E5D9, i 4) i'
    System::Call 'dwmapi::DwmSetWindowAttribute(p $HWNDPARENT, i 35, *i 0x00FBF4ED, i 4) i'
  FunctionEnd

  !ifndef INSTALL_MODE_PER_ALL_USERS
    Function ChipGOScopeShow
      SetCtlColors $MultiUser.InstallModePage "" ${CHIPGO_SETUP_SURFACE}
      ; The subtitle already asks who will use the application.
      ShowWindow $MultiUser.InstallModePage.Text ${SW_HIDE}
      !insertmacro ChipGOPlaceChoice $MultiUser.InstallModePage.AllUsers 16
      !insertmacro ChipGOPlaceChoice $MultiUser.InstallModePage.CurrentUser 54
      !insertmacro ChipGOPlace $MultiUser.InstallModePage $RadioButtonLabel1 8 104 266 34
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
      !insertmacro ChipGOPlace $mui.DirectoryPage $mui.DirectoryPage.DirectoryBox 0 43 298 36
      !insertmacro ChipGOPlace $mui.DirectoryPage $mui.DirectoryPage.Directory 9 56 213 16
      !insertmacro ChipGOPlace $mui.DirectoryPage $mui.DirectoryPage.BrowseButton 230 54 59 18
      !insertmacro ChipGOPlace $mui.DirectoryPage $mui.DirectoryPage.SpaceRequired 0 96 278 12
      !insertmacro ChipGOPlace $mui.DirectoryPage $mui.DirectoryPage.SpaceAvailable 0 110 278 12
    FunctionEnd

    Function ChipGOProgressShow
      SetCtlColors $mui.InstFilesPage "" ${CHIPGO_SETUP_SURFACE}
      SetCtlColors $mui.InstFilesPage.Text ${CHIPGO_SETUP_INK} ${CHIPGO_SETUP_SURFACE}
    FunctionEnd
  !endif
!macroend

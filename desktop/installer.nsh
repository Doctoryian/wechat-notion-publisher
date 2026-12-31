; Product installer only. Keep the original per-user folder name, AppID and HKCU keys.
!include "${PROJECT_DIR}\workbench-files.nsh"
!undef APP_FILENAME
!define APP_FILENAME "wechat-notion-workbench"
!define WB_PATH_LIMIT 115
!define WB_RUN_KEY "Software\Microsoft\Windows\CurrentVersion\Run"

!macro wbRefuse message
  IfSilent +2
  MessageBox MB_ICONSTOP|MB_OK "${message}"
  SetErrorLevel 2
  Quit
!macroend

!macro wbCurrentUserOnly
  ${GetParameters} $0
  ClearErrors
  ; Match the stock uninstaller's own GetOptions parsing, including extra suffixes.
  ${GetOptions} $0 "--delete-app-data" $1
  ${IfNot} ${Errors}
    !insertmacro wbRefuse "本机版不支持随程序删除用户数据。"
  ${EndIf}
  ClearErrors
  ${GetOptions} $0 "/allusers" $1
  ${IfNot} ${Errors}
  ${OrIf} ${isForAllUsers}
  ${OrIf} ${isDeleteAppData}
    !insertmacro wbRefuse "仅支持当前用户安装。卸载不会清除本机稿件、凭据和设置。"
  ${EndIf}
  ClearErrors
  ReadRegStr $0 HKLM "${INSTALL_REGISTRY_KEY}" "InstallLocation"
  ${If} $0 != ""
    !insertmacro wbRefuse "检测到其他安装范围，已停止操作。请先核实原安装位置。"
  ${EndIf}
  ClearErrors
!macroend

!macro customInit
  !insertmacro wbCurrentUserOnly
  StrCpy $wbDesktop 1
  ${If} ${isNoDesktopShortcut}
    StrCpy $wbDesktop 0
  ${EndIf}
!macroend

!macro customUnInit
  !insertmacro wbCurrentUserOnly
!macroend

!macro customInstallMode
  StrCpy $isForceCurrentInstall "1"
!macroend

; The MUI 2 uninstaller uses the same page-local WELCOME/FINISH defines.
!define WB_DATA "$LOCALAPPDATA\WechatNotionWorkbench\data"
!define WB_JADE "006956"
!define MUI_TEXTCOLOR "183F39"

!macro customWelcomePage
  Caption "公众号写作工作台 · 安装"
  !define MUI_WELCOMEPAGE_TITLE "安装公众号写作工作台"
  !define MUI_WELCOMEPAGE_TEXT "本机版  ·  v${VERSION}  ·  Windows x64$\r$\n$\r$\n写作、排版、管理稿件，无需配置 AI。$\r$\n$\r$\n仅为当前 Windows 账户安装。$\r$\n下一步可查看安装位置和所需空间。$\r$\n$\r$\n已装过工作台？请先保存并备份稿件，$\r$\n再从托盘退出。"
  !define MUI_PAGE_CUSTOMFUNCTION_SHOW wbWelcome
  !insertmacro MUI_PAGE_WELCOME
  Function wbWelcome
    EnableWindow $mui.Button.Next 1
    SetCtlColors $mui.WelcomePage.Title "${WB_JADE}" "FFFFFF"
  FunctionEnd
  !define MUI_FINISHPAGE_TITLE "工作台已安装"
  !define MUI_FINISHPAGE_TEXT_LARGE
  !define MUI_FINISHPAGE_TEXT "可从开始菜单打开 Wechat Notion Workbench。$\r$\n$\r$\n打开后就能新建本地稿件。$\r$\n要导入 Notion，请先进入「连接设置」。"
  !define MUI_FINISHPAGE_RUN_TEXT "启动公众号写作工作台"
!macroend

; Static MUI labels clip long unbroken paths even though WM_GETTEXT returns
; the full string. A native read-only multiline edit wraps them and allows copy.
!macro wbWrappedText control height
  ${NSD_GetText} ${control} $0
  ShowWindow ${control} ${SW_HIDE}
  nsDialogs::CreateControl EDIT "${DEFAULT_STYLES}|${WS_TABSTOP}|${ES_MULTILINE}|${ES_READONLY}" 0 120u 41u 195u ${height} "$0"
  Pop $0
  SetCtlColors $0 "${MUI_TEXTCOLOR}" "FFFFFF"
!macroend

!macro customUnWelcomePage
  UninstallCaption "公众号写作工作台 · 卸载"
  !define MUI_WELCOMEPAGE_TITLE "卸载公众号写作工作台"
  !define MUI_WELCOMEPAGE_TEXT "将移除 v${VERSION}、快捷方式和登录启动项：$\r$\n$INSTDIR$\r$\n$\r$\n稿件、图片和加密凭据保留在：$\r$\n${WB_DATA}$\r$\n桌面偏好也会保留在当前 Windows 账户。$\r$\n$\r$\n请先备份稿件并从托盘退出。"
  !define MUI_PAGE_CUSTOMFUNCTION_SHOW un.wbConfirm
  !insertmacro MUI_UNPAGE_WELCOME
  Function un.wbConfirm
    SetCtlColors $mui.WelcomePage.Title "${WB_JADE}" "FFFFFF"
    !insertmacro wbWrappedText $mui.WelcomePage.Text 142u
    ; This page has no Back action. Use its space for a clear, DPI-scaled verb.
    ShowWindow $mui.Button.Back ${SW_HIDE}
    System::Alloc 16
    Pop $0
    System::Call 'user32::GetWindowRect(p $mui.Button.Next, p r0)'
    System::Call 'user32::MapWindowPoints(p 0, p $HWNDPARENT, p r0, i 2)'
    System::Call '*$0(i .r1, i .r2, i .r3, i .r4)'
    System::Free $0
    IntOp $4 $4 - $2
    IntOp $5 $3 - $1
    IntOp $1 $1 - $5
    IntOp $3 $3 - $1
    System::Call 'user32::SetWindowPos(p $mui.Button.Next, p 0, i r1, i r2, i r3, i r4, i 20)'
    ${NSD_SetText} $mui.Button.Next "卸载程序并保留资料"
  FunctionEnd
  !define MUI_PAGE_HEADER_TEXT "正在卸载工作台"
  !define MUI_PAGE_HEADER_SUBTEXT "只移除程序文件，保留当前账户的稿件和偏好。"
!macroend

!macro customUninstallPage
  !define MUI_FINISHPAGE_TITLE "已卸载，资料已保留"
  !define MUI_FINISHPAGE_TEXT_LARGE
  !define MUI_FINISHPAGE_TEXT "用同一 Windows 账户重装，就能继续使用$\r$\n原有稿件、图片、加密凭据和桌面偏好。$\r$\n$\r$\n数据位置：$\r$\n${WB_DATA}"
  !define MUI_FINISHPAGE_RUN
  !define MUI_FINISHPAGE_RUN_FUNCTION un.wbOpenData
  !define MUI_FINISHPAGE_RUN_TEXT "打开数据目录"
  !define MUI_FINISHPAGE_RUN_NOTCHECKED
  !define MUI_PAGE_CUSTOMFUNCTION_SHOW un.wbRetained
!macroend

; The stock template declares the Finish controls only after customUninstallPage.
!macro customHeader
  !ifdef BUILD_UNINSTALLER
  Function un.wbRetained
    SetCtlColors $mui.FinishPage.Title "${WB_JADE}" "FFFFFF"
    IfFileExists "${WB_DATA}\*.*" wbHasData
    ShowWindow $mui.FinishPage.Run ${SW_HIDE}
    ${NSD_SetText} $mui.FinishPage.Title "工作台已卸载"
    ${NSD_SetText} $mui.FinishPage.Text "未找到本机数据目录。卸载程序没有删除稿件或偏好。"
    wbHasData:
    !insertmacro wbWrappedText $mui.FinishPage.Text 64u
  FunctionEnd
  Function un.wbOpenData
    IfFileExists "${WB_DATA}\*.*" 0 wbOpenFailed
    ClearErrors
    ExecShell "open" "${WB_DATA}"
    IfErrors wbOpenFailed
    Return
    wbOpenFailed:
    MessageBox MB_ICONEXCLAMATION|MB_OK "未能打开数据目录。请在文件资源管理器中查看：$\r$\n${WB_DATA}"
  FunctionEnd
  !endif
!macroend

; Keep raw input separate from the directory that MultiUser recomputes on Back.
!macro customPageAfterChangeDir
  !include "StrFunc.nsh"
  ${StrStr}
  Var wbFolder
  Var wbInput
  Var wbRaw
  Var wbDefault
  Var wbDestination
  Var wbPath
  Var wbHint
  Var wbCount
  Var wbSpace
  Var wbRetryButton
  Var wbDesktop
  Var wbRecoveredDesktop
  Var wbDesktopChoice
  Var wbValid
  Var wbNext
  Page custom wbChoose wbLeave

  Function wbChoose
    !insertmacro MUI_HEADER_TEXT "确认安装位置" "仅当前 Windows 账户可用  ·  程序和稿件分开存放"
    nsDialogs::Create 1018
    Pop $0
    ${If} $0 == error
      !insertmacro wbRefuse "无法打开安装向导，安装未开始。"
    ${EndIf}
    GetDlgItem $wbNext $HWNDPARENT 1
    ReadRegStr $wbFolder HKCU "${INSTALL_REGISTRY_KEY}" "InstallLocation"
    ${If} $wbFolder == ""
      ${If} $wbDefault == ""
        StrCpy $wbDefault "$INSTDIR"
        StrCpy $wbRaw "$wbDefault"
      ${EndIf}
      ${NSD_CreateLabel} 0 0 100% 11u "选择文件夹，安装时会自动补齐专用子目录。"
      Pop $0
      ${NSD_CreateDirRequest} 0 13u 63% 15u "$wbRaw"
      Pop $wbInput
      ${NSD_SetTextLimit} $wbInput 256
      ${NSD_CreateBrowseButton} 65% 12u 15% 17u "浏览…"
      Pop $0
      ${NSD_OnClick} $0 wbBrowse
      ${NSD_CreateButton} 82% 12u 18% 17u "恢复默认"
      Pop $0
      ${NSD_OnClick} $0 wbDefaultPath
      ${NSD_CreateCheckbox} 0 124u 100% 13u "创建桌面快捷方式"
      Pop $wbDesktopChoice
      ${If} ${FileExists} "$DESKTOP\${SHORTCUT_NAME}.lnk"
        ${NSD_SetText} $wbDesktopChoice "桌面已有同名文件，将保留它，不创建快捷方式。"
        StrCpy $wbDesktop 0
        EnableWindow $wbDesktopChoice 0
      ${ElseIf} ${isNoDesktopShortcut}
        EnableWindow $wbDesktopChoice 0
      ${ElseIf} $wbDesktop == 1
        ${NSD_Check} $wbDesktopChoice
      ${EndIf}
      ${NSD_OnClick} $wbDesktopChoice wbShortcut
    ${Else}
      ReadRegStr $0 HKCU "${UNINSTALL_REGISTRY_KEY}" "DisplayVersion"
      ${If} $0 == "${VERSION}"
        !insertmacro MUI_HEADER_TEXT "重新安装公众号写作工作台" "同一版本将覆盖原程序，保留稿件和桌面偏好。"
        ${NSD_SetText} $wbNext "重新安装"
      ${Else}
        !insertmacro MUI_HEADER_TEXT "核对工作台版本" "升级沿用原位置，保留稿件和桌面偏好。"
        ${NSD_SetText} $wbNext "升级"
      ${EndIf}
      ReadRegStr $0 HKCU "${UNINSTALL_REGISTRY_KEY}" "DisplayVersion"
      ${NSD_CreateLabel} 0 2u 100% 12u "已安装  v$0                当前安装包  v${VERSION}"
      Pop $0
      ${NSD_CreateLabel} 0 17u 100% 12u "要换位置？请先卸载程序，再重新安装。资料会保留在原账户。"
      Pop $0
      StrCpy $wbRaw "$wbFolder"
    ${EndIf}

    ${NSD_CreateLabel} 0 35u 100% 11u ""
    Pop $wbCount
    ; Multiline read-only edit: wrap long Unicode paths, preserve literal ampersands.
    nsDialogs::CreateControl EDIT "${DEFAULT_STYLES}|${WS_TABSTOP}|${ES_MULTILINE}|${ES_READONLY}" 0 0 48u 100% 34u ""
    Pop $wbPath
    SetCtlColors $wbPath "163B34" "E7F5EF"
    ${NSD_CreateLabel} 0 86u 100% 12u ""
    Pop $wbSpace
    ${NSD_CreateLabel} 0 101u 79% 22u ""
    Pop $wbHint
    ${NSD_CreateButton} 81% 99u 19% 17u "重新检查"
    Pop $wbRetryButton
    ${NSD_OnClick} $wbRetryButton wbRetry
    ${If} $wbFolder == ""
      ${NSD_OnChange} $wbInput wbPathChanged
    ${EndIf}
    InitPluginsDir
    File "/oname=$PLUGINSDIR\workbench-guard.exe" "${PROJECT_DIR}\workbench-guard.exe"
    GetFunctionAddress $0 wbBack
    nsDialogs::OnBack $0
    Call wbUpdatePath
    Call wbInspect
    nsDialogs::Show
  FunctionEnd

  Function wbBack
    ${NSD_KillTimer} wbInspect
    EnableWindow $wbNext 1
  FunctionEnd

  Function wbDedicatedPath
    StrCpy $1 "$0" 1 -1
    ${If} "$1" == "\"
      StrCpy $0 "$0" -1
    ${EndIf}
    ${GetFileName} "$0" $1
    ${If} $1 != "${APP_FILENAME}"
      StrCpy $0 "$0\${APP_FILENAME}"
    ${EndIf}
  FunctionEnd

  Function wbShortcut
    Pop $0
    ${NSD_GetState} $wbDesktopChoice $wbDesktop
  FunctionEnd

  Function wbDefaultPath
    Pop $0
    ${NSD_SetText} $wbInput "$wbDefault"
    ${NSD_SetFocus} $wbInput
  FunctionEnd

  Function wbPathChanged
    Pop $0
    ${NSD_KillTimer} wbInspect
    ${NSD_GetText} $wbInput $wbRaw
    Call wbUpdatePath
    ${If} $wbDestination != ""
      ${NSD_CreateTimer} wbInspect 280
    ${EndIf}
  FunctionEnd

  Function wbUpdatePath
    EnableWindow $wbNext 0
    StrCpy $wbValid 0
    StrCpy $wbDestination ""
    ${NSD_SetText} $wbSpace ""
    ${NSD_SetText} $wbPath ""
    ${NSD_SetText} $wbCount "实际安装位置"
    SetCtlColors $wbHint "9F351A" "transparent"
    StrCpy $0 "$wbRaw"
    StrCpy $1 $0 2 1
    ${StrStr} $2 $0 '$\"'
    ${If} $1 != ":\"
    ${OrIf} $2 != ""
      ${NSD_SetText} $wbHint "请输入本机完整路径，例如 D:\应用，或点击「浏览…」。"
      Return
    ${EndIf}
    ${If} $wbFolder == ""
      Call wbDedicatedPath
    ${EndIf}
    StrLen $1 $0
    ${NSD_SetText} $wbCount "实际安装位置     $1 / ${WB_PATH_LIMIT} 个字符"
    ${NSD_SetText} $wbPath "$0"
    ${If} $1 > ${WB_PATH_LIMIT}
      ${NSD_SetText} $wbHint "路径过长。请缩短到 ${WB_PATH_LIMIT} 个字符以内（含专用子目录）。"
      Return
    ${EndIf}
    StrCpy $wbDestination "$0"
    ${NSD_SetText} $wbHint "正在检查位置和磁盘空间…"
  FunctionEnd

  Function wbRetry
    Pop $0
    Call wbInspect
  FunctionEnd

  Function wbInspect
    ${NSD_KillTimer} wbInspect
    ${If} $wbDestination == ""
      Return
    ${EndIf}
    EnableWindow $wbNext 0
    StrCpy $wbValid 0
    nsExec::ExecToStack /TIMEOUT=7000 '"$PLUGINSDIR\workbench-guard.exe" inspect "$wbDestination" "${INSTALL_REGISTRY_KEY}" "${UNINSTALL_REGISTRY_KEY}" "${VERSION}"'
    Pop $0
    Pop $1
    StrCpy $2 $wbDestination 2
    StrCpy $3 $TEMP 2
    ${NSD_SetText} $wbSpace ""
    ${If} $0 == 0
    ${OrIf} $0 == 15
    ${OrIf} $0 == 18
    ${OrIf} $0 == 19
      ${NSD_SetText} $wbSpace "可用 / 需要      $1"
    ${EndIf}
    SetCtlColors $wbHint "9F351A" "transparent"
    ${If} $0 == 0
      SetCtlColors $wbHint "${WB_JADE}" "transparent"
      ${NSD_SetText} $wbHint "位置可用。请勿在程序目录中存放个人文件。"
      StrCpy $wbValid 1
      EnableWindow $wbNext 1
    ${ElseIf} $0 == 10
      ${NSD_SetText} $wbHint "路径无效。请选择本机固定磁盘，避开系统目录和目录链接。"
    ${ElseIf} $0 == 16
      ${NSD_SetText} $wbHint "没有写入权限。请换到当前账户可写的位置。"
    ${ElseIf} $0 == 17
      ${NSD_SetText} $wbHint "专用目录非空。请换位置或先移走里面的文件，再重新检查。"
    ${ElseIf} $0 == 15
      ${NSD_SetText} $wbHint "$2 安装盘空间不足。请换盘或释放空间，再重新检查。"
    ${ElseIf} $0 == 18
      ${NSD_SetText} $wbHint "$3 临时目录所在盘空间不足。请释放空间，再重新检查。"
    ${ElseIf} $0 == 19
      ${NSD_SetText} $wbHint "$2 安装盘和 $3 临时盘空间均不足。请释放空间后重试。"
    ${ElseIf} $0 == 14
      ${NSD_SetText} $wbHint "已安装更高版本。请改用相同或更新版本的安装包。"
    ${ElseIf} $0 == 12
      ${NSD_SetText} $wbHint "原安装记录与程序不符。请移走自放的文件或还原缺失文件，再重新检查。"
    ${Else}
      ${NSD_SetText} $wbHint "暂时无法核对安装位置，请重新检查。"
    ${EndIf}
  FunctionEnd

  Function wbBrowse
    Pop $0
    nsDialogs::SelectFolderDialog "选择安装位置" "$wbRaw"
    Pop $0
    ${If} $0 != "error"
      ${NSD_SetText} $wbInput "$0"
    ${EndIf}
  FunctionEnd

  Function wbLeave
    ${If} $wbFolder == ""
      ${NSD_GetText} $wbInput $0
      Call wbDedicatedPath
      StrLen $1 $0
      ${If} $1 > ${WB_PATH_LIMIT}
      ${OrIf} $0 != $wbDestination
        Abort
      ${EndIf}
    ${EndIf}
    Call wbInspect
    ${If} $wbValid != 1
      Abort
    ${EndIf}
    StrCpy $INSTDIR "$wbDestination"
  FunctionEnd
  !define MUI_PAGE_HEADER_TEXT "正在安装公众号写作工作台"
  !define MUI_PAGE_HEADER_SUBTEXT "正在写入程序文件，请稍候。"
!macroend

; This replaces electron-builder's process-killing default for BOTH setup and
; uninstall. It runs before uninstallOldVersion, including /S and --updated.
!macro wbProgress message
  SetDetailsPrint textonly
  DetailPrint "${message}"
  SetDetailsPrint none
!macroend

!macro wbCheck action
  !insertmacro wbProgress "正在核对程序文件和工作台运行状态…"
  InitPluginsDir
  File "/oname=$PLUGINSDIR\workbench-guard.exe" "${PROJECT_DIR}\workbench-guard.exe"
  StrCpy $R6 0
  wbCheckAgain:
  ClearErrors
  ExecWait '"$PLUGINSDIR\workbench-guard.exe" ${action} "$INSTDIR" "${INSTALL_REGISTRY_KEY}" "${UNINSTALL_REGISTRY_KEY}" "${VERSION}"' $R7
  IfErrors wbCheckError
  ${If} $R7 == 11
    ${If} ${Silent}
      IntOp $R6 $R6 + 1
      IntCmp $R6 30 wbCheckError 0 wbCheckError
      Sleep 400
      Goto wbCheckAgain
    ${EndIf}
    MessageBox MB_ICONEXCLAMATION|MB_RETRYCANCEL "工作台仍在运行。请保存稿件，右键托盘图标选择「退出程序」，然后重试。" IDRETRY wbCheckAgain
    SetErrorLevel 2
    Quit
  ${ElseIf} $R7 == 10
    !insertmacro wbRefuse "位置不可用。完整路径最多 ${WB_PATH_LIMIT} 个字符，请使用本机可写的空专用目录，不要使用系统目录、网络盘或目录链接。"
  ${ElseIf} $R7 == 12
    !insertmacro wbRefuse "安装目录与原始记录不符。请检查原位置，移走自行放入的文件并还原缺失的程序文件。未删除任何文件。"
  ${ElseIf} $R7 == 14
    !insertmacro wbRefuse "本机已有更高版本，已阻止降级。"
  ${ElseIf} $R7 == 15
    !insertmacro wbRefuse "安装盘可用空间不足。请释放空间后重新检查安装位置。"
  ${ElseIf} $R7 == 16
    !insertmacro wbRefuse "没有写入权限。请选择当前账户可写的位置。"
  ${ElseIf} $R7 == 17
    !insertmacro wbRefuse "专用目录已非空。请换位置或先移走里面的文件。"
  ${ElseIf} $R7 == 18
  ${OrIf} $R7 == 19
    !insertmacro wbRefuse "临时目录所在盘空间不足。请先释放空间，再检查安装位置。"
  ${ElseIf} $R7 != 0
    wbCheckError:
    !insertmacro wbRefuse "未能确认目录或程序状态，操作已停止。请先完全退出工作台，再检查安装位置。"
  ${EndIf}
  ClearErrors
!macroend

; Only trust links to this exact installed executable, with no extra arguments.
!macro wbCheckLink link action
  StrCpy $R7 1
  ClearErrors
  ExecWait '"$PLUGINSDIR\workbench-guard.exe" ${action} "${link}" "$INSTDIR\${APP_EXECUTABLE_FILENAME}"' $R7
  IfErrors 0 +2
  StrCpy $R7 1
  ClearErrors
!macroend

!macro customCheckAppRunning
  !ifdef BUILD_UNINSTALLER
    !insertmacro wbCheck uninstall
  !else
    !ifdef WB_MANUAL_SETUP
      !include "${PROJECT_DIR}\installer-notify.nsh"
    !endif
    SetOutPath $TEMP
    !insertmacro wbCheck install
    ; setLinkVars runs before this hook. Do not launch or replace a foreign menu entry.
    ${If} ${FileExists} "$newStartMenuLink"
      !insertmacro wbCheckLink "$newStartMenuLink" check-shortcut
      ${If} $R7 != 0
        !insertmacro wbRefuse "开始菜单已有同名的其他快捷方式。请先核对并重命名，再重新安装。"
      ${EndIf}
    ${EndIf}
    ReadRegStr $0 HKCU "${INSTALL_REGISTRY_KEY}" "InstallLocation"
    ${If} $0 == ""
    ${AndIf} ${FileExists} "$newDesktopLink"
      StrCpy $wbDesktop 0
      ; --keep-shortcuts can leave the original pair after interrupted extraction.
      ; Reclaim only a matching pair, without replacing the desktop link.
      ${If} ${FileExists} "$newStartMenuLink"
        !insertmacro wbCheckLink "$newDesktopLink" check-shortcut
        ${If} $R7 == 0
          StrCpy $wbRecoveredDesktop 1
        ${EndIf}
      ${EndIf}
    ${ElseIf} $0 != ""
      ; The stock installer may rename old links and launch the new menu entry.
      ${If} $oldStartMenuLink != $newStartMenuLink
      ${AndIf} ${FileExists} "$oldStartMenuLink"
        !insertmacro wbCheckLink "$oldStartMenuLink" inspect-removal
        ${If} $R7 != 0
        ${OrIf} ${FileExists} "$newStartMenuLink"
          !insertmacro wbRefuse "无法安全迁移开始菜单快捷方式。请检查同名或被占用的快捷方式。"
        ${EndIf}
      ${EndIf}
      ReadRegStr $1 HKCU "${INSTALL_REGISTRY_KEY}" "WorkbenchDesktopLink"
      ${If} $1 == "0"
      ${OrIfNot} ${FileExists} "$oldDesktopLink"
        StrCpy $wbDesktop 0
      ${Else}
        ; Older versions have no ownership flag. Only keep an actual matching link.
        !insertmacro wbCheckLink "$oldDesktopLink" check-shortcut
        ${If} $R7 != 0
          StrCpy $wbDesktop 0
        ${ElseIf} $oldDesktopLink != $newDesktopLink
          !insertmacro wbCheckLink "$oldDesktopLink" inspect-removal
          ${If} $R7 != 0
          ${OrIf} ${FileExists} "$newDesktopLink"
            !insertmacro wbRefuse "无法安全迁移桌面快捷方式。请检查同名或被占用的快捷方式。"
          ${EndIf}
          StrCpy $wbDesktop 1
        ${Else}
          ; A request not to create a new shortcut must not orphan an existing one.
          StrCpy $wbRecoveredDesktop 1
        ${EndIf}
      ${EndIf}
    ${EndIf}
    ; Preserve electron-builder's addDesktopLink/keepShortcuts logic. The flag was
    ; already read by customInit; the interactive choice may only narrow it.
    !define /redef isNoDesktopShortcut `$wbDesktop == 0`
    !insertmacro wbProgress "正在准备安装文件，请勿关闭此窗口…"
  !endif
!macroend

!macro customUnInstallCheck
  IfErrors wbUninstallFailed
  ${If} $R0 != 0
    wbUninstallFailed:
    !insertmacro wbRefuse "旧版本未能安全卸载，已停止本次安装。"
  ${EndIf}
!macroend

; This optional cleanup must never override an install/uninstall error or
; block the user because an unknown or locked file occupies the cache path.
!macro wbPruneLegacyCache
  !ifdef WB_MANUAL_SETUP
    ClearErrors
    ExecWait '"$PLUGINSDIR\workbench-guard.exe" prune-legacy-cache' $R7
    ${If} ${Errors}
      DetailPrint "未能检查旧版安装包缓存，已跳过。"
    ${ElseIf} $R7 != 0
      DetailPrint "旧版安装包缓存无法确认或正在使用，已保留（$R7）。"
    ${EndIf}
    ClearErrors
  !endif
!macroend

!macro customInstall
  ${If} $wbRecoveredDesktop == 1
    StrCpy $wbDesktop 1
  ${EndIf}
  ClearErrors
  WriteRegStr HKCU "${INSTALL_REGISTRY_KEY}" "WorkbenchDesktopLink" "$wbDesktop"
  WriteRegStr HKCU "${INSTALL_REGISTRY_KEY}" "WorkbenchFileSet" "${WB_FILES}"
  IfErrors 0 +2
  Goto wbSaveError
  Goto wbSaved
  wbSaveError:
  !insertmacro wbRefuse "无法保存安装记录，请检查当前用户的写入权限。"
  wbSaved:
  !insertmacro wbPruneLegacyCache
!macroend

!macro customUnInstall
  ; Stock cleanup deletes by name alone, even when no desktop link was created.
  !define /ifndef DO_NOT_CREATE_DESKTOP_SHORTCUT
  !define /ifndef DO_NOT_CREATE_START_MENU_SHORTCUT
  ; Recheck the final path after the uninstaller resolves its registry mode.
  !insertmacro wbCheck uninstall
  ReadRegStr $0 HKCU "${INSTALL_REGISTRY_KEY}" "WorkbenchFileSet"
  ${If} $0 != "${WB_FILES}"
    !insertmacro wbRefuse "卸载程序与已安装的版本不匹配，请从 Windows 已安装的应用中卸载。"
  ${EndIf}
!macroend

!macro wbVisitLink link phase
  ${If} ${FileExists} "${link}"
    !insertmacro wbCheckLink "${link}" inspect-removal
    ${If} $R7 == 0
      !if "${phase}" == "remove"
        WinShell::UninstShortcut "${link}"
        ClearErrors
        Delete "${link}"
        IfErrors wbLinkBlocked
      !endif
    ${ElseIf} $R7 == 12
      DetailPrint "已保留无法确认归属的同名快捷方式。"
    ${Else}
      Goto wbLinkBlocked
    ${EndIf}
  ${EndIf}
!macroend

!macro wbVisitLinks phase
  ${If} $R5 == "1"
    !insertmacro wbVisitLink "$oldDesktopLink" ${phase}
  ${EndIf}
  !insertmacro wbVisitLink "$oldStartMenuLink" ${phase}
!macroend

!macro customRemoveFiles
  ; Stock atomicRMDir moves files to TEMP, which need not be on the install drive.
  ; Never use recursive removal or wildcards, even after the ownership check.
  SetOutPath $TEMP
  ; Check both before deleting either. A blocked link must leave a working uninstaller.
  ${IfNot} ${isKeepShortcuts}
    ReadRegStr $R5 HKCU "${INSTALL_REGISTRY_KEY}" "WorkbenchDesktopLink"
    !insertmacro wbVisitLinks check
    !insertmacro wbVisitLinks remove
  ${EndIf}
  !insertmacro wbProgress "正在移除程序文件，稿件和设置会保留在本机…"
  ClearErrors
  !insertmacro wbRemoveKnownFiles
  IfErrors wbRemoveError
  Delete "$INSTDIR\${UNINSTALL_FILENAME}"
  RMDir "$INSTDIR"
  IfErrors wbRemoveError
  ${IfNot} ${isUpdated}
    !insertmacro wbPruneLegacyCache
    DeleteRegValue HKCU "${WB_RUN_KEY}" "WechatNotionWorkbench"
    DeleteRegValue HKCU "Software\Microsoft\Windows\CurrentVersion\Explorer\StartupApproved\Run" "WechatNotionWorkbench"
  ${EndIf}
  Goto wbRemoveDone
  wbLinkBlocked:
    !insertmacro wbRefuse "快捷方式被占用或无法移除。请检查桌面与开始菜单快捷方式，解除占用或只读后重试。程序文件尚未移除。"
  wbRemoveError:
    !insertmacro wbRefuse "部分程序文件无法移除，请关闭占用程序后重试。工作台数据未删除。"
  wbRemoveDone:
    ClearErrors
!macroend

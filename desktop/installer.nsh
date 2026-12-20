; Product installer only. Keep the original per-user folder name, AppID and HKCU keys.
!include "${PROJECT_DIR}\workbench-files.nsh"
!undef APP_FILENAME
!define APP_FILENAME "wechat-notion-workbench"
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
!macroend

!macro customUnInit
  !insertmacro wbCurrentUserOnly
!macroend

!macro customInstallMode
  StrCpy $isForceCurrentInstall "1"
!macroend

!macro customWelcomePage
  !define MUI_WELCOMEPAGE_TITLE "安装公众号写作工作台"
  !define MUI_WELCOMEPAGE_TEXT "版本 ${VERSION} · Windows x64$\r$\n$\r$\n只为当前 Windows 用户安装。首次安装可以选择文件夹，升级沿用原位置。$\r$\n$\r$\n请先保存稿件并从托盘退出工作台。升级前建议备份本机数据。"
  !insertmacro MUI_PAGE_WELCOME
!macroend

!macro customUnWelcomePage
  !define MUI_UNWELCOMEPAGE_TITLE "卸载公众号写作工作台"
  !define MUI_UNWELCOMEPAGE_TEXT "卸载会移除程序、快捷方式和登录启动项。$\r$\n$\r$\n稿件、图片、加密凭据和桌面偏好仍保存在此 Windows 账户下。$\r$\n$\r$\n请先保存稿件并完全退出工作台。"
  !insertmacro MUI_UNPAGE_WELCOME
!macroend

; Stock assisted mode accepts any path containing the product name. Use a
; dedicated leaf instead. Existing installations never offer relocation.
!macro customPageAfterChangeDir
  Var wbFolder
  Var wbInput
  Page custom wbChoose wbLeave

  Function wbChoose
    !insertmacro MUI_HEADER_TEXT "安装位置" "为当前用户安装 · 不需要管理员权限"
    nsDialogs::Create 1018
    Pop $0
    ${If} $0 == error
      !insertmacro wbRefuse "无法打开安装向导，安装未开始。"
    ${EndIf}
    ReadRegStr $wbFolder HKCU "${INSTALL_REGISTRY_KEY}" "InstallLocation"
    ${If} $wbFolder != ""
      ${NSD_CreateLabel} 0 4u 100% 18u "将在原位置升级，保留你的稿件和设置："
      Pop $0
      ${NSD_CreateLabel} 0 28u 100% 48u "$wbFolder"
      Pop $0
    ${Else}
      ${NSD_CreateLabel} 0 4u 100% 18u "程序将安装到以下专用文件夹："
      Pop $0
      ${NSD_CreateDirRequest} 0 26u 77% 14u "$INSTDIR"
      Pop $wbInput
      ${NSD_CreateBrowseButton} 79% 25u 21% 16u "浏览…"
      Pop $0
      ${NSD_OnClick} $0 wbBrowse
      ${NSD_CreateLabel} 0 52u 100% 34u "可选择本机其他磁盘。系统会自动附加 wechat-notion-workbench 子目录。请勿在安装目录内存放个人文件。"
      Pop $0
    ${EndIf}
    ${NSD_CreateLabel} 0 99u 100% 36u "稿件和凭据独立保存在：$\r$\n$LOCALAPPDATA\WechatNotionWorkbench\data"
    Pop $0
    nsDialogs::Show
  FunctionEnd

  Function wbBrowse
    Pop $0
    ${NSD_GetText} $wbInput $0
    nsDialogs::SelectFolderDialog "选择安装位置" "$0"
    Pop $0
    ${If} $0 != "error"
      ${GetFileName} "$0" $1
      ${If} $1 != "${APP_FILENAME}"
        ${GetRoot} "$0" $1
        ${If} "$1\" == "$0"
          StrCpy $0 "$1"
        ${EndIf}
        StrCpy $0 "$0\${APP_FILENAME}"
      ${EndIf}
      ${NSD_SetText} $wbInput "$0"
    ${EndIf}
  FunctionEnd

  Function wbLeave
    ${If} $wbFolder == ""
      ${NSD_GetText} $wbInput $0
      StrLen $1 $0
      ${If} $1 < 3
        MessageBox MB_ICONEXCLAMATION|MB_OK "请选择有效的本机安装位置。"
        Abort
      ${EndIf}
      StrCpy $1 "$0" 1 -1
      ${If} "$1" == "\"
        StrCpy $0 "$0" -1
      ${EndIf}
      ${GetFileName} "$0" $1
      ${If} $1 != "${APP_FILENAME}"
        StrCpy $0 "$0\${APP_FILENAME}"
      ${EndIf}
      StrCpy $INSTDIR "$0"
    ${EndIf}
  FunctionEnd
!macroend

; This replaces electron-builder's process-killing default for BOTH setup and
; uninstall. It runs before uninstallOldVersion, including /S and --updated.
!macro wbCheck action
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
    !insertmacro wbRefuse "位置不可用。请选择本机可写的短路径和空的专属目录，不要使用系统目录、网络盘或目录链接。"
  ${ElseIf} $R7 == 12
    !insertmacro wbRefuse "安装目录与原始记录不符。请检查原位置，移走自行放入的文件并还原缺失的程序文件。未删除任何文件。"
  ${ElseIf} $R7 == 14
    !insertmacro wbRefuse "本机已有更高版本，已阻止降级。"
  ${ElseIf} $R7 == 15
    !insertmacro wbRefuse "安装位置或临时目录可用空间不足。请在对应磁盘预留至少 1.6 GB 后重试。"
  ${ElseIf} $R7 != 0
    wbCheckError:
    !insertmacro wbRefuse "未能确认目录或程序状态，操作已停止。请先完全退出工作台，再检查安装位置。"
  ${EndIf}
  ClearErrors
!macroend

!macro customCheckAppRunning
  !ifdef BUILD_UNINSTALLER
    !insertmacro wbCheck uninstall
  !else
    SetOutPath $TEMP
    !insertmacro wbCheck install
  !endif
!macroend

!macro customUnInstallCheck
  IfErrors wbUninstallFailed
  ${If} $R0 != 0
    wbUninstallFailed:
    !insertmacro wbRefuse "旧版本未能安全卸载，已停止本次安装。"
  ${EndIf}
!macroend

!macro customInstall
  ClearErrors
  WriteRegStr HKCU "${INSTALL_REGISTRY_KEY}" "WorkbenchFileSet" "${WB_FILES}"
  IfErrors 0 +2
  Goto wbSaveError
  Goto wbSaved
  wbSaveError:
  !insertmacro wbRefuse "无法保存安装记录，请检查当前用户的写入权限。"
  wbSaved:
!macroend

!macro customUnInstall
  ; Recheck the final path after the uninstaller resolves its registry mode.
  !insertmacro wbCheck uninstall
  ReadRegStr $0 HKCU "${INSTALL_REGISTRY_KEY}" "WorkbenchFileSet"
  ${If} $0 != "${WB_FILES}"
    !insertmacro wbRefuse "卸载程序与已安装的版本不匹配，请从 Windows 已安装的应用中卸载。"
  ${EndIf}
!macroend

!macro customRemoveFiles
  ; Stock atomicRMDir moves files to TEMP, which need not be on the install drive.
  ; Never use recursive removal or wildcards, even after the ownership check.
  SetOutPath $TEMP
  ClearErrors
  !insertmacro wbRemoveKnownFiles
  IfErrors wbRemoveError
  Delete "$INSTDIR\${UNINSTALL_FILENAME}"
  RMDir "$INSTDIR"
  IfErrors wbRemoveError
  ${IfNot} ${isUpdated}
    DeleteRegValue HKCU "${WB_RUN_KEY}" "WechatNotionWorkbench"
    DeleteRegValue HKCU "Software\Microsoft\Windows\CurrentVersion\Explorer\StartupApproved\Run" "WechatNotionWorkbench"
  ${EndIf}
  Goto wbRemoveDone
  wbRemoveError:
    !insertmacro wbRefuse "部分程序文件无法移除，请关闭占用程序后重试。工作台数据未删除。"
  wbRemoveDone:
    ClearErrors
!macroend

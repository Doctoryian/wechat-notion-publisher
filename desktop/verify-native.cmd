@echo off
setlocal EnableExtensions DisableDelayedExpansion
if /I not "%USERNAME%"=="WDAGUtilityAccount" exit /b 42
set "ev=C:\WorkbenchPocResults"
if not exist "%ev%\." exit /b 43
>"%ev%\guest-platform.txt" echo guest=WDAGUtilityAccount
ver >>"%ev%\guest-platform.txt"

where.exe node.exe >nul 2>&1
if not errorlevel 1 goto :node_present
>>"%ev%\guest-platform.txt" echo nodeOnPathBeforeInstall=false
route.exe print -4 >"%ev%\route-v4.txt"
route.exe print -6 >"%ev%\route-v6.txt"
findstr.exe /R /C:"^[ ]*0\.0\.0\.0[ ]*0\.0\.0\.0[ ]" "%ev%\route-v4.txt" >nul
if not errorlevel 1 goto :not_offline
findstr.exe /L /C:"::/0" "%ev%\route-v6.txt" >nul
if not errorlevel 1 goto :not_offline
>>"%ev%\guest-platform.txt" echo defaultRoutes=0

set "setup="
for %%I in ("C:\WorkbenchPocInput\WechatNotionWorkbenchCredentialsPreview-*-x64-Setup.exe") do (
  if defined setup goto :setup_failed
  if exist "%%~fI" set "setup=%%~fI"
)
if not defined setup goto :setup_failed
start "" /b /wait "%setup%" /S
if not "%errorlevel%"=="0" goto :setup_failed
>>"%ev%\guest-platform.txt" echo nsisInstallExit=0
set "workbench="
for /f "delims=" %%I in ('where.exe /R "%LOCALAPPDATA%\Programs" WechatNotionWorkbenchCredentialsPreview.exe 2^>nul') do if not defined workbench set "workbench=%%I"
if not defined workbench goto :missing_app
where.exe node.exe >nul 2>&1
if not errorlevel 1 goto :node_present
>>"%ev%\guest-platform.txt" echo nodeOnPathAfterInstall=false
for %%I in ("%workbench%") do set "installDir=%%~dpI"
certutil.exe -hashfile "%installDir%resources\app.asar" SHA256 >"%ev%\app-asar.hash.txt"
if errorlevel 1 goto :hash_failed
certutil.exe -hashfile "%installDir%resources\node\node.exe" SHA256 >"%ev%\runtime.hash.txt"
if errorlevel 1 goto :hash_failed

set "run=credential-offline-%RANDOM%-%RANDOM%"
start "" /b /wait "%workbench%" "--poc-smoke-result=%ev%\first-launch.json" "--poc-smoke-run=%run%" >"%ev%\first-launch.log" 2>&1
if not "%errorlevel%"=="0" goto :smoke_first_failed
if not exist "%ev%\first-launch.json" goto :smoke_first_failed
>>"%ev%\guest-platform.txt" echo firstDesktopExit=0
start "" /b /wait "%workbench%" "--poc-smoke-result=%ev%\reopened.json" "--poc-smoke-run=%run%" --poc-smoke-reopen >"%ev%\reopened.log" 2>&1
if not "%errorlevel%"=="0" goto :smoke_reopen_failed
if not exist "%ev%\reopened.json" goto :smoke_reopen_failed
>>"%ev%\guest-platform.txt" echo reopenedDesktopExit=0
findstr.exe /L /C:"desktop-credential-probe-" "%ev%\first-launch.log" "%ev%\reopened.log" "%ev%\first-launch.json" "%ev%\reopened.json" >nul
if not errorlevel 1 goto :leak
>>"%ev%\guest-platform.txt" echo syntheticKeyInCapturedLogs=false
>"%ev%\installed-native.result.txt" echo PASS
exit /b 0

:node_present
>"%ev%\installed-native.result.txt" echo FAIL: unexpected Node command on PATH
exit /b 1
:not_offline
>"%ev%\installed-native.result.txt" echo FAIL: a default network route exists
exit /b 1
:setup_failed
>"%ev%\installed-native.result.txt" echo FAIL: NSIS returned nonzero
exit /b 1
:missing_app
>"%ev%\installed-native.result.txt" echo FAIL: installed desktop executable missing
exit /b 1
:hash_failed
>"%ev%\installed-native.result.txt" echo FAIL: installed file could not be hashed
exit /b 1
:smoke_first_failed
>"%ev%\installed-native.result.txt" echo FAIL: initial desktop verification failed
exit /b 1
:smoke_reopen_failed
>"%ev%\installed-native.result.txt" echo FAIL: reopened desktop verification failed
exit /b 1
:leak
>"%ev%\installed-native.result.txt" echo FAIL: synthetic Key marker in captured logs
exit /b 1


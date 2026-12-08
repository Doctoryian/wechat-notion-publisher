@echo off
setlocal EnableExtensions DisableDelayedExpansion
if /I not "%USERNAME%"=="WDAGUtilityAccount" exit /b 41
set "ev=C:\R1Build\results"
if not exist "%ev%\." exit /b 42
where.exe node.exe >nul 2>&1
if not errorlevel 1 exit /b 43
route.exe print -4 >"%ev%\route-v4.txt"
route.exe print -6 >"%ev%\route-v6.txt"
findstr.exe /R /C:"^[ ]*0\.0\.0\.0[ ]*0\.0\.0\.0[ ]" "%ev%\route-v4.txt" >nul
if not errorlevel 1 exit /b 44
findstr.exe /L /C:"::/0" "%ev%\route-v6.txt" >nul
if not errorlevel 1 exit /b 45
>"%ev%\guest-platform.txt" echo nodeOnPath=false
>>"%ev%\guest-platform.txt" echo defaultRoutes=0
set "WX_R1_SANDBOX_OFFLINE=1"
set "suite="
if /I "%~1"=="R2" set "suite=--r2"
C:\R1Build\payload\node\node.exe C:\R1Build\shell\r1-guest.cjs %suite% >"%ev%\runner.log" 2>&1
>"%ev%\exit.txt" echo %errorlevel%


@echo off
setlocal
cd /d "%~dp0"
where node >nul 2>nul
if errorlevel 1 (
    echo [ERROR] Node.js 22+ is required. Please install Node.js 22+ and retry.
    if /I not "%~1"=="--check-only" pause
    exit /b 1
)
node ".\scripts\launch.mjs" %*
set EXIT_CODE=%ERRORLEVEL%
if not "%EXIT_CODE%"=="0" (
    if /I not "%~1"=="--check-only" pause
)
exit /b %EXIT_CODE%

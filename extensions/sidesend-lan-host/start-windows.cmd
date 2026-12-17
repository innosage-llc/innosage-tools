@echo off
setlocal
cd /d "%~dp0" || exit /b 1
where node.exe >nul 2>nul
if errorlevel 1 (
  echo Node.js 22+ required. Install from https://nodejs.org/download and launch again.
  pause
  exit /b 1
)
node.exe sidesend.mjs
set "STATUS=%ERRORLEVEL%"
if not "%STATUS%"=="0" pause
exit /b %STATUS%

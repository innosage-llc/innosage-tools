@echo off
setlocal
rem This file is the complete SideSend LAN host; no assets are fetched on launch.
set "NODE_EXE=%ProgramFiles%\nodejs\node.exe"
if not exist "%NODE_EXE%" set "NODE_EXE=%ProgramFiles(x86)%\nodejs\node.exe"
if not exist "%NODE_EXE%" (
  echo Node.js 22+ required. Install from https://nodejs.org/download and double-click this launcher again.
  timeout /t 15 /nobreak >nul 2>&1
  exit /b 1
)
"%NODE_EXE%" --input-type=module -e "import{readFileSync}from'node:fs';const s=readFileSync(process.argv[1],'utf8').replaceAll('\r\n','\n');const k='\n::SIDESEND_JAVASCRIPT\n';const p=s.indexOf(k);if(p<0)throw Error('Invalid SideSend launch file');await import('data:text/javascript;base64,'+Buffer.from(s.slice(p+k.length)).toString('base64'));" "%~f0"
set "STATUS=%ERRORLEVEL%"
if not "%STATUS%"=="0" timeout /t 15 /nobreak >nul 2>&1
exit /b %STATUS%

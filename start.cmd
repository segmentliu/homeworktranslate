@echo off
setlocal
cd /d "%~dp0"
set "NODE_EXE=node"
if exist "%~dp0..\.tools\node\node.exe" set "NODE_EXE=%~dp0..\.tools\node\node.exe"
if "%PORT%"=="" set "PORT=3123"
echo.
echo   Starting Grade 1 Task Sheet...
echo   Open in browser: http://localhost:%PORT%
echo   Press Ctrl+C to stop.
echo.
"%NODE_EXE%" server\index.js
pause

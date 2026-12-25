@echo off
setlocal
cd /d "%~dp0"
set "PY_EXE=python"
if exist "%~dp0.tools\python\python.exe" set "PY_EXE=%~dp0.tools\python\python.exe"
if "%PORT%"=="" set "PORT=3123"
echo.
echo   Starting Grade 1 Task Sheet...
echo   Open in browser: http://localhost:%PORT%
echo   Press Ctrl+C to stop.
echo.
"%PY_EXE%" server\__main__.py
pause

@echo off
setlocal
cd /d "%~dp0"

rem Prefer the bundled portable Node.js, fall back to a global install.
set "PATH=%~dp0tools\node;%PATH%"

where node >nul 2>nul
if errorlevel 1 (
  echo.
  echo   Node.js was not found.
  echo   Expected the portable runtime at tools\node\node.exe
  echo   or Node.js installed globally.
  echo.
  pause
  exit /b 1
)

set "OPEN_BROWSER=1"
node server.js

echo.
echo   Server stopped.
pause

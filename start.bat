@echo off
rem clio: double-click to start. Local only, opens the browser when ready.
rem Close this window (or Ctrl+C) to stop the server.
cd /d "%~dp0"
where node >nul 2>nul
if errorlevel 1 (
  echo Node 20 or newer was not found. Install it from https://nodejs.org/ and try again.
  pause
  exit /b 1
)
node src/server.mjs --open %*
pause

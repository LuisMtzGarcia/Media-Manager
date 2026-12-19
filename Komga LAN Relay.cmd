@echo off
setlocal
cd /d "%~dp0"
set "BUNDLED_NODE=%~dp0.tools\node-v24.24.0-win-x64\node.exe"
if not exist "%BUNDLED_NODE%" (
  echo Bundled Node.js was not found at .tools\node-v24.24.0-win-x64\node.exe.
  echo Run scripts\bootstrap.ps1 first; no system Node fallback is used.
  pause
  exit /b 1
)
if not exist "%~dp0scripts\komga-relay.mjs" (
  echo Relay script scripts\komga-relay.mjs was not found.
  pause
  exit /b 1
)
echo Optional Komga LAN relay. This does not start Komga, open a firewall port or change router settings.
echo Listen: 192.168.1.108:25601 only. IPv4 peers: 192.168.1.0/24 only. Target: 127.0.0.1:25601.
echo Keep this window open while the iPad uses Komga.
echo Press Ctrl+C in this window to stop the relay.
echo.
"%BUNDLED_NODE%" "%~dp0scripts\komga-relay.mjs"
if errorlevel 1 (
  echo Komga LAN relay failed or stopped with an error. Review the message above.
  pause
  exit /b 1
)

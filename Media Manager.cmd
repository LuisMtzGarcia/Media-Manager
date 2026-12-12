@echo off
setlocal
cd /d "%~dp0"
pwsh.exe -NoLogo -NoProfile -File "%~dp0mm.ps1"
if errorlevel 1 (
  echo If services are offline run scripts\start.ps1 from PowerShell 7.
  pause
)

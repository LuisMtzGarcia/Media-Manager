@echo off
setlocal
cd /d "%~dp0"
if exist "%~dp0.tools\pwsh\pwsh.exe" set "PATH=%~dp0.tools\pwsh;%PATH%"
where pwsh.exe >nul 2>nul
if errorlevel 1 (
  echo PowerShell 7 was not found. Install pwsh or place it in .tools\pwsh, then try again.
  pause
  exit /b 1
)
pwsh.exe -NoLogo -NoProfile -File "%~dp0scripts\telegram.ps1"
if errorlevel 1 (
  echo Telegram launcher exited with an error. Review the message above.
  pause
  exit /b 1
)

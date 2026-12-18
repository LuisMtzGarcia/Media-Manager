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
pwsh.exe -NoLogo -NoProfile -File "%~dp0scripts\volume.ps1"
if errorlevel 1 (
  echo Volume verification failed. Connect the verified ExtHDD and retry; services were not started.
  pause
  exit /b 1
)
pwsh.exe -NoLogo -NoProfile -File "%~dp0scripts\start.ps1"
if errorlevel 1 (
  echo Private service startup failed. Review the error above, then run scripts\start.ps1 from PowerShell 7.
  pause
  exit /b 1
)
pwsh.exe -NoLogo -NoProfile -File "%~dp0mm.ps1" chat
if errorlevel 1 (
  echo Media Manager chat failed. Review the error above.
  pause
  exit /b 1
)

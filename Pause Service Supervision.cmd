@echo off
setlocal
cd /d "%~dp0"
set "PWSH=%~dp0.tools\pwsh\pwsh.exe"
if not exist "%PWSH%" set "PWSH=pwsh.exe"
"%PWSH%" -NoLogo -NoProfile -NonInteractive -ExecutionPolicy Bypass -File "%~dp0scripts\service-supervisor.ps1" -Pause -DeploymentRoot "%~dp0." -PauseReason "paused by owner"
if errorlevel 1 (
  echo Service supervision pause failed. Review the message above.
  pause
  exit /b 1
)
echo Service supervision is paused. Double-click "Resume Service Supervision.cmd" to resume.
pause

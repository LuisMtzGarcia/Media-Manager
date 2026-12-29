@echo off
setlocal
cd /d "%~dp0"
set "PWSH=%~dp0.tools\pwsh\pwsh.exe"
if not exist "%PWSH%" set "PWSH=pwsh.exe"
"%PWSH%" -NoLogo -NoProfile -NonInteractive -ExecutionPolicy Bypass -File "%~dp0scripts\service-supervisor.ps1" -Resume -DeploymentRoot "%~dp0."
if errorlevel 1 (
  echo Service supervision resume failed. Review the message above.
  pause
  exit /b 1
)
echo Service supervision is resumed. The next scheduled cycle will check services again.
pause

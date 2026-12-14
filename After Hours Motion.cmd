@echo off
setlocal
cd /d "%~dp0"
pwsh.exe -NoProfile -NonInteractive -File ".\scripts\open-guide.ps1" -Motion
if errorlevel 1 pause

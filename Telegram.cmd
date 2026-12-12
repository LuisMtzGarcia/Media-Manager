@echo off
setlocal
cd /d "%~dp0"
pwsh.exe -NoLogo -NoProfile -File "%~dp0scripts\telegram.ps1"
if errorlevel 1 pause

@echo off
setlocal
powershell.exe -NoLogo -NoProfile -ExecutionPolicy RemoteSigned -File "%~dp0preview.ps1" -Demo
if errorlevel 1 pause

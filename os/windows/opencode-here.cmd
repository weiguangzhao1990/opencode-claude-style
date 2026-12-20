@echo off
setlocal

set "OPENCODE_LAUNCH_TARGET=%~1"
if "%OPENCODE_LAUNCH_TARGET%"=="" set "OPENCODE_LAUNCH_TARGET=%CD%"

powershell -NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File "%~dp0open-opencode.ps1"
exit /b %ERRORLEVEL%

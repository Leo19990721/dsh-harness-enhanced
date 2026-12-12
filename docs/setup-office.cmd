@echo off
setlocal DisableDelayedExpansion
chcp 65001 >nul
rem A parent PowerShell 7 session can leave incompatible modules ahead of Windows PowerShell.
set "PSModulePath=%SystemRoot%\System32\WindowsPowerShell\v1.0\Modules"
"%SystemRoot%\System32\WindowsPowerShell\v1.0\powershell.exe" -NoProfile -ExecutionPolicy Bypass -File "%~dp0setup-office.ps1"
set "result=%errorlevel%"
echo.
pause
exit /b %result%

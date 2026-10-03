@echo off
setlocal
powershell.exe -NoLogo -NoProfile -ExecutionPolicy Bypass -File "%~dp0deploy-update.ps1" %*
set "DEPLOY_EXIT=%ERRORLEVEL%"
echo.
if not "%DEPLOY_EXIT%"=="0" echo Deployment failed, was cancelled, or rolled back. Read the PowerShell message above.
pause
exit /b %DEPLOY_EXIT%

@echo off
cd /d "%~dp0"
powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0scripts\start-workspace.ps1" -SitePreview
if errorlevel 1 pause

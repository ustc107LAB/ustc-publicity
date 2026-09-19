@echo off
setlocal
cd /d "%~dp0"

where node >nul 2>nul
if errorlevel 1 (
  echo Node.js was not found. Install Node.js 24 or newer, then try again.
  pause
  exit /b 1
)
for /f "delims=" %%V in ('node -p "process.versions.node.split('.')[0]"') do set "nodeMajor=%%V"
if not defined nodeMajor (
  echo The Node.js version could not be detected. Reinstall Node.js 24 or newer.
  pause
  exit /b 1
)
if %nodeMajor% LSS 24 (
  echo Node.js 24 or newer is required. Current major version: %nodeMajor%.
  pause
  exit /b 1
)

where npm >nul 2>nul
if errorlevel 1 (
  echo npm was not found. Reinstall Node.js with npm, then try again.
  pause
  exit /b 1
)

node -e "const lock=require('./package-lock.json');const installed=require('./node_modules/officeparser/package.json');process.exit(installed.version===lock.packages['node_modules/officeparser'].version?0:1)" >nul 2>nul
if errorlevel 1 (
  echo Installing required components for the first run...
  call npm ci --no-audit --no-fund
  if errorlevel 1 (
    echo Installation failed. Check the network connection and try again.
    pause
    exit /b 1
  )
)

node server/web.mjs --demo
set "exitCode=%errorlevel%"
if not "%exitCode%"=="0" echo The demo stopped with exit code %exitCode%.
pause
exit /b %exitCode%

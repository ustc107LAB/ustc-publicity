param(
  [string]$DesktopDirectory = ([Environment]::GetFolderPath('Desktop')),
  [string]$ProjectPath = (Join-Path $PSScriptRoot '..')
)
$ErrorActionPreference = 'Stop'
$ProjectPath = [IO.Path]::GetFullPath($ProjectPath)
if (-not (Test-Path -LiteralPath (Join-Path $ProjectPath 'scripts\start-workspace.ps1'))) { throw 'Shared launcher not found.' }
New-Item -ItemType Directory -Path $DesktopDirectory -Force | Out-Null
foreach ($mode in @('demo','web')) {
  $demoArgument = if ($mode -eq 'demo') { '-Demo' } else { '' }
  $quotedProject = $ProjectPath.Replace("'","''")
  $wrapper = 'param([switch]$NoBrowser,[switch]$ValidateOnly)' + "`r`n" +
    '$ErrorActionPreference = ''Stop''' + "`r`n" +
    "`$projectPath = '$quotedProject'" + "`r`n" +
    "& (Join-Path `$projectPath 'scripts\start-workspace.ps1') $demoArgument -NoBrowser:`$NoBrowser -ValidateOnly:`$ValidateOnly" + "`r`n" +
    'exit $LASTEXITCODE' + "`r`n"
  # PowerShell 5.1 requires a BOM to read embedded Chinese project paths as UTF-8.
  [IO.File]::WriteAllText((Join-Path $DesktopDirectory "run-publicity-$mode.ps1"),$wrapper,[Text.UTF8Encoding]::new($true))
  $batch = '@echo off' + "`r`nsetlocal`r`n" +
    ('powershell.exe -NoLogo -NoProfile -ExecutionPolicy Bypass -File "%~dp0run-publicity-' + $mode + '.ps1" %*') + "`r`nif errorlevel 1 pause`r`n"
  [IO.File]::WriteAllText((Join-Path $DesktopDirectory "start-publicity-$mode.cmd"),$batch,[Text.Encoding]::ASCII)
}
Write-Host "Desktop demo and real-workspace launchers now target: $ProjectPath"

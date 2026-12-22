#Requires -Version 5.1
param(
  # Number of release folders and data snapshots to keep under C:\publicity after a
  # successful deployment. Override with -KeepReleases / -KeepBackups.
  [ValidateRange(2,1000)][int]$KeepReleases = 3,
  [ValidateRange(1,1000)][int]$KeepBackups = 5,
  [switch]$PruneOld
)
$ErrorActionPreference = 'Stop'

# Request elevation when launched by double-clicking the companion CMD file.
$identity = [Security.Principal.WindowsIdentity]::GetCurrent()
$principal = New-Object Security.Principal.WindowsPrincipal($identity)
if (-not $principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) {
  $quotedPath = '"' + $PSCommandPath.Replace('"', '\"') + '"'
  $arguments = "-NoProfile -ExecutionPolicy Bypass -File $quotedPath -KeepReleases $KeepReleases -KeepBackups $KeepBackups"
  if ($PruneOld) { $arguments += ' -PruneOld' }
  # The elevated console is interactive: the operator must see the deployment prompts.
  $elevated = Start-Process -FilePath 'powershell.exe' -Verb RunAs -ArgumentList $arguments -WindowStyle Normal -Wait -PassThru
  exit $elevated.ExitCode
}

$taskName = 'USTC-Publicity-Workspace'
$releaseParent = 'C:\publicity\releases'
$backupParent = 'C:\publicity\backups'
$scriptDirectory = Split-Path -Parent $PSCommandPath
$oldAction = $null
$stopRequested = $false
$newActionApplied = $false
$backupPath = $null
$healthProbePath = $null

function Read-EnvValue {
  param([string]$Content, [string]$Name)
  $pattern = '(?m)^' + [regex]::Escape($Name) + '=(.*)$'
  $matches = [regex]::Matches($Content, $pattern)
  if ($matches.Count -ne 1) { throw "Expected exactly one $Name entry in the live .env file." }
  return $matches[0].Groups[1].Value.Trim().Trim('"').Trim("'")
}

function Read-OptionalEnvValue {
  param([string]$Content, [string]$Name)
  $pattern = '(?m)^' + [regex]::Escape($Name) + '=(.*)$'
  $matches = [regex]::Matches($Content, $pattern)
  if ($matches.Count -gt 1) { throw "Expected no more than one $Name entry in the live .env file." }
  if ($matches.Count -eq 0) { return '' }
  return $matches[0].Groups[1].Value.Trim().Trim('"').Trim("'")
}

function Get-TreeMetrics {
  param([string]$Path)
  $files = @(Get-ChildItem -LiteralPath $Path -File -Recurse -Force)
  $bytes = ($files | Measure-Object -Property Length -Sum).Sum
  if ($null -eq $bytes) { $bytes = 0 }
  return [pscustomobject]@{ Count = $files.Count; Bytes = [long]$bytes }
}

function Wait-ForHealth {
  param([int]$Port, [int]$TimeoutSeconds = 60)
  $uri = "http://127.0.0.1:$Port/health"
  $deadline = (Get-Date).AddSeconds($TimeoutSeconds)
  do {
    try {
      $task = Get-ScheduledTask -TaskName $taskName
      if ($task.State -eq 'Running') {
        $runningRoot = @($task.Actions)[0].WorkingDirectory
        $runningEnv = Join-Path $runningRoot '.env'
        & $nodePath $healthProbePath $uri $runningEnv *> $null
        if ($LASTEXITCODE -eq 0) { return $true }
      }
    } catch { }
    Start-Sleep -Seconds 2
  } while ((Get-Date) -lt $deadline)
  return $false
}

# Every release folder holds a complete node_modules tree and every snapshot holds a full
# copy of the database and uploads, so without pruning these parents grow until the disk
# fills. Directories newer than the retention count are removed after a successful
# deployment; the release that is currently serving traffic is always excluded.
function Remove-OldDirectories {
  param([string]$Parent, [int]$Keep, [string[]]$Exclude = @())
  if ($Keep -lt 1 -or -not (Test-Path -LiteralPath $Parent)) { return 0 }
  $parentPath = [IO.Path]::GetFullPath($Parent).TrimEnd('\')
  if ($parentPath -notin @('C:\publicity\releases','C:\publicity\backups') -or
      ((Get-Item -LiteralPath $parentPath).Attributes -band [IO.FileAttributes]::ReparsePoint)) {
    throw 'Refusing to prune an unexpected or linked parent directory.'
  }
  $removed = 0
  $candidates = Get-ChildItem -LiteralPath $Parent -Directory -Force |
    Sort-Object LastWriteTime -Descending |
    Select-Object -Skip $Keep
  foreach ($entry in $candidates) {
    $targetPath = [IO.Path]::GetFullPath($entry.FullName).TrimEnd('\')
    if (-not $targetPath.StartsWith($parentPath+'\',[StringComparison]::OrdinalIgnoreCase)) { throw 'Prune target escapes its parent.' }
    if ($Exclude | Where-Object { $_ -and [IO.Path]::GetFullPath($_).TrimEnd('\') -eq $targetPath }) { continue }
    try {
      # Never recurse into a junction or symlink, including links inside old releases.
      $directories = New-Object 'System.Collections.Generic.Stack[System.IO.DirectoryInfo]'
      $directories.Push($entry)
      $linked = $false
      while ($directories.Count -and -not $linked) {
        $directory = $directories.Pop()
        if ($directory.Attributes -band [IO.FileAttributes]::ReparsePoint) { $linked=$true; break }
        foreach ($child in $directory.EnumerateFileSystemInfos()) {
          if ($child.Attributes -band [IO.FileAttributes]::ReparsePoint) { $linked=$true; break }
          if ($child -is [IO.DirectoryInfo]) { $directories.Push($child) }
        }
      }
      if ($linked) { Write-Warning "Skipping linked release/snapshot: $targetPath"; continue }
      Remove-Item -LiteralPath $targetPath -Recurse -Force
      $removed++
      Write-Host "  pruned $($entry.FullName)"
    } catch {
      Write-Warning "Could not prune $($entry.FullName): $($_.Exception.Message)"
    }
  }
  return $removed
}

function Show-Usage {
  param([string]$Path, [string]$Label)
  if (-not (Test-Path -LiteralPath $Path)) { return }
  $metrics = Get-TreeMetrics -Path $Path
  $megabytes = [math]::Round($metrics.Bytes / 1MB, 1)
  Write-Host "  $Label : $($metrics.Count) file(s), $megabytes MB"
}

try {
  Add-Type -AssemblyName System.IO.Compression
  Add-Type -AssemblyName System.IO.Compression.FileSystem

  $task = Get-ScheduledTask -TaskName $taskName -ErrorAction Stop
  $actions = @($task.Actions)
  if ($actions.Count -ne 1) { throw "Expected one action on scheduled task $taskName." }
  $oldAction = $actions[0]
  $oldRoot = [IO.Path]::GetFullPath($oldAction.WorkingDirectory)
  if (-not (Test-Path -LiteralPath $oldRoot -PathType Container)) {
    throw "Current service directory does not exist: $oldRoot"
  }
  if ($oldAction.Arguments -notmatch 'server[\\/]web\.mjs' -or $oldAction.Arguments -match '--demo') {
    throw 'The scheduled task does not appear to run the real server entry point; stopping safely.'
  }

  $nodePath = $oldAction.Execute
  if (-not [IO.Path]::IsPathRooted($nodePath)) {
    $nodeCommand = Get-Command $nodePath -ErrorAction Stop
    $nodePath = $nodeCommand.Source
  }
  if (-not (Test-Path -LiteralPath $nodePath -PathType Leaf)) { throw "Node executable not found: $nodePath" }
  $nodeVersionText = (& $nodePath -v).Trim()
  $nodeVersionMatch = [regex]::Match($nodeVersionText, '^v?(\d+)\.')
  if ($LASTEXITCODE -ne 0 -or -not $nodeVersionMatch.Success) {
    throw 'Unable to determine the Node.js version used by the scheduled task.'
  }
  if ([int]$nodeVersionMatch.Groups[1].Value -lt 24) { throw "Node.js 24 or newer is required; found $nodeVersionText." }

  $liveEnvPath = Join-Path $oldRoot '.env'
  if (-not (Test-Path -LiteralPath $liveEnvPath -PathType Leaf)) { throw "Missing live configuration: $liveEnvPath" }
  $liveEnv = Get-Content -LiteralPath $liveEnvPath -Raw
  foreach ($secretName in @('SETUP_CODE', 'INVITE_CODE', 'ASSISTANT_CREDENTIAL_KEY')) {
    $secretValue = Read-EnvValue -Content $liveEnv -Name $secretName
    if ($secretValue.Length -lt 32) { throw "The existing $secretName is missing or too short; refusing to rotate it." }
  }

  $databaseSetting = Read-EnvValue -Content $liveEnv -Name 'DATABASE_PATH'
  if ([IO.Path]::IsPathRooted($databaseSetting)) {
    $databasePath = [IO.Path]::GetFullPath($databaseSetting)
  } else {
    $databasePath = [IO.Path]::GetFullPath((Join-Path $oldRoot $databaseSetting))
  }
  if (-not (Test-Path -LiteralPath $databasePath -PathType Leaf)) {
    throw "Configured production database does not exist: $databasePath"
  }
  $databaseDirectory = Split-Path -Parent $databasePath
  $uploadsPath = Join-Path $databaseDirectory 'uploads'
  if (-not (Test-Path -LiteralPath $uploadsPath -PathType Container)) {
    throw "Expected uploads directory is missing: $uploadsPath"
  }
  $webPortText = Read-OptionalEnvValue -Content $liveEnv -Name 'WEB_PORT'
  $webPort = 8789
  if ($webPortText) {
    $parsedPort = 0
    if (-not [int]::TryParse($webPortText, [ref]$parsedPort) -or $parsedPort -lt 1 -or $parsedPort -gt 65535) {
      throw "Invalid WEB_PORT value in .env: $webPortText"
    }
    $webPort = $parsedPort
  }

  $zipCandidates = @()
  foreach ($candidate in Get-ChildItem -LiteralPath $scriptDirectory -File -Filter '*.zip') {
    $archive = [IO.Compression.ZipFile]::OpenRead($candidate.FullName)
    try {
      if (@($archive.Entries | Where-Object { $_.FullName -eq 'ustc-publicity/package.json' }).Count -eq 1) {
        $zipCandidates += $candidate
      }
    } finally { $archive.Dispose() }
  }
  if ($zipCandidates.Count -ne 1) {
    throw "Place exactly one source-release ZIP beside this script; found $($zipCandidates.Count). Keep backup ZIPs in another folder."
  }
  $sourceZip = $zipCandidates[0]

  New-Item -ItemType Directory -Path $releaseParent -Force | Out-Null
  $releaseName = 'ustc-publicity-' + (Get-Date -Format 'yyyyMMdd-HHmmss')
  $releasePath = Join-Path $releaseParent $releaseName
  if (Test-Path -LiteralPath $releasePath) { throw "Release directory already exists: $releasePath" }
  New-Item -ItemType Directory -Path $releasePath | Out-Null
  Expand-Archive -LiteralPath $sourceZip.FullName -DestinationPath $releasePath

  $packageFile = Get-ChildItem -LiteralPath $releasePath -Recurse -File -Filter 'package.json' |
    Where-Object { Test-Path -LiteralPath (Join-Path $_.DirectoryName 'package-lock.json') } |
    Select-Object -First 1
  if (-not $packageFile) { throw 'Extracted source has no package.json/package-lock.json pair.' }
  $appRoot = $packageFile.DirectoryName
  $healthProbePath = Join-Path $appRoot 'scripts\check-workspace-health.mjs'
  if (-not (Test-Path -LiteralPath $healthProbePath -PathType Leaf)) { throw 'Extracted source has no workspace health checker.' }
  $packageJson = Get-Content -LiteralPath $packageFile.FullName -Raw | ConvertFrom-Json
  if ($packageJson.engines.node -notmatch '24') { throw 'The extracted package does not declare the expected Node 24 runtime.' }

  $newEnvPath = Join-Path $appRoot '.env'
  Copy-Item -LiteralPath $liveEnvPath -Destination $newEnvPath
  $envLines = [regex]::Split($liveEnv, '\r?\n')
  $databaseLineIndexes = @()
  for ($index = 0; $index -lt $envLines.Length; $index++) {
    if ($envLines[$index] -match '^DATABASE_PATH=') { $databaseLineIndexes += $index }
  }
  if ($databaseLineIndexes.Count -ne 1) { throw 'Expected exactly one DATABASE_PATH entry.' }
  $envLines[$databaseLineIndexes[0]] = "DATABASE_PATH=$databasePath"
  $lineEnding = if ($liveEnv.Contains("`r`n")) { "`r`n" } else { "`n" }
  $newEnv = $envLines -join $lineEnding
  if ($liveEnv.EndsWith("`n") -and -not $newEnv.EndsWith("`n")) { $newEnv += $lineEnding }
  $utf8NoBom = New-Object System.Text.UTF8Encoding($false)
  [IO.File]::WriteAllText($newEnvPath, $newEnv, $utf8NoBom)
  & icacls.exe $newEnvPath /inheritance:r /grant:r 'Administrators:(F)' 'SYSTEM:(F)' | Out-Null
  if ($LASTEXITCODE -ne 0) { throw 'Failed to restrict permissions on the staged .env file.' }

  $npmPath = Join-Path (Split-Path -Parent $nodePath) 'npm.cmd'
  if (-not (Test-Path -LiteralPath $npmPath -PathType Leaf)) {
    $npmCommand = Get-Command npm.cmd -ErrorAction Stop
    $npmPath = $npmCommand.Source
  }

  Push-Location $appRoot
  try {
    foreach ($command in @(
      @{ Name = 'npm ci'; Args = @('ci') },
      @{ Name = 'format check'; Args = @('run', 'format:check') },
      @{ Name = 'source structure check'; Args = @('run', 'check:source') },
      @{ Name = 'test suite'; Args = @('test') }
    )) {
      Write-Host "Running $($command.Name)..."
      $commandArgs = $command.Args
      & $npmPath @commandArgs
      if ($LASTEXITCODE -ne 0) { throw "$($command.Name) failed with exit code $LASTEXITCODE." }
    }
  } finally { Pop-Location }

  $cookieSecure = (Read-OptionalEnvValue -Content $liveEnv -Name 'COOKIE_SECURE') -match '^(?i:true|1|yes)$'
  $trustProxy = (Read-OptionalEnvValue -Content $liveEnv -Name 'TRUST_PROXY') -match '^(?i:true|1|yes)$'
  if (-not ($cookieSecure -and $trustProxy)) {
    Write-Warning 'The live .env does not indicate HTTPS behind a trusted reverse proxy.'
    $httpAcknowledgement = Read-Host 'If you intentionally accept the public-HTTP risk, type PROCEED-OVER-HTTP; otherwise press Enter to stop'
    if ($httpAcknowledgement -cne 'PROCEED-OVER-HTTP') { throw 'Deployment stopped before service downtime because HTTPS is not confirmed.' }
    Write-Warning 'You chose public HTTP. Passwords, session cookies, API traffic, and uploaded files are not encrypted in transit and could be intercepted. Use only if you accept this risk.'
  } else {
    Write-Warning 'The .env indicates HTTPS behind a trusted reverse proxy, but this script cannot verify the public TLS certificate or DNS. Confirm the HTTPS site works before announcing the release.'
  }
  $confirmation = Read-Host 'Type DEPLOY to stop the service, create a data snapshot, and switch to the tested release'
  if ($confirmation -cne 'DEPLOY') { throw 'Deployment cancelled before stopping the current service.' }

  $stopRequested = $true
  Stop-ScheduledTask -TaskName $taskName
  $stopDeadline = (Get-Date).AddSeconds(45)
  do {
    $listeners = @(Get-NetTCPConnection -LocalPort $webPort -State Listen -ErrorAction SilentlyContinue)
    if ($listeners.Count -eq 0) { break }
    Start-Sleep -Seconds 1
  } while ((Get-Date) -lt $stopDeadline)
  if ($listeners.Count -gt 0) { throw "Port $webPort is still listening; data snapshot and cutover were not attempted." }

  New-Item -ItemType Directory -Path $backupParent -Force | Out-Null
  $backupPath = Join-Path $backupParent ('ustc-publicity-before-' + (Get-Date -Format 'yyyyMMdd-HHmmss'))
  if (Test-Path -LiteralPath $backupPath) { throw "Backup directory already exists: $backupPath" }
  New-Item -ItemType Directory -Path $backupPath | Out-Null
  Copy-Item -LiteralPath $databasePath -Destination (Join-Path $backupPath (Split-Path -Leaf $databasePath))
  foreach ($suffix in @('-wal', '-shm', '-journal')) {
    $sidecar = $databasePath + $suffix
    if (Test-Path -LiteralPath $sidecar -PathType Leaf) {
      Copy-Item -LiteralPath $sidecar -Destination (Join-Path $backupPath (Split-Path -Leaf $sidecar))
    }
  }
  $backupUploadsPath = Join-Path $backupPath 'uploads'
  New-Item -ItemType Directory -Path $backupUploadsPath | Out-Null
  Get-ChildItem -LiteralPath $uploadsPath -Force | Copy-Item -Destination $backupUploadsPath -Recurse -Force
  Copy-Item -LiteralPath $liveEnvPath -Destination (Join-Path $backupPath '.env')
  $sourceMetrics = Get-TreeMetrics -Path $uploadsPath
  $backupMetrics = Get-TreeMetrics -Path $backupUploadsPath
  if ($sourceMetrics.Count -ne $backupMetrics.Count -or $sourceMetrics.Bytes -ne $backupMetrics.Bytes) {
    throw 'Upload snapshot verification failed; the service will be restarted on the old release.'
  }
  $backupDatabasePath = Join-Path $backupPath (Split-Path -Leaf $databasePath)
  $integrityCode = "const { DatabaseSync } = require('node:sqlite'); const db = new DatabaseSync(process.argv[1], { readOnly: true }); const result = db.prepare('PRAGMA integrity_check').get().integrity_check; db.close(); console.log(result); if (result !== 'ok') process.exitCode = 1;"
  $integrityOutput = & $nodePath -e $integrityCode $backupDatabasePath
  if ($LASTEXITCODE -ne 0 -or @($integrityOutput)[-1].Trim() -ne 'ok') {
    throw 'Database snapshot integrity check failed; the service will be restarted on the old release.'
  }
  & icacls.exe $backupPath /inheritance:r /grant:r 'Administrators:(OI)(CI)F' 'SYSTEM:(OI)(CI)F' /T | Out-Null
  if ($LASTEXITCODE -ne 0) { throw 'Failed to restrict permissions on the data snapshot.' }

  $newAction = New-ScheduledTaskAction -Execute $nodePath -Argument $oldAction.Arguments -WorkingDirectory $appRoot
  Set-ScheduledTask -TaskName $taskName -Action $newAction | Out-Null
  $newActionApplied = $true
  $stopRequested = $false
  Start-ScheduledTask -TaskName $taskName
  if (-not (Wait-ForHealth -Port $webPort -TimeoutSeconds 90)) {
    throw "New release did not reach Running + /health 200 within 90 seconds on port $webPort."
  }

  Write-Host ''
  Write-Host 'Deployment succeeded.' -ForegroundColor Green
  Write-Host "Release: $appRoot"
  Write-Host "Data snapshot: $backupPath"
  Write-Host 'Now sign in through the normal site and verify existing accounts, tasks, and attachments.'
  if ($PruneOld) {
    Write-Host "Retention: keeping the newest $KeepReleases release(s) and $KeepBackups snapshot(s), plus current rollback paths."
    [void](Remove-OldDirectories -Parent $releaseParent -Keep $KeepReleases -Exclude @($appRoot,$oldRoot))
    [void](Remove-OldDirectories -Parent $backupParent -Keep $KeepBackups -Exclude @($backupPath))
  } else { Write-Host 'Previous releases and snapshots retained. Use -PruneOld only after checking the restored workspace.' }
  Write-Host 'Disk usage after pruning:'
  Show-Usage -Path $releaseParent -Label 'releases'
  Show-Usage -Path $backupParent -Label 'backups'
  Show-Usage -Path (Split-Path -Parent $databasePath) -Label 'live data'
  exit 0
} catch {
  Write-Host "Deployment error: $($_.Exception.Message)" -ForegroundColor Red
  if ($stopRequested -and $null -ne $oldAction) {
    try {
      Write-Warning 'Restoring the previous scheduled-task action and restarting the old release.'
      Stop-ScheduledTask -TaskName $taskName -ErrorAction SilentlyContinue
      Set-ScheduledTask -TaskName $taskName -Action $oldAction | Out-Null
      Start-ScheduledTask -TaskName $taskName
      if (-not (Wait-ForHealth -Port $webPort -TimeoutSeconds 60)) {
        Write-Warning 'The previous release did not regain health. Inspect the task and recover from the retained data snapshot if needed.'
      }
    } catch { Write-Warning "Automatic task rollback failed: $($_.Exception.Message)" }
  } elseif ($newActionApplied -and $null -ne $oldAction) {
    try {
      Write-Warning 'Switching the task back to its previous action.'
      Stop-ScheduledTask -TaskName $taskName -ErrorAction SilentlyContinue
      Set-ScheduledTask -TaskName $taskName -Action $oldAction | Out-Null
      Start-ScheduledTask -TaskName $taskName
      if (-not (Wait-ForHealth -Port $webPort -TimeoutSeconds 60)) {
        Write-Warning 'The previous release did not regain health. Inspect the task and recover from the retained data snapshot if needed.'
      }
    } catch { Write-Warning "Automatic task rollback failed: $($_.Exception.Message)" }
  }
  if ($backupPath) { Write-Warning "Retained data snapshot: $backupPath" }
  exit 1
}

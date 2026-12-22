param(
  [switch]$Demo,
  [switch]$SitePreview,
  [switch]$NoBrowser,
  [switch]$ValidateOnly,
  [string]$ProjectPath = (Join-Path $PSScriptRoot '..')
)
$ErrorActionPreference = 'Stop'
$browserJob = $null
try {
  $ProjectPath = [IO.Path]::GetFullPath($ProjectPath)
  if (-not (Test-Path -LiteralPath (Join-Path $ProjectPath 'server\web.mjs') -PathType Leaf)) { throw "Project not found: $ProjectPath" }
  $nodeCommand = Get-Command node.exe -ErrorAction Stop
  $nodeMajor = [int]((& $nodeCommand.Source -p "process.versions.node.split('.')[0]").Trim())
  if ($nodeMajor -lt 24) { throw 'Node.js 24 or newer is required.' }
  $npmCommand = Get-Command npm.cmd -ErrorAction Stop
  Push-Location -LiteralPath $ProjectPath
  try {
    & $nodeCommand.Source 'scripts/check-dependencies.mjs' *> $null
    if ($LASTEXITCODE -ne 0) {
      if ($ValidateOnly) { throw 'Dependencies are missing or outdated. Run the normal launcher to install them.' }
      Write-Host 'Installing or updating required components...'
      & $npmCommand.Source 'ci' '--no-audit' '--no-fund'
      if ($LASTEXITCODE -ne 0) { throw 'Dependency installation failed.' }
      & $nodeCommand.Source 'scripts/check-dependencies.mjs'
      if ($LASTEXITCODE -ne 0) { throw 'Dependencies could not be loaded. Check the Node.js installation.' }
    }
    if ($ValidateOnly) { Write-Host 'Launcher validation passed; no service or browser was started.'; exit 0 }
    if ($SitePreview) {
      if ($Demo) { throw 'Choose either Demo or SitePreview.' }
      Write-Host 'Starting the isolated Qoder preview. Open the address printed below.'
      & $nodeCommand.Source 'scripts/preview-site.mjs'
      if ($LASTEXITCODE -ne 0) { throw "Preview stopped with exit code $LASTEXITCODE." }
      exit 0
    }
    $portKey = if ($Demo) { 'WEB_DEMO_PORT' } else { 'WEB_PORT' }
    $portText = [Environment]::GetEnvironmentVariable($portKey)
    $environmentFile = Join-Path $ProjectPath '.env'
    if (-not $portText -and (Test-Path -LiteralPath $environmentFile)) {
      # Use the server's own dotenv parser, including quoted values and comments.
      $portText = [string](& $nodeCommand.Source -e "process.loadEnvFile('.env'); process.stdout.write(process.env.$portKey || '')")
      if ($LASTEXITCODE -ne 0) { throw 'Unable to read the workspace port from .env.' }
    }
    if (-not $portText) { $portText = if ($Demo) { '8788' } else { '8789' } }
    $portNumber = 0
    if (-not [int]::TryParse($portText,[ref]$portNumber) -or $portNumber -lt 1 -or $portNumber -gt 65535) { throw "Invalid port in $portKey." }
    $url = "http://127.0.0.1:$portNumber/"
    $healthUrl = $url + 'health'
    $health = $null
    try { $health = Invoke-RestMethod -Uri $healthUrl -TimeoutSec 2 } catch {}
    if ($health -and $health.ok -and $health.demo -eq [bool]$Demo) {
      Write-Host "The workspace is already running: $url"
      if (-not $NoBrowser) { Start-Process $url }
      exit 0
    }
    if (Get-NetTCPConnection -LocalPort $portNumber -State Listen -ErrorAction SilentlyContinue) { throw "Port $portNumber is already used by another application or workspace mode." }
    Write-Host "Starting the workspace: $url"
    Write-Host 'Keep this window open. Ctrl+C or closing the window stops the service.'
    if (-not $NoBrowser) {
      $browserJob = Start-Job -ScriptBlock {
        param($ReadyUrl,$TargetUrl,$ExpectedDemo)
        for ($attempt=0; $attempt -lt 120; $attempt++) {
          try { $ready=Invoke-RestMethod -Uri $ReadyUrl -TimeoutSec 1; if($ready.ok -and $ready.demo -eq $ExpectedDemo) { Start-Process $TargetUrl; return } } catch {}
          Start-Sleep -Milliseconds 250
        }
      } -ArgumentList $healthUrl,$url,([bool]$Demo)
    }
    $serverArguments = @('server/web.mjs')
    if ($Demo) { $serverArguments += '--demo' }
    & $nodeCommand.Source @serverArguments
    if ($LASTEXITCODE -ne 0) { throw "Workspace stopped with exit code $LASTEXITCODE." }
  } finally { Pop-Location }
} catch {
  Write-Host $_.Exception.Message -ForegroundColor Red
  exit 1
} finally {
  if ($browserJob) { Stop-Job $browserJob -ErrorAction SilentlyContinue; Remove-Job $browserJob -Force -ErrorAction SilentlyContinue }
}

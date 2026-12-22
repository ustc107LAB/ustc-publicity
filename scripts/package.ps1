param(
  [string]$OutputDirectory
)
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.IO.Compression
$taskRoot = [System.IO.Path]::GetFullPath((Join-Path $PSScriptRoot '..'))
$defaultOutputDirectory = Join-Path $taskRoot 'release'
if ([string]::IsNullOrWhiteSpace($OutputDirectory)) { $OutputDirectory = $defaultOutputDirectory }
$OutputDirectory = [System.IO.Path]::GetFullPath($OutputDirectory)
New-Item -ItemType Directory -Path $OutputDirectory -Force | Out-Null
$taskDestination = Join-Path $OutputDirectory '宣传部协作台-网页版.zip'
# Explicit allowlist: local .env, data, logs and private tool settings never enter an archive.
$taskFiles = @('package.json', 'package-lock.json', '.prettierrc.json', '.editorconfig', '.gitattributes', 'ARCHITECTURE.md', '.env.example', '.gitignore', 'README.md', '交接说明.md', 'FEATURE_PARITY.json', 'start-web.cmd', 'start-web-demo.cmd', 'start-site-preview.cmd') | ForEach-Object { Get-Item -LiteralPath (Join-Path $taskRoot $_) }
foreach ($taskFolder in @('server', 'test', 'scripts', 'web', 'functions')) {
    $taskFiles += Get-ChildItem -LiteralPath (Join-Path $taskRoot $taskFolder) -File -Recurse | Where-Object { $_.Name -ne 'project.private.config.json' -and $_.Extension -in @('.js','.mjs','.ts','.json','.ps1','.cmd','.html','.css','.svg') }
}
# The native build needs its schema and embedded font source as well as JS.
# Keep these non-code assets explicit, including their redistribution notices.
foreach ($taskAsset in @('functions/native/schema.sql', 'functions/native/vendor/font.ttf.gz', 'functions/native/vendor/FONT-LICENSE.txt', 'functions/native/vendor/GPL-2.txt', 'functions/native/vendor/PDFIUM-LICENSE.txt')) {
    $taskFiles += Get-Item -LiteralPath (Join-Path $taskRoot $taskAsset)
}
$taskStream = [System.IO.File]::Open($taskDestination, [System.IO.FileMode]::Create)
$taskZip = [System.IO.Compression.ZipArchive]::new($taskStream, [System.IO.Compression.ZipArchiveMode]::Create)
try {
  foreach ($taskFile in $taskFiles) {
    $taskRelative = $taskFile.FullName.Substring($taskRoot.Length + 1).Replace('\','/')
    $taskEntry = $taskZip.CreateEntry('ustc-publicity/' + $taskRelative)
    $taskEntryStream = $taskEntry.Open()
    try { $taskBytes = [System.IO.File]::ReadAllBytes($taskFile.FullName); $taskEntryStream.Write($taskBytes, 0, $taskBytes.Length) }
    finally { $taskEntryStream.Dispose() }
  }
} finally { $taskZip.Dispose(); $taskStream.Dispose() }
Write-Output 'Source archive updated. Local credentials and databases excluded.'
Copy-Item -LiteralPath (Join-Path $PSScriptRoot 'deploy-update.ps1') -Destination (Join-Path $OutputDirectory 'deploy-update.ps1') -Force
Copy-Item -LiteralPath (Join-Path $PSScriptRoot 'deploy-update.cmd') -Destination (Join-Path $OutputDirectory 'deploy-update.cmd') -Force
Write-Output 'One-click Windows deployment helper copied beside the source archive.'

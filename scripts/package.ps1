$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.IO.Compression
$taskRoot = [System.IO.Path]::GetFullPath((Join-Path $PSScriptRoot '..'))
$taskDestination = Join-Path (Split-Path $taskRoot -Parent) '宣传部协作台-网页版.zip'
# Explicit allowlist: local .env, data, logs and private tool settings never enter an archive.
$taskFiles = @('package.json', 'package-lock.json', '.prettierrc.json', '.editorconfig', 'ARCHITECTURE.md', '.env.example', '.gitignore', 'README.md', '验证记录.md', 'start-web.cmd', 'start-web-demo.cmd') | ForEach-Object { Get-Item -LiteralPath (Join-Path $taskRoot $_) }
foreach ($taskFolder in @('server', 'test', 'scripts', 'web')) {
  $taskFiles += Get-ChildItem -LiteralPath (Join-Path $taskRoot $taskFolder) -File -Recurse | Where-Object { $_.Name -ne 'project.private.config.json' -and $_.Extension -in @('.js','.mjs','.json','.ps1','.html','.css','.svg') }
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

param([switch]$ResolveOnly, [switch]$Checkout)
$ErrorActionPreference = 'Stop'
$workspace = Split-Path -Parent $PSScriptRoot

if ($Checkout) {
  $electron = Join-Path $workspace 'node_modules\electron\dist\electron.exe'
  $entry = Join-Path $workspace 'dist\main\index.js'
  if (-not (Test-Path -LiteralPath $electron -PathType Leaf) -or -not (Test-Path -LiteralPath $entry -PathType Leaf)) {
    throw 'The checkout has not been built. Run pnpm run build in the Seeing Stone folder.'
  }
  if ($ResolveOnly) { $electron; return }
  $env:ELECTRON_RUN_AS_NODE = $null
  Start-Process -FilePath $electron -ArgumentList '.' -WorkingDirectory $workspace -WindowStyle Hidden
  return
}

$candidates = @(
  (Join-Path $workspace '.runtime\release\win-unpacked\Seeing Stone.exe'),
  (Join-Path $workspace '.runtime\release-texture-fix\win-unpacked\Seeing Stone.exe')
)
$player = $candidates | Where-Object { Test-Path -LiteralPath $_ } |
  ForEach-Object { Get-Item -LiteralPath $_ } |
  Sort-Object LastWriteTimeUtc -Descending | Select-Object -First 1
if (-not $player) { throw 'Seeing Stone has not been built. Run pnpm run package:windows:dir.' }
if ($ResolveOnly) { $player.FullName; return }
$env:ELECTRON_RUN_AS_NODE = $null
Start-Process -FilePath $player.FullName -WorkingDirectory $player.DirectoryName -WindowStyle Hidden

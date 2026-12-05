[CmdletBinding()]
param([switch]$AllowDownload, [switch]$PresentMon)

$ErrorActionPreference = 'Stop'
$root = (Resolve-Path (Join-Path $PSScriptRoot '..')).Path
$dev = Join-Path $root '.runtime/rife-m1'
$downloads = Join-Path $dev 'downloads'
$runtime = Join-Path $dev 'libmpv'
$stock = Join-Path $root '.runtime/libmpv'
$lock = Get-Content -Raw (Join-Path $root 'native/libmpv-runtime/rife-m1-lock.json') | ConvertFrom-Json
$assets = $lock.downloads
if ($PresentMon) { $assets += $lock.optionalDisplayTool }
New-Item -ItemType Directory -Force $downloads, $runtime | Out-Null

foreach ($asset in $assets) {
  $name = ([uri]$asset.url).Segments[-1]
  $file = Join-Path $downloads $name
  $verify = $file
  if (-not (Test-Path -LiteralPath $file)) {
    if (-not $AllowDownload) { throw "Missing pinned asset: $file" }
    $verify = "$file.partial"
    & curl.exe --fail --location --retry 2 --output $verify $asset.url
    if ($LASTEXITCODE -ne 0) { throw "Download failed: $name" }
  }
  if ((Get-FileHash -LiteralPath $verify -Algorithm SHA256).Hash -ne $asset.sha256) {
    throw "SHA-256 mismatch: $verify"
  }
  if ($verify -ne $file) { Move-Item -LiteralPath $verify -Destination $file }
}

if (-not (Test-Path (Join-Path $stock 'seeing_stone_libmpv_bridge.node'))) {
  throw 'Stage the ordinary libmpv runtime and bridge first.'
}
Get-ChildItem -LiteralPath $stock -File | Where-Object {
  $_.Extension -in @('.dll', '.node') -and $_.Name -ne 'libmpv-2.dll'
} | Copy-Item -Destination $runtime

function Expand-TestArchive($Name, $Destination) {
  & tar.exe -xf (Join-Path $downloads $Name) -C $Destination
  if ($LASTEXITCODE -ne 0) { throw "Could not unpack $Name" }
}
Expand-TestArchive 'VapourSynth64-Portable-R73.zip' $runtime
Expand-TestArchive 'python-3.12.10-embed-amd64.zip' $runtime
$pythonScripts = Join-Path $runtime 'vs-scripts'
New-Item -ItemType Directory -Force $pythonScripts | Out-Null
Add-Content -LiteralPath (Join-Path $runtime 'python312._pth') -Encoding ascii -Value 'vs-scripts'
& tar.exe -xf (Join-Path $runtime 'wheel/VapourSynth-73-cp312-abi3-win_amd64.whl') -C $pythonScripts
if ($LASTEXITCODE -ne 0) { throw 'Could not unpack the VapourSynth Python module.' }
Copy-Item -LiteralPath (Join-Path $pythonScripts 'vapoursynth-73.data/data/Lib/site-packages/vapoursynth.dll') -Destination $pythonScripts

$plugins = Join-Path $runtime 'vs-plugins'
$sevenZip = Join-Path $runtime '7z.exe'
& $sevenZip x (Join-Path $downloads 'scripts.v15.16.7z') "-o$pythonScripts" -y
if ($LASTEXITCODE -ne 0) { throw 'Could not unpack vsmlrt.py.' }
& $sevenZip x (Join-Path $downloads 'models.v15.16.7z') "-o$plugins" 'models/rife/rife_v4.6.onnx' -y
if ($LASTEXITCODE -ne 0) { throw 'Could not unpack the RIFE model.' }
if ((Get-FileHash -LiteralPath (Join-Path $runtime $lock.model.path)).Hash -ne $lock.model.sha256) {
  throw 'RIFE model SHA-256 mismatch.'
}
& $sevenZip x (Join-Path $downloads 'vsmlrt-windows-x64-tensorrt.v15.16.7z.001') "-o$plugins" 'vstrt.dll' 'vsmlrt-cuda\*' -y
if ($LASTEXITCODE -ne 0) { throw 'Could not unpack the TensorRT dependencies.' }
& $sevenZip x (Join-Path $downloads 'akarin-release-lexpr-amd64-v0.95.7z') "-o$plugins" 'akarin.dll' -y
if ($LASTEXITCODE -ne 0) { throw 'Could not unpack Akarin.' }
& (Join-Path $runtime 'python.exe') -c 'import vapoursynth; print(vapoursynth.core)'
if ($LASTEXITCODE -ne 0) { throw 'Private Python could not load VapourSynth.' }

[CmdletBinding()]
param([ValidateRange(1, 32)][int]$Jobs = 8)

$ErrorActionPreference = 'Stop'
$root = (Resolve-Path (Join-Path $PSScriptRoot '..')).Path
$stock = Join-Path $root '.runtime/libmpv-build'
$stockOptions = Join-Path $stock 'mpv-build/meson-private/cmd_line.txt'
if (-not (Test-Path -LiteralPath $stockOptions)) {
  throw 'Build the ordinary controlled libmpv runtime first.'
}

$toolchain = @($env:MSYS2_ROOT, 'C:/msys64', 'D:/msys64') | Where-Object {
  $_ -and (Test-Path (Join-Path $_ 'ucrt64/bin/meson.exe'))
} | Select-Object -First 1
if (-not $toolchain) { throw 'MSYS2 UCRT64 Meson is required.' }
$toolchain = (Join-Path $toolchain 'ucrt64').Replace('\', '/')
$meson = "$toolchain/bin/meson.exe"
$previousPath = $env:PATH
$previousPkgConfig = $env:PKG_CONFIG_PATH
$previousSourceDate = $env:SOURCE_DATE_EPOCH

if (Test-Path 'S:\') { throw 'S: must be free for the temporary build mapping.' }
& subst.exe S: $root
if ($LASTEXITCODE -ne 0) { throw 'Could not map the workspace to S:.' }
try {
  $rife = 'S:/.runtime/rife-m1'
  $stock = 'S:/.runtime/libmpv-build'
  $sdk = "$rife/libmpv/sdk"
  $pc = "$rife/vs-pkgconfig"
  if (-not (Test-Path "$sdk/include/vapoursynth/VSScript4.h")) { throw 'Stage the R73 portable SDK first.' }
  New-Item -ItemType Directory -Force $pc | Out-Null
  foreach ($name in @('vapoursynth', 'vapoursynth-script')) {
    $fields = @("Name: $name", 'Description: VapourSynth R73 portable SDK', 'Version: 73',
      "Cflags: -I$sdk/include/vapoursynth")
    if ($name -eq 'vapoursynth-script') { $fields += "Libs: -L$sdk/lib64 -l:VSScript.lib" }
    $fields | Set-Content -Encoding ascii -LiteralPath "$pc/$name.pc"
  }
  $env:PATH = "$toolchain/bin;$previousPath"
  $env:PKG_CONFIG_PATH = "$pc;$stock/prefix/lib/pkgconfig;$toolchain/lib/pkgconfig"
  $env:SOURCE_DATE_EPOCH = '1766361600'

  $options = foreach ($line in (Get-Content -LiteralPath $stockOptions)) {
    if ($line -eq '[properties]') { break }
    if ($line -match '^([a-z0-9_-]+) = (.+)$' -and $Matches[1] -notin @('prefix', 'vapoursynth', 'cplayer', 'tests')) {
      "-D$($Matches[1])=$($Matches[2])"
    }
  }
  $buildDir = "$rife/mpv-vs-build"
  $setupMode = if (Test-Path "$buildDir/build.ninja") { @('--reconfigure', '--clearcache') } else { @() }
  & $meson setup @setupMode $buildDir "$stock/sources/mpv-0.41.0" @options -Dvapoursynth=enabled -Dcplayer=false -Dtests=false
  if ($LASTEXITCODE -ne 0) { throw 'Could not configure the VapourSynth development runtime.' }
  & $meson compile -C $buildDir -j $Jobs
  if ($LASTEXITCODE -ne 0) { throw 'Could not compile the VapourSynth development runtime.' }
  Copy-Item -LiteralPath "$buildDir/libmpv-2.dll" -Destination "$rife/libmpv/libmpv-2.dll"
} finally {
  $env:PATH = $previousPath
  $env:PKG_CONFIG_PATH = $previousPkgConfig
  $env:SOURCE_DATE_EPOCH = $previousSourceDate
  & subst.exe S: /D
}

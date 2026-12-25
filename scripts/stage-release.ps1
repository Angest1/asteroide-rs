# -ReleaseDir lets you package a build made in another target folder while the app is open.
param([string]$ReleaseDir)
$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
if (-not $ReleaseDir) { $ReleaseDir = Join-Path $root 'target\release' }
$distDir = Join-Path $root 'dist-release'

New-Item -ItemType Directory -Force -Path $distDir | Out-Null
Copy-Item -Force (Join-Path $releaseDir 'asteroide.exe') (Join-Path $distDir 'asteroide.exe')
Copy-Item -Force (Join-Path $releaseDir 'asteroide-cli.exe') (Join-Path $distDir 'asteroide-cli.exe')
# The build does not always leave the loader next to the executable; the packaged one stays valid.
$loader = Join-Path $ReleaseDir 'WebView2Loader.dll'
if (Test-Path $loader) { Copy-Item -Force $loader (Join-Path $distDir 'WebView2Loader.dll') }
New-Item -ItemType Directory -Force -Path (Join-Path $distDir 'config') | Out-Null
Copy-Item -Recurse -Force (Join-Path $root 'config\*') (Join-Path $distDir 'config')

# Verify WebView2Loader.dll is present alongside asteroide.exe
if (-not (Test-Path (Join-Path $distDir 'WebView2Loader.dll'))) {
  throw 'Missing WebView2Loader.dll in dist-release'
}

Write-Output "Staged dist-release successfully:"
Get-ChildItem $distDir | Select-Object Name, Length, LastWriteTime

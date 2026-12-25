$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
$releaseDir = Join-Path $root 'target\release'
$distDir = Join-Path $root 'dist-release'

New-Item -ItemType Directory -Force -Path $distDir | Out-Null
Copy-Item -Force (Join-Path $releaseDir 'asteroide.exe') (Join-Path $distDir 'asteroide.exe')
Copy-Item -Force (Join-Path $releaseDir 'asteroide-cli.exe') (Join-Path $distDir 'asteroide-cli.exe')
Copy-Item -Force (Join-Path $releaseDir 'WebView2Loader.dll') (Join-Path $distDir 'WebView2Loader.dll')
Copy-Item -Recurse -Force (Join-Path $root 'config') (Join-Path $distDir 'config')

# Verify WebView2Loader.dll is present alongside asteroide.exe
if (-not (Test-Path (Join-Path $distDir 'WebView2Loader.dll'))) {
  throw 'Missing WebView2Loader.dll in dist-release'
}

Write-Output "Staged dist-release successfully:"
Get-ChildItem $distDir | Select-Object Name, Length, LastWriteTime

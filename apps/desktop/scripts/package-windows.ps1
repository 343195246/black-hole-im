$ErrorActionPreference = 'Stop'
$PSNativeCommandUseErrorActionPreference = $true
$desktop = (Resolve-Path (Join-Path $PSScriptRoot '..')).Path
$dist = Split-Path (node -p "require('electron')") -Parent
$destination = Join-Path $desktop ('out/BlackHoleIM-' + [guid]::NewGuid().ToString('N'))
$null = New-Item -Path $destination -ItemType Directory
Get-ChildItem -LiteralPath $dist | Copy-Item -Destination $destination -Recurse
Rename-Item -LiteralPath (Join-Path $destination 'electron.exe') -NewName 'BlackHoleIM.exe'
$resources = Join-Path $destination 'resources'
$appRoot = Join-Path $resources 'app'
$null = New-Item -Path $appRoot -ItemType Directory
Copy-Item -LiteralPath (Join-Path $desktop 'out/mls/bundle') -Destination (Join-Path $resources 'mls') -Recurse
Copy-Item -LiteralPath (Join-Path $desktop 'src') -Destination $appRoot -Recurse
Copy-Item -LiteralPath (Join-Path $desktop 'package.json'),(Join-Path $desktop 'package-lock.json') -Destination $appRoot
Copy-Item -LiteralPath (Join-Path $desktop '../../contracts/protobuf') -Destination (Join-Path $resources 'protobuf') -Recurse
npm --prefix $appRoot ci --omit=dev
Write-Output (Join-Path $destination 'BlackHoleIM.exe')

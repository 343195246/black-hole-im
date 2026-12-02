param([switch]$RequireSignature)
$ErrorActionPreference = 'Stop'
$PSNativeCommandUseErrorActionPreference = $true
$thumbprint = $env:BH_WINDOWS_SIGNING_CERT_THUMBPRINT
if ($RequireSignature -and -not $thumbprint) { throw 'Set BH_WINDOWS_SIGNING_CERT_THUMBPRINT to an authorized code-signing identity.' }
if ($thumbprint) {
  if ($thumbprint -notmatch '^[0-9A-Fa-f]{40}$') { throw 'Invalid signing certificate thumbprint.' }
  $certificate = Get-ChildItem Cert:\CurrentUser\My, Cert:\LocalMachine\My -CodeSigningCert |
    Where-Object { $_.Thumbprint -eq $thumbprint -and $_.HasPrivateKey -and $_.NotAfter -gt (Get-Date) } |
    Select-Object -First 1
  if (-not $certificate) { throw 'The requested code-signing certificate and private key are unavailable.' }
  $timestamp = [uri]$env:BH_WINDOWS_TIMESTAMP_URL
  if (-not $timestamp.IsAbsoluteUri -or $timestamp.Scheme -ne 'https') { throw 'Set BH_WINDOWS_TIMESTAMP_URL to your HTTPS timestamp authority.' }
}
function Sign-ReleaseFile([string]$File) {
  $proof = Set-AuthenticodeSignature -LiteralPath $File -Certificate $certificate -HashAlgorithm SHA256 -TimestampServer $timestamp.AbsoluteUri
  if ($proof.Status -ne 'Valid' -or -not $proof.TimeStamperCertificate) { throw "Signing or timestamp validation failed for $File" }
}
$desktop = (Resolve-Path (Join-Path $PSScriptRoot '..')).Path
$electron = node -p "require(require.resolve('electron', { paths: [process.argv[1]] }))" $desktop | Select-Object -Last 1
if (-not $electron -or -not (Test-Path -LiteralPath $electron -PathType Leaf)) { throw 'Electron runtime is unavailable.' }
$dist = Split-Path $electron -Parent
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
$executable = Join-Path $destination 'BlackHoleIM.exe'
node (Join-Path $PSScriptRoot 'set-app-icon.mjs') $executable
if ($certificate) {
  Sign-ReleaseFile $executable
  Sign-ReleaseFile (Join-Path $resources 'mls/bin/worker.exe')
  Sign-ReleaseFile (Join-Path $resources 'mls/lib/openmls_frb.dll')
  $catalog = "$destination.cat"
  $null = New-FileCatalog -Path $destination -CatalogFilePath $catalog -CatalogVersion 2.0
  Sign-ReleaseFile $catalog
  if ((Test-FileCatalog -Path $destination -CatalogFilePath $catalog) -ne 'Valid') { throw 'Release catalog verification failed.' }
  Write-Output $catalog
} else {
  Write-Output 'Unsigned development package.'
}
Write-Output $executable

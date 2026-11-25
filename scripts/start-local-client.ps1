param(
    [Parameter(Mandatory)]
    [ValidateSet('Desktop', 'Mobile')]
    [string]$Client,
    [string]$EnvFile,
    [string]$Flutter = 'flutter'
)

$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
. (Join-Path $PSScriptRoot 'local-env.ps1')
if (-not $EnvFile) { $EnvFile = Join-Path $root '.env' }
elseif (-not (Test-Path -LiteralPath $EnvFile -PathType Leaf)) { throw 'The specified .env file does not exist.' }
$settings = Read-LocalEnv $EnvFile
$address = Get-LocalSetting $settings 'IM_ADDR' '127.0.0.1:8080'
$api = [Uri]("http://$address")

if ($Client -eq 'Desktop') {
    $env:BLACK_HOLE_IM_DESKTOP_FIXTURES = Get-LocalSetting $settings 'BLACK_HOLE_IM_DESKTOP_FIXTURES' '1'
    $env:BLACK_HOLE_IM_API_URL = Get-LocalSetting $settings 'BLACK_HOLE_IM_API_URL' $api.AbsoluteUri
    & npm --prefix (Join-Path $root 'apps/desktop') start
    if ($LASTEXITCODE -ne 0) { throw "Electron exited with code $LASTEXITCODE." }
    return
}

$fixtures = Get-LocalSetting $settings 'IM_MOBILE_DEV_FIXTURES' 'true'
$mobileUrl = Get-LocalSetting $settings 'IM_API_BASE_URL'
$flutterArguments = @('run', "--dart-define=IM_DEV_FIXTURES=$fixtures", "--dart-define=IM_API_PORT=$($api.Port)")
if ($mobileUrl) { $flutterArguments += "--dart-define=IM_API_BASE_URL=$mobileUrl" }
Push-Location (Join-Path $root 'apps/mobile')
try {
    & $Flutter @flutterArguments
    if ($LASTEXITCODE -ne 0) { throw "Flutter exited with code $LASTEXITCODE." }
} finally {
    Pop-Location
}

param(
    [string]$DatabaseUrl,
    [ValidateRange(1, 65535)]
    [int]$Port,
    [string]$EnvFile,
    [switch]$Strict
)

$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
. (Join-Path $PSScriptRoot 'local-env.ps1')
. (Join-Path $PSScriptRoot 'local-api.ps1')
if (-not $EnvFile) { $EnvFile = Join-Path $root '.env' }
elseif (-not (Test-Path -LiteralPath $EnvFile -PathType Leaf)) { throw 'The specified .env file does not exist.' }
$settings = Read-LocalEnv $EnvFile
if (-not $DatabaseUrl) {
    $DatabaseUrl = $settings['IM_DATABASE_URL']
}
if (-not $DatabaseUrl) {
    $DatabaseUrl = $env:IM_DATABASE_URL
}
if (-not $DatabaseUrl) {
    $DatabaseUrl = 'postgresql://imdev:imdev_local_only@127.0.0.1:55432/black_hole_im?sslmode=disable'
}

$database = [Uri]$DatabaseUrl
if ($database.Scheme -notin @('postgres', 'postgresql') -or -not $database.IsLoopback) {
    throw 'The fixture service requires a loopback PostgreSQL URL.'
}

$address = Get-LocalSetting $settings 'IM_ADDR' '127.0.0.1:8080'
if ($PSBoundParameters.ContainsKey('Port')) { $address = "127.0.0.1:$Port" }
$application = Get-LocalSetting $settings 'IM_APP_ID' 'local'
$fixtureMode = Get-LocalSetting $settings 'IM_DEV_FIXTURES' '1'
if ($fixtureMode -ne '1') { throw 'This launcher requires IM_DEV_FIXTURES=1.' }
$fixtureProfile = if ($Strict) { 'strict' } else { 'development' }
$launchFlag = if ($Strict) { '--local-strict' } else { '--local-dev' }
$endpoint = Get-LocalApiEndpoint $address
$ip = [System.Net.IPAddress]::Parse($endpoint.Host.Trim([char[]]'[]'))

$probe = [System.Net.Sockets.TcpClient]::new($ip.AddressFamily)
try {
    $probe.Connect($ip, $endpoint.Port)
    $occupied = $true
} catch [System.Net.Sockets.SocketException] {
    $occupied = $false
} finally {
    $probe.Dispose()
}
if ($occupied) {
    $health = $null
    $backend = $null
    try {
        $response = Invoke-WebRequest -Uri ([Uri]::new($endpoint, 'healthz')) -TimeoutSec 3 -MaximumRedirection 0 -NoProxy
        $health = ($response.Content | ConvertFrom-Json).data
        $backend = $response.Headers['X-IM-Backend'] | Select-Object -First 1
    } catch {
        # A listener that fails the HTTP check still owns the port.
    }
    $sameService = $backend -ceq 'NestJS' -and $health.service -eq 'black-hole-im' -and $health.app_id -ceq $application
    if ($sameService -and $health.fixture_mode -eq $true -and $health.status -eq 'ok') {
        if ($health.fixture_profile -cne $fixtureProfile) {
            throw "Black Hole IM is already running on $address with a different fixture profile. Stop it first or use -Port."
        }
        if ($PSBoundParameters.ContainsKey('DatabaseUrl') -or $PSBoundParameters.ContainsKey('EnvFile')) {
            throw "Black Hole IM is already running on $address. Stop it first or use -Port to apply a different configuration."
        }
        Write-Output "Black Hole IM is already running and healthy at $($endpoint.AbsoluteUri)"
        return
    }
    throw "The address $address is occupied by another listener. Stop that listener or use -Port to choose a free port."
}

$signingKey = Get-LocalSetting $settings 'IM_SIGNING_KEY'
if (-not $signingKey) {
    $signingKey = [Convert]::ToHexString([Security.Cryptography.RandomNumberGenerator]::GetBytes(32))
}
$launchSettings = @{
    IM_DATABASE_URL = $DatabaseUrl
    IM_ADDR = $address
    IM_DEV_FIXTURES = $fixtureMode
    IM_APP_ID = $application
    IM_DEV_SMS_CODE = Get-LocalSetting $settings 'IM_DEV_SMS_CODE' '012345'
    IM_DEV_RECOVERY_MAIL_CODE = Get-LocalSetting $settings 'IM_DEV_RECOVERY_MAIL_CODE'
    IM_ANDROID_PUSH_PROVIDERS = Get-LocalSetting $settings 'IM_ANDROID_PUSH_PROVIDERS' 'FCM'
    IM_PUSH_ENVIRONMENT = Get-LocalSetting $settings 'IM_PUSH_ENVIRONMENT' 'fixture'
    IM_SERVICE_ADMIN_USER = Get-LocalSetting $settings 'IM_SERVICE_ADMIN_USER'
    IM_SERVICE_ADMIN_PASSWORD_HASH = Get-LocalSetting $settings 'IM_SERVICE_ADMIN_PASSWORD_HASH'
    IM_SERVICE_CONFIG_KEY = Get-LocalSetting $settings 'IM_SERVICE_CONFIG_KEY'
    IM_SERVICE_ADMIN_ORIGIN = Get-LocalSetting $settings 'IM_SERVICE_ADMIN_ORIGIN'
    IM_SERVICE_CONFIG_TEST_DESTINATIONS = Get-LocalSetting $settings 'IM_SERVICE_CONFIG_TEST_DESTINATIONS'
    IM_SIGNING_KEY = $signingKey
    IM_OPENAPI_FILE = Get-LocalSetting $settings 'IM_OPENAPI_FILE' (Join-Path $root 'contracts/openapi/v1.json')
}
$previous = @{}

Push-Location (Join-Path $root 'backend')
try {
    & npm run build
    if ($LASTEXITCODE -ne 0) {
        throw "Building the development API exited with code $LASTEXITCODE."
    }
    foreach ($name in $launchSettings.Keys) {
        $previous[$name] = [Environment]::GetEnvironmentVariable($name, 'Process')
        [Environment]::SetEnvironmentVariable($name, $launchSettings[$name], 'Process')
    }
    & node dist/main.js $launchFlag
    if ($LASTEXITCODE -eq -1) {
        Write-Output 'The local development API process was stopped.'
        return
    }
    if ($LASTEXITCODE -ne 0) {
        throw "The development API exited with code $LASTEXITCODE."
    }
} finally {
    foreach ($name in $previous.Keys) {
        [Environment]::SetEnvironmentVariable($name, $previous[$name], 'Process')
    }
    Pop-Location
}

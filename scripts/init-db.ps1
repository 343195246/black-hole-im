param(
    [string]$EnvFile
)

$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
. (Join-Path $PSScriptRoot 'local-env.ps1')
if (-not $EnvFile) { $EnvFile = Join-Path $root '.env' }
if (-not (Test-Path -LiteralPath $EnvFile -PathType Leaf)) {
    throw 'The .env file does not exist. Set up .env or specify -EnvFile.'
}
$settings = Read-LocalEnv $EnvFile
$databaseUrl = $settings['IM_DATABASE_URL']
if ([string]::IsNullOrWhiteSpace($databaseUrl)) {
    throw 'Set IM_DATABASE_URL in the .env file before initializing the database.'
}

$previous = [Environment]::GetEnvironmentVariable('IM_DATABASE_URL', 'Process')
Push-Location (Join-Path $root 'backend')
try {
    [Environment]::SetEnvironmentVariable('IM_DATABASE_URL', $databaseUrl, 'Process')
    & node scripts/init-db.mjs
    if ($LASTEXITCODE -ne 0) {
        throw "Database initialization exited with code $LASTEXITCODE."
    }
} finally {
    [Environment]::SetEnvironmentVariable('IM_DATABASE_URL', $previous, 'Process')
    Pop-Location
}

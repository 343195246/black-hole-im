function Read-LocalEnv([string]$Path) {
    $settings = @{}
    if (-not (Test-Path -LiteralPath $Path -PathType Leaf)) { return $settings }

    $lineNumber = 0
    foreach ($raw in (Get-Content -LiteralPath $Path -Encoding utf8)) {
        $lineNumber++
        $line = $raw.Trim()
        if (-not $line -or $line.StartsWith('#')) { continue }
        if ($line -notmatch '^(?<name>[A-Za-z_][A-Za-z0-9_]*)\s*=\s*(?<value>.*)$') {
            throw "Invalid .env entry at line $lineNumber."
        }
        $name = $Matches.name
        $value = $Matches.value
        if ($value.StartsWith("'") -or $value.StartsWith('"')) {
            if ($value -notmatch '^([''"])(?<quoted>.*?)\1\s*(?:#.*)?$') {
                throw "Invalid quoted .env value at line $lineNumber."
            }
            $value = $Matches.quoted
        } else {
            $value = ($value -replace '\s+#.*$', '').TrimEnd()
        }
        $settings[$name] = $value
    }
    return $settings
}

function Get-LocalSetting([hashtable]$Settings, [string]$Name, [string]$Default = '') {
    $value = [Environment]::GetEnvironmentVariable($Name, 'Process')
    if (-not [string]::IsNullOrEmpty($value)) { return $value }
    if ($Settings.ContainsKey($Name) -and -not [string]::IsNullOrEmpty($Settings[$Name])) {
        return $Settings[$Name]
    }
    return $Default
}

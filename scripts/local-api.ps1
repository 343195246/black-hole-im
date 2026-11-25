function Get-LocalApiEndpoint([string]$Address) {
    if ($Address -notmatch '^(?:[0-9.]+|\[[0-9A-Fa-f:]+\]):[0-9]+$') {
        throw 'IM_ADDR must use a numeric loopback address and a port.'
    }
    $endpoint = [Uri]("http://$Address/")
    $ip = [System.Net.IPAddress]::Parse($endpoint.Host.Trim([char[]]'[]'))
    if (-not [System.Net.IPAddress]::IsLoopback($ip) -or $endpoint.Port -lt 1) {
        throw 'IM_ADDR must use a numeric loopback address and a port.'
    }
    return $endpoint
}

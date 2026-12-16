$ErrorActionPreference = 'Stop'
$node = (Get-Command node.exe).Source
$entry = Join-Path $PSScriptRoot 'server\index.ts'
$logDir = Join-Path $PSScriptRoot 'output\launcher'
New-Item -ItemType Directory -Force -Path $logDir | Out-Null

function Stop-AlphaProcess($processId) {
    $process = Get-Process -Id $processId -ErrorAction SilentlyContinue
    if ($process -and !$process.HasExited) {
        $process.Kill()
        if (!$process.WaitForExit(5000)) { throw "Process $processId did not exit." }
    }
}

function Get-Listener {
    Get-NetTCPConnection -LocalPort 5566 -State Listen -ErrorAction SilentlyContinue |
        Select-Object -ExpandProperty OwningProcess -Unique
}
# Keep overlapping launches from inspecting or stopping a half-started instance.
$lock = [IO.File]::Open((Join-Path $logDir 'start.lock'), 'OpenOrCreate', 'ReadWrite', 'None')
Push-Location -LiteralPath $PSScriptRoot
try {
    # Electron installs its runtime on first use and prints the path last.
    $electron = & $node -p "require('electron')" | Select-Object -Last 1
    if ($LASTEXITCODE -ne 0 -or !$electron -or !(Test-Path -LiteralPath $electron -PathType Leaf)) {
        throw 'Could not resolve the Electron executable.'
    }
    $old = @(Get-Listener)
    if ($old.Count) {
        $service = Get-CimInstance Win32_Process -Filter "ProcessId = $($old[0])"
        $argsText = ([string]$service.CommandLine).Replace('/', '\')
        $entryPattern = [regex]::Escape($entry)
        $entryRelativePattern = [regex]::Escape((Join-Path 'server' 'index.ts'))
        # tsx can appear as a direct --import loader or as its CLI preflight/loader wrapper.
        # In both cases require the project entry point to belong to this checkout.
        $direct = $argsText -match "\s--import tsx (?:`"$entryPattern`"|$entryPattern)(?:\s|$)"
        $tsxDir = Join-Path $PSScriptRoot 'node_modules\tsx\dist\'
        $legacy = $argsText.IndexOf($tsxDir, [StringComparison]::OrdinalIgnoreCase) -ge 0 -and $argsText -match "(?:^|\s)(?:`"?$entryPattern`"?|`"?$entryRelativePattern`"?)(?:\s|$)"
        if ($old.Count -ne 1 -or $service.Name -ne 'node.exe' -or !($direct -or $legacy)) {
            throw 'Port 5566 is occupied by another process.'
        }
    }
    Get-CimInstance Win32_Process -Filter "Name = 'electron.exe'" | Where-Object {
        $_.ExecutablePath -eq $electron -and $_.CommandLine -match '\s"?\."?\s*$' -and $_.CommandLine -notmatch ' --type='
    } | ForEach-Object { Stop-AlphaProcess $_.ProcessId }
    if ($old.Count) { Stop-AlphaProcess $old[0] }

    # Give the service its own log handles and detach it from the launching console.
    $spawnService = @'
const { openSync } = require('node:fs');
const { spawn } = require('node:child_process');
const child = spawn(process.execPath, ['--import', 'tsx', process.argv[1]], {
    detached: true,
    windowsHide: true,
    stdio: ['ignore', openSync('output/launcher/service.log', 'w'), openSync('output/launcher/service-error.log', 'w')],
});
child.once('spawn', () => { console.log(child.pid); child.unref(); });
'@
    $serviceId = & $node --input-type=commonjs -e $spawnService $entry
    if ($LASTEXITCODE -ne 0 -or !$serviceId) { throw "Service launch failed. See $logDir" }
    $service = Get-Process -Id $serviceId
    try {
        for ($i = 0; $i -lt 30 -and !$service.HasExited; $i++) {
            if ((Get-Listener) -contains $service.Id) {
                try { $ready = (Invoke-WebRequest -UseBasicParsing -TimeoutSec 1 'http://127.0.0.1:5566/').StatusCode -eq 200 }
                catch { $ready = $false }
                if ($ready) {
                    Start-Process $electron -ArgumentList '.' -WorkingDirectory $PSScriptRoot
                    return
                }
            }
            Start-Sleep -Seconds 1
        }
        throw "Service startup failed. See $logDir\service-error.log"
    } catch {
        if (!$service.HasExited) { $service.Kill() }
        throw
    }
} finally {
    $lock.Dispose()
    Pop-Location
}

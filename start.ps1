$ErrorActionPreference = 'Stop'
$entry = Join-Path $PSScriptRoot 'server\index.ts'
$logDir = Join-Path $PSScriptRoot 'output\launcher'

$chatId = [string]$env:ALPHA_CHAT_ID
if ($args.Count -gt 0) {
    if ($args.Count -eq 1 -and $args[0] -match '^--chat-id=') {
        $chatId = $args[0].Substring(10)
    } elseif ($args.Count -eq 2 -and $args[0] -eq '--chat-id') {
        $chatId = [string]$args[1]
    } elseif ($args.Count -eq 1 -and $args[0] -notmatch '^--') {
        $chatId = [string]$args[0]
    } elseif ($args.Count -eq 1 -and $args[0] -in @('--help', '-h')) {
        Write-Output 'Usage: .\start.ps1 [chat-id|--chat-id chat-id]'
        exit 0
    } else {
        throw 'Usage: .\start.ps1 [chat-id|--chat-id chat-id]'
    }
}
if ($args.Count -gt 0 -and !$chatId) { throw 'Chat ID is required.' }
if ($chatId -and $chatId -notmatch '^[A-Za-z0-9_-]{1,128}$') { throw 'Invalid chat ID.' }
New-Item -ItemType Directory -Force -Path $logDir | Out-Null
# A restart must outlive the terminal command that requested it. The detached
# launcher stops this service after the command has returned to the agent.
if ($chatId -and $env:ALPHA_RESTART_DETACHED -ne '1') {
    $env:ALPHA_RESTART_DETACHED = '1'
    $env:ALPHA_CONTINUE_CHAT_ID = $chatId
    $scriptPath = '"' + $PSCommandPath + '"'
    Start-Process -FilePath (Get-Process -Id $PID).Path -ArgumentList @('-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', $scriptPath, $chatId) -WorkingDirectory $PSScriptRoot -WindowStyle Hidden `
        -RedirectStandardOutput (Join-Path $logDir 'restart.log') -RedirectStandardError (Join-Path $logDir 'restart-error.log') | Out-Null
    Write-Output "Alpha restart scheduled for chat $chatId."
    exit 0
}
if ($chatId) { $env:ALPHA_CONTINUE_CHAT_ID = $chatId } else { Remove-Item Env:ALPHA_CONTINUE_CHAT_ID -ErrorAction SilentlyContinue }

function Get-LaunchNode {
    $systemNode = Get-Command node.exe -ErrorAction SilentlyContinue
    if ($systemNode -and (Get-Command npm.cmd -ErrorAction SilentlyContinue)) {
        $version = & $systemNode.Source -p 'process.versions.node'
        if ($LASTEXITCODE -eq 0 -and [version]$version -ge [version]'22.13.0') { return $systemNode.Source }
    }
    if ($env:PROCESSOR_ARCHITECTURE -eq 'ARM64' -or $env:PROCESSOR_ARCHITEW6432 -eq 'ARM64') {
        $arch = 'arm64'
        $digest = 'e182bd1026a6811c5ef22d8380dcc0bbb78006f752ee911f830f9b418e0da22f'
    } else {
        $arch = 'x64'
        $digest = '97cde0e6f2bfc44422cdb37ea507ca06f257b8bd70852ee532d44684e46561fc'
    }
    $release = 'v24.24.0'
    $name = "node-$release-win-$arch"
    $dir = Join-Path $logDir $name
    $exe = Join-Path $dir 'node.exe'
    if (!(Test-Path -LiteralPath $exe) -or !(Test-Path -LiteralPath (Join-Path $dir 'npm.cmd'))) {
        Write-Host 'Downloading Node.js...'
        $work = Join-Path $logDir ([guid]::NewGuid().ToString())
        New-Item -ItemType Directory -Path $work | Out-Null
        try {
            $archive = Join-Path $work 'node.zip'
            Invoke-WebRequest -UseBasicParsing "https://nodejs.org/dist/$release/$name.zip" -OutFile $archive
            if ((Get-FileHash -LiteralPath $archive -Algorithm SHA256).Hash -ne $digest) { throw 'Node.js checksum mismatch.' }
            Add-Type -AssemblyName System.IO.Compression.FileSystem
            [IO.Compression.ZipFile]::ExtractToDirectory($archive, $work)
            if (Test-Path -LiteralPath $dir) { Move-Item -LiteralPath $dir -Destination (Join-Path $work 'old') }
            Move-Item -LiteralPath (Join-Path $work $name) -Destination $logDir
        } finally { Remove-Item -LiteralPath $work -Recurse -Force }
    }
    $env:Path = "$dir;$env:Path"
    return $exe
}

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
    $dist = if ($env:ELECTRON_OVERRIDE_DIST_PATH) { $env:ELECTRON_OVERRIDE_DIST_PATH } else { Join-Path $PSScriptRoot 'node_modules\electron\dist' }
    $electron = Join-Path $dist 'electron.exe'
    $old = @(Get-Listener)
    if ($old.Count) {
        $service = Get-CimInstance Win32_Process -Filter "ProcessId = $($old[0])"
        $argsText = ([string]$service.CommandLine).Replace('/', '\')
        $entryPattern = [regex]::Escape($entry)
        $entryRelativePattern = [regex]::Escape((Join-Path 'server' 'index.ts'))
        # Accept the bundled production-style backend, while still recognizing
        # an older tsx instance so it can be replaced safely.
        $bundle = $argsText -match [regex]::Escape((Join-Path $PSScriptRoot 'output\desktop-server\index.mjs'))
        $direct = $argsText -match "\s--import tsx (?:`"$entryPattern`"|$entryPattern)(?:\s|$)"
        $tsxDir = Join-Path $PSScriptRoot 'node_modules\tsx\dist\'
        $legacy = $argsText.IndexOf($tsxDir, [StringComparison]::OrdinalIgnoreCase) -ge 0 -and $argsText -match "(?:^|\s)(?:`"?$entryPattern`"?|`"?$entryRelativePattern`"?)(?:\s|$)"
        if ($old.Count -ne 1 -or $service.Name -ne 'node.exe' -or !($bundle -or $direct -or $legacy)) {
            throw 'Port 5566 is occupied by another process.'
        }
    }
    $node = Get-LaunchNode
    Get-CimInstance Win32_Process -Filter "Name = 'electron.exe'" | Where-Object {
        $_.ExecutablePath -eq $electron -and $_.CommandLine -match '\s"?\."?\s*$' -and $_.CommandLine -notmatch ' --type='
    } | ForEach-Object { Stop-AlphaProcess $_.ProcessId }
    if ($old.Count) { Stop-AlphaProcess $old[0] }

    # npm ci replaces node_modules, so release Windows executable locks first.
    & $node scripts/prepare-launch.mjs
    if ($LASTEXITCODE -ne 0 -or !(Test-Path -LiteralPath $electron -PathType Leaf)) { throw 'Alpha dependency setup failed.' }

    # Build the frontend and bundled backend once, then run the bundle directly.
    # This avoids tsx's development loader and its file-watching overhead.
    $npm = Get-Command npm.cmd -ErrorAction SilentlyContinue
    if (!$npm) { throw 'npm.cmd was not found.' }
    & $npm.Source run desktop:build
    if ($LASTEXITCODE -ne 0 -or !(Test-Path -LiteralPath (Join-Path $PSScriptRoot 'output\desktop-server\index.mjs') -PathType Leaf)) { throw 'Desktop server build failed.' }

    # Give the service its own log handles and detach it from the launching console.
    $spawnService = @'
const { openSync } = require('node:fs');
const { spawn } = require('node:child_process');
const child = spawn(process.execPath, [process.argv[1]], {
    detached: true,
    windowsHide: true,
    stdio: ['ignore', openSync('output/launcher/service.log', 'w'), openSync('output/launcher/service-error.log', 'w')],
});
child.once('spawn', () => { console.log(child.pid); child.unref(); });
'@
    $env:ALPHA_PROJECT_ROOT = $PSScriptRoot
    $serviceId = & $node --input-type=commonjs -e $spawnService (Join-Path $PSScriptRoot 'output\desktop-server\index.mjs')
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

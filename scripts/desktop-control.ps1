# powershell -NoLogo -NoProfile -NonInteractive -ExecutionPolicy Bypass -File desktop-control.ps1 [-CompileOnly]
# Reads and writes one UTF-8 JSON line per request until the turn closes stdin.
# Requires a logged-in, unlocked Windows session with the desktop on the same display.
param([switch]$CompileOnly)

$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
$utf8 = New-Object System.Text.UTF8Encoding $false

try {
  Add-Type -AssemblyName System.Web.Extensions
  Add-Type -LiteralPath (Join-Path $PSScriptRoot 'desktop-control-windows.cs') `
    -ReferencedAssemblies 'System.dll', 'System.Core.dll', 'System.Drawing.dll', 'System.Web.Extensions.dll'
} catch {
  [Console]::Error.Write('无法加载桌面工具：' + $_.Exception.Message)
  exit 1
}
if ($CompileOnly) { exit 0 }

$stdin = [Console]::OpenStandardInput()
$stdout = [Console]::OpenStandardOutput()
$buffer = New-Object byte[] 8192
$memory = New-Object System.IO.MemoryStream
while ($true) {
  $memory.SetLength(0)
  do {
    $read = $stdin.Read($buffer, 0, $buffer.Length)
    if ($read -eq 0) { exit 0 }
    $memory.Write($buffer, 0, $read)
    if ($memory.Length -gt 65536) {
      [Console]::Error.Write('请求过大；请勿回传 image，分段发送文本。')
      exit 1
    }
    # The caller waits for our reply before writing the next line. Leave stdin
    # open so the native hold/drag loop can detect cancellation via PeekNamedPipe.
  } while ($buffer[$read - 1] -ne 10)
  $result = [Alpha.Desktop]::RunJson($utf8.GetString($memory.GetBuffer(), 0, $memory.Length))
  if ($result.Error) {
    $line = ConvertTo-Json -Compress -InputObject @{error = @{message = $result.Error}}
  } else {
    $line = $result.Json
  }
  $bytes = $utf8.GetBytes($line + "`n")
  $stdout.Write($bytes, 0, $bytes.Length)
  $stdout.Flush()
  $bytes = $line = $result = $null
}

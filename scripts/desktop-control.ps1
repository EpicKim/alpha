# powershell -NoLogo -NoProfile -NonInteractive -ExecutionPolicy Bypass -File desktop-control.ps1 [-CompileOnly]
# Reads one UTF-8 JSON request from stdin, writes one JSON reply to stdout.
# Requires a logged-in, unlocked Windows session with the desktop on the same display.
param([switch]$CompileOnly)

$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
$utf8 = New-Object System.Text.UTF8Encoding $false

function Write-Bytes([byte[]]$bytes) {
  $out = [Console]::OpenStandardOutput()
  $out.Write($bytes, 0, $bytes.Length)
  $out.Flush()
}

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
$buffer = New-Object byte[] 8192
$memory = New-Object System.IO.MemoryStream
while (($read = $stdin.Read($buffer, 0, $buffer.Length)) -gt 0) {
  $memory.Write($buffer, 0, $read)
  if ($memory.Length -gt 65536) {
    [Console]::Error.Write('请求过大；请勿回传 image，分段发送文本。')
    exit 1
  }
  # Holds and drags use a newline instead of EOF so cancellation can close stdin.
  if ($buffer[$read - 1] -eq 10) { break }
}

$result = [Alpha.Desktop]::RunJson($utf8.GetString($memory.ToArray()))
$memory.Dispose()
if ($result.Error) {
  [Console]::Error.Write($result.Error)
  exit 1
}
Write-Bytes $utf8.GetBytes($result.Json)

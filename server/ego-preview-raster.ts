import { execFile } from "node:child_process";
import { resolve } from "node:path";
import { promisify } from "node:util";

const run = promisify(execFile);

// Windows PowerShell exposes the built-in WinRT PDF renderer through .NET.
const windowsRenderer = `
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Runtime.WindowsRuntime
$null = [Windows.Storage.StorageFile, Windows.Storage, ContentType=WindowsRuntime]
$null = [Windows.Data.Pdf.PdfDocument, Windows.Data.Pdf, ContentType=WindowsRuntime]
$null = [Windows.Graphics.Imaging.BitmapEncoder, Windows.Graphics.Imaging, ContentType=WindowsRuntime]
$null = [Windows.Storage.Streams.InMemoryRandomAccessStream, Windows.Storage.Streams, ContentType=WindowsRuntime]
$null = [Windows.Data.Pdf.PdfPageRenderOptions, Windows.Data.Pdf, ContentType=WindowsRuntime]

# Select the single-argument AsTask overloads for IAsyncOperation<T> and IAsyncAction.
$methods = [System.WindowsRuntimeSystemExtensions].GetMethods() |
    Where-Object { $_.Name -eq 'AsTask' -and $_.GetParameters().Count -eq 1 }
$operationMethod = $methods | Where-Object { $_.GetParameters()[0].ParameterType.Name -like 'IAsyncOperation?1' }
$actionMethod = $methods | Where-Object { $_.GetParameters()[0].ParameterType.Name -eq 'IAsyncAction' }
function Get-OperationResult($operation, [Type]$resultType) {
    $task = $operationMethod.MakeGenericMethod($resultType).Invoke($null, @($operation))
    $task.GetAwaiter().GetResult()
}

$file = Get-OperationResult ([Windows.Storage.StorageFile]::GetFileFromPathAsync($env:EGO_PREVIEW_PDF)) ([Windows.Storage.StorageFile])
$pdf = Get-OperationResult ([Windows.Data.Pdf.PdfDocument]::LoadFromFileAsync($file)) ([Windows.Data.Pdf.PdfDocument])
$page = $pdf.GetPage(0)
$buffer = New-Object Windows.Storage.Streams.InMemoryRandomAccessStream
try {
    $options = New-Object Windows.Data.Pdf.PdfPageRenderOptions
    $options.BitmapEncoderId = [Windows.Graphics.Imaging.BitmapEncoder]::PngEncoderId
    # The WinRT renderer scales its destination dimensions by the display DPI.
    $dpi = [Windows.Graphics.Display.DisplayProperties, Windows.Graphics.Display, ContentType=WindowsRuntime]::LogicalDpi
    $options.DestinationWidth = [math]::Max(1, [math]::Round($page.Size.Width * 96 / $dpi))
    $render = $page.RenderToStreamAsync($buffer, $options)
    $actionMethod.Invoke($null, @($render)).GetAwaiter().GetResult()
    $buffer.Seek(0)
    $reader = [System.IO.WindowsRuntimeStreamExtensions]::AsStreamForRead($buffer)
    $output = [IO.File]::Create($env:EGO_PREVIEW_PNG)
    try { $reader.CopyTo($output) } finally { $output.Dispose(); $reader.Dispose() }
} finally {
    $buffer.Dispose()
    $page.Dispose()
}
`;

export async function rasterizePreview(pdfPath: string, pngPath: string, signal?: AbortSignal): Promise<void> {
  const options = { signal, timeout: 20_000, windowsHide: true };
  const input = resolve(pdfPath);
  const output = resolve(pngPath);
  if (process.platform === "win32") {
    await run("powershell.exe", ["-NoProfile", "-NonInteractive", "-EncodedCommand", Buffer.from(windowsRenderer, "utf16le").toString("base64")], {
      ...options,
      env: { ...process.env, EGO_PREVIEW_PDF: input, EGO_PREVIEW_PNG: output },
    });
    return;
  }
  if (process.platform === "darwin") {
    await run("/usr/bin/sips", ["-s", "format", "png", input, "--out", output], options);
    return;
  }
  throw new Error("Ego Lite 页面预览需要 Windows 或 macOS。");
}

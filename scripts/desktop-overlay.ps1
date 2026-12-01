param([switch]$CompileOnly)
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName PresentationFramework, PresentationCore, WindowsBase, System.Xaml, System.Windows.Forms
$wpf = 'PresentationFramework','PresentationCore','WindowsBase','System.Xaml' | ForEach-Object { [Reflection.Assembly]::LoadWithPartialName($_).Location }
Add-Type -LiteralPath (Join-Path $PSScriptRoot 'desktop-overlay.cs') -ReferencedAssemblies ($wpf + @('System.dll','System.Drawing.dll','System.Windows.Forms.dll','System.Xml.dll'))
[Alpha.Overlay]::Run((Join-Path $PSScriptRoot 'desktop-overlay.xaml'), $CompileOnly.IsPresent)

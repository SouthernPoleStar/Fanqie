# 生成安装包：dist\番茄阅读器-<版本>-setup.exe
# 依赖：已运行过 build.ps1（dist 里有完整程序）

$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent (Split-Path -Parent $MyInvocation.MyCommand.Path)
$dist = Join-Path $root 'dist'
$payload = Join-Path $dist 'payload.zip'
$setup = Join-Path $dist '番茄阅读器-1.4.7-setup.exe'

if (-not (Test-Path (Join-Path $dist 'FanqieReader.exe'))) {
  throw '请先运行 build.ps1 生成 dist'
}

Write-Host '打包安装载荷 ...'
if (Test-Path $payload) { Remove-Item $payload -Force }
$items = @(
  (Join-Path $dist 'FanqieReader.exe'),
  (Join-Path $dist 'WebView2Loader.dll'),
  (Join-Path $dist 'Microsoft.Web.WebView2.Core.dll'),
  (Join-Path $dist 'Microsoft.Web.WebView2.WinForms.dll'),
  (Join-Path $dist '使用说明.md'),
  (Join-Path $dist 'app')
) | Where-Object { Test-Path $_ }
Compress-Archive -Path $items -DestinationPath $payload -CompressionLevel Optimal
Write-Host ('  载荷 ' + [math]::Round((Get-Item $payload).Length / 1MB, 1) + ' MB')

Write-Host '编译安装程序 ...'
$csc = Join-Path $env:WINDIR 'Microsoft.NET\Framework64\v4.0.30319\csc.exe'
if (-not (Test-Path $csc)) { $csc = Join-Path $env:WINDIR 'Microsoft.NET\Framework\v4.0.30319\csc.exe' }
$zipAsm = Get-ChildItem (Join-Path $env:WINDIR 'Microsoft.NET\assembly\GAC_MSIL\System.IO.Compression') -Filter 'System.IO.Compression.dll' -Recurse | Select-Object -First 1 -ExpandProperty FullName
$zipFsAsm = Get-ChildItem (Join-Path $env:WINDIR 'Microsoft.NET\assembly\GAC_MSIL\System.IO.Compression.FileSystem') -Filter 'System.IO.Compression.FileSystem.dll' -Recurse | Select-Object -First 1 -ExpandProperty FullName

if (Test-Path $setup) { Remove-Item $setup -Force }
& $csc /nologo /target:winexe /platform:x64 /optimize+ `
  "/out:$setup" `
  "/win32icon:$root\build\icon.ico" `
  "/win32manifest:$root\installer\app.manifest" `
  "/resource:$payload,payload.zip" `
  "/r:$zipAsm" "/r:$zipFsAsm" `
  "/r:System.dll" "/r:System.Core.dll" "/r:System.Windows.Forms.dll" "/r:System.Drawing.dll" `
  "$root\installer\Installer.cs"

if (-not (Test-Path $setup)) { throw '编译失败' }
Remove-Item $payload -Force

Write-Host ''
Write-Host ('完成: ' + $setup + '  (' + [math]::Round((Get-Item $setup).Length / 1MB, 1) + ' MB)')

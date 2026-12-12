# 一次构建两样：程序目录（含免安装 zip）+ 安装包
# 用法：powershell -ExecutionPolicy Bypass -File tools\build-both.ps1
param(
  [switch]$SkipSetup
)

$ErrorActionPreference = 'Stop'
$root = Split-Path $PSScriptRoot
$dist = Join-Path $root 'dist'

Write-Host '=== [1/2] 构建程序目录 ===' -ForegroundColor Cyan
& (Join-Path $PSScriptRoot 'build.ps1')
if ($LASTEXITCODE -ne 0) { throw 'build.ps1 失败' }

if (-not $SkipSetup) {
  Write-Host '=== [2/2] 构建安装包 ===' -ForegroundColor Cyan
  & (Join-Path $PSScriptRoot 'build-setup.ps1')
  if ($LASTEXITCODE -ne 0) { throw 'build-setup.ps1 失败' }
}

Write-Host ''
Write-Host '=== 产物清单 ===' -ForegroundColor Green
Get-ChildItem $dist -File | Where-Object { $_.Extension -in '.exe', '.zip' } |
  Sort-Object Name |
  ForEach-Object {
    $h = (Get-FileHash $_.FullName -Algorithm SHA256).Hash.Substring(0, 16)
    '{0,-46} {1,8:N1} MB  sha256:{2}' -f $_.Name, ($_.Length / 1MB), $h
  }

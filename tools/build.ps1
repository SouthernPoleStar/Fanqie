# 打包脚本：生成可双击运行的 FanqieReader 目录 + zip
# 用法: pwsh -File tools\build.ps1

$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent (Split-Path -Parent $MyInvocation.MyCommand.Path)
$dist = Join-Path $root 'dist'
$app = Join-Path $dist 'app'
$lib = Join-Path $dist 'lib'

$node = $env:FQ_NODE
if (-not $node) {
  $cmd = Get-Command node -ErrorAction SilentlyContinue
  if ($cmd) { $node = $cmd.Source }
}
if (-not $node) { throw '未找到 node.exe：请安装 Node.js 或设置环境变量 FQ_NODE' }
$wv2 = $env:FQ_WV2
if (-not $wv2) {
  $local = Join-Path $root 'tools\wv2'
  if (Test-Path $local) { $wv2 = $local } else { $wv2 = Join-Path $env:TEMP 'wv2' }
}
if (-not (Test-Path "$wv2\lib\net462\Microsoft.Web.WebView2.Core.dll")) {
  throw '缺少 WebView2 SDK：请设置 FQ_WV2 指向解压后的 NuGet 包，或放到 tools\wv2'
}

Write-Host '清理 dist ...'
if (Test-Path $dist) { Remove-Item $dist -Recurse -Force }
New-Item -ItemType Directory -Force -Path $app, $lib, "$app\runtime", "$app\server", "$app\src", "$app\ui", "$app\resources", "$app\node_modules" | Out-Null

Write-Host '复制运行文件 ...'
Copy-Item $node "$app\runtime\node.exe"
Copy-Item "$root\server\server.js" "$app\server\server.js"
Copy-Item "$root\src\fanqie.js" "$app\src\fanqie.js"
Copy-Item "$root\src\store.js" "$app\src\store.js"
Copy-Item "$root\src\engine.js" "$app\src\engine.js"
Copy-Item "$root\resources\glyphmap.json" "$app\resources\glyphmap.json"
Copy-Item "$root\ui\*" "$app\ui\" -Recurse
Copy-Item "$root\node_modules\opentype.js" "$app\node_modules\opentype.js" -Recurse

Write-Host '复制内置语音 ...'
$ttsDir = Join-Path $root 'tools\tts'
if (Test-Path (Join-Path $ttsDir 'piper\piper.exe')) {
  New-Item -ItemType Directory -Force -Path "$app\tts" | Out-Null
  Copy-Item (Join-Path $ttsDir 'piper\*') "$app\tts\" -Recurse -Force
  if (Test-Path (Join-Path $ttsDir 'voices')) {
    New-Item -ItemType Directory -Force -Path "$app\tts\voices" | Out-Null
    Copy-Item (Join-Path $ttsDir 'voices\*') "$app\tts\voices\" -Recurse -Force
  }
  Write-Host ('  内置语音已打包: ' + [math]::Round((Get-ChildItem "$app\tts" -Recurse -File | Measure-Object Length -Sum).Sum / 1MB, 1) + ' MB')
} else {
  Write-Warning '未找到 tools\tts\piper，听书将回退到系统语音'
}

Write-Host '复制 Python 引擎 ...'
Copy-Item "$root\engine" "$app\engine" -Recurse
$pyZip = $env:FQ_PYEMBED
if (-not $pyZip) { $pyZip = Join-Path $root 'tools\python-embed.zip' }
if (Test-Path $pyZip) {
  if (Test-Path "$app\python") { Remove-Item "$app\python" -Recurse -Force }
  Expand-Archive -Path $pyZip -DestinationPath "$app\python" -Force
} elseif (Test-Path "$app\python\python.exe") {
  Write-Host '  (沿用已有 python 目录)'
} else {
  Write-Warning '缺少 tools\python-embed.zip，正文将回退到网页解析'
}

Write-Host '复制 WebView2 运行库 ...'
Copy-Item "$wv2\lib\net462\Microsoft.Web.WebView2.Core.dll" $lib
Copy-Item "$wv2\lib\net462\Microsoft.Web.WebView2.WinForms.dll" $lib
Copy-Item "$wv2\runtimes\win-x64\native\WebView2Loader.dll" $dist
Copy-Item "$wv2\lib\net462\Microsoft.Web.WebView2.Core.dll" $dist
Copy-Item "$wv2\lib\net462\Microsoft.Web.WebView2.WinForms.dll" $dist

Write-Host '编译 C# 外壳 ...'
$csc = Join-Path $env:WINDIR 'Microsoft.NET\Framework64\v4.0.30319\csc.exe'
if (-not (Test-Path $csc)) { $csc = Join-Path $env:WINDIR 'Microsoft.NET\Framework\v4.0.30319\csc.exe' }
$speech = Get-ChildItem (Join-Path $env:WINDIR 'Microsoft.NET\assembly\GAC_MSIL\System.Speech') -Filter 'System.Speech.dll' -Recurse -ErrorAction SilentlyContinue | Select-Object -First 1 -ExpandProperty FullName
if (-not $speech) { throw '未找到 System.Speech.dll（.NET Framework 4.x）' }
& $csc /nologo /target:winexe /platform:x64 /optimize+ `
  "/out:$dist\FanqieReader.exe" `
  "/win32icon:$root\build\icon.ico" `
  "/win32manifest:$root\host\app.manifest" `
  "/r:$lib\Microsoft.Web.WebView2.Core.dll" `
  "/r:$lib\Microsoft.Web.WebView2.WinForms.dll" `
  "/r:$speech" `
  "/r:System.Security.dll" "/r:System.dll" "/r:System.Core.dll" "/r:System.Windows.Forms.dll" "/r:System.Drawing.dll" `
  "$root\host\Program.cs" "$root\host\Chrome.cs"
if (-not (Test-Path "$dist\FanqieReader.exe")) { throw '编译失败' }

Write-Host '打包 zip ...'
Copy-Item "$root\README.md" "$dist\使用说明.md" -Force
$zip = Join-Path $dist 'FanqieReader.zip'
Compress-Archive -Path "$dist\FanqieReader.exe", "$dist\WebView2Loader.dll", "$dist\Microsoft.Web.WebView2.Core.dll", "$dist\Microsoft.Web.WebView2.WinForms.dll", "$dist\app", "$dist\使用说明.md" -DestinationPath $zip -CompressionLevel Optimal

Write-Host ''
Write-Host ('完成: ' + $dist)
Get-ChildItem $dist | Select-Object Name, @{n = 'MB'; e = { [math]::Round($_.Length / 1MB, 1) } } | Format-Table -AutoSize

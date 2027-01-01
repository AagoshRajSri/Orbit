param(
  [Parameter(Mandatory=$true)][string]$WebViewSdk,
  [Parameter(Mandatory=$true)][string]$QrSdk,
  [Parameter(Mandatory=$true)][string]$SigningThumbprint,
  [string]$OutputDirectory = "$PSScriptRoot/../../../test-results/native",
  [string]$SignTool = "${env:ProgramFiles(x86)}/Windows Kits/10/bin/10.0.26100.0/x64/signtool.exe"
)
$ErrorActionPreference = 'Stop'
$compiler = "$env:WINDIR/Microsoft.NET/Framework64/v4.0.30319/csc.exe"
$dir = (New-Item -ItemType Directory -Path $OutputDirectory -Force).FullName
$payload = (New-Item -ItemType Directory -Path "$dir/payload" -Force).FullName
Copy-Item "$WebViewSdk/lib/net462/Microsoft.Web.WebView2.Core.dll" -Destination $payload
Copy-Item "$WebViewSdk/lib/net462/Microsoft.Web.WebView2.WinForms.dll" -Destination $payload
Copy-Item "$WebViewSdk/runtimes/win-x64/native/WebView2Loader.dll" -Destination $payload
Copy-Item "$WebViewSdk/LICENSE.txt" -Destination "$payload/WebView2-License.txt"
Copy-Item "$WebViewSdk/NOTICE.txt" -Destination "$payload/WebView2-Notice.txt"
Copy-Item "$QrSdk/lib/net48/zxing.dll" -Destination $payload
Copy-Item "$PSScriptRoot/../THIRD-PARTY.txt" -Destination "$payload/Orbit-Third-Party.txt"

function Invoke-BuildTool($ToolPath, $ToolArguments) {
    $windowsArguments = $ToolArguments | ForEach-Object { if ($_ -match '^[A-Za-z]:[\\/]|:[A-Za-z]:[\\/]') { $_.Substring(0, $_.IndexOf(':')+1) + $_.Substring($_.IndexOf(':')+1).Replace('/','\') } else { $_ } }
  & $ToolPath @windowsArguments
  if ($LASTEXITCODE -ne 0) { throw "Build tool failed with exit code $LASTEXITCODE" }
}

# ICO containers support PNG-formatted icons. Use a 256px image for the Windows shell.
Add-Type -AssemblyName System.Drawing
$image = [System.Drawing.Image]::FromFile((Resolve-Path "$PSScriptRoot/../../web/orbit.png"))
$bitmap = [System.Drawing.Bitmap]::new($image, 256, 256)
$png = [IO.MemoryStream]::new()
try {
  $bitmap.Save($png, [System.Drawing.Imaging.ImageFormat]::Png)
  $ico = [IO.BinaryWriter]::new([IO.File]::Create("$payload/Orbit.ico"))
  try {
    $ico.Write([uint16]0)
    $ico.Write([uint16]1)
    $ico.Write([uint16]1)
    $ico.Write([uint32]0)
    $ico.Write([uint16]1)
    $ico.Write([uint16]32)
    $ico.Write([uint32]$png.Length)
    $ico.Write([uint32]22)
    $ico.Write($png.ToArray())
  } finally { $ico.Dispose() }
} finally {
  $png.Dispose()
  $bitmap.Dispose()
  $image.Dispose()
}

$assets = @("index.html", "direct.css", "direct.js") | ForEach-Object {
  "/resource:$PSScriptRoot/../direct/$_,Orbit.Direct.$_"
}
$assets += @("app.css", "orbit.png") | ForEach-Object {
  "/resource:$PSScriptRoot/../../web/$_,Orbit.Direct.$_"
}
Invoke-BuildTool $compiler (@('/nologo','/target:winexe','/platform:x64',"/out:$payload/Orbit.exe",
  "/win32icon:$payload/Orbit.ico",'/r:System.Windows.Forms.dll','/r:System.Drawing.dll',
  "/r:$payload/Microsoft.Web.WebView2.Core.dll","/r:$payload/Microsoft.Web.WebView2.WinForms.dll",
  "/r:$payload/zxing.dll",
  (Join-Path $PSScriptRoot "OrbitWindow.cs"),
  (Join-Path $PSScriptRoot "DirectWindow.cs"),
  (Join-Path $PSScriptRoot "DirectSession.cs")) + $assets)
Invoke-BuildTool $SignTool @('sign','/fd','sha256','/sha1',$SigningThumbprint,"$payload/Orbit.exe")
$files = 'Orbit.exe','Microsoft.Web.WebView2.Core.dll','Microsoft.Web.WebView2.WinForms.dll','WebView2Loader.dll',
  'WebView2-License.txt','WebView2-Notice.txt','zxing.dll','Orbit-Third-Party.txt'
$resources = $files | ForEach-Object { "/resource:$payload/$_,$_" }
Invoke-BuildTool $compiler (@('/nologo','/target:winexe','/platform:x64',"/out:$dir/Orbit-Windows-x64-Setup.exe",
  "/win32icon:$payload/Orbit.ico",'/r:System.Windows.Forms.dll','/r:Microsoft.CSharp.dll',
  (Join-Path $PSScriptRoot "OrbitSetup.cs")) + $resources)
Invoke-BuildTool $SignTool @('sign','/fd','sha256','/sha1',$SigningThumbprint,"$dir/Orbit-Windows-x64-Setup.exe")

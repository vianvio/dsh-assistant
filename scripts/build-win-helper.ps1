param(
  [string]$OutPath = ""
)

$ErrorActionPreference = "Stop"

$ScriptDir = Split-Path -Parent $MyInvocation.MyCommand.Path
$RepoRoot = Resolve-Path (Join-Path $ScriptDir "..")
$SourceFile = Join-Path $RepoRoot "native-win\Program.cs"
if ([string]::IsNullOrWhiteSpace($OutPath)) {
  $OutPath = Join-Path $RepoRoot "runtime\bin\win32\dsh-assistant-helper.exe"
}

$OutDir = Split-Path -Parent $OutPath
if (!(Test-Path $OutDir)) {
  New-Item -ItemType Directory -Path $OutDir -Force | Out-Null
}

$FrameworkDir = Join-Path $env:WINDIR "Microsoft.NET\Framework64\v4.0.30319"
$Csc = Join-Path $FrameworkDir "csc.exe"
if (!(Test-Path $Csc)) {
  $FrameworkDir = Join-Path $env:WINDIR "Microsoft.NET\Framework\v4.0.30319"
  $Csc = Join-Path $FrameworkDir "csc.exe"
}
if (!(Test-Path $Csc)) {
  throw "NET Framework 4.x csc.exe not found; cannot build Windows pet helper"
}

$WpfDir = Join-Path $FrameworkDir "WPF"
$Args = @(
  "/nologo",
  "/target:winexe",
  "/optimize+",
  "/utf8output",
  "/codepage:65001",
  "/platform:anycpu",
  "/out:$OutPath",
  "/r:$WpfDir\PresentationCore.dll",
  "/r:$WpfDir\PresentationFramework.dll",
  "/r:$WpfDir\WindowsBase.dll",
  "/r:$FrameworkDir\System.Xaml.dll",
  "/r:$FrameworkDir\System.Web.Extensions.dll",
  "/r:$FrameworkDir\System.Core.dll",
  "/r:$FrameworkDir\System.dll",
  $SourceFile
)

Write-Host "Compiling Windows pet helper with $Csc ..."
& $Csc @Args
if ($LASTEXITCODE -ne 0) {
  throw "csc.exe failed with exitCode=$LASTEXITCODE"
}

$SizeKb = [Math]::Round((Get-Item $OutPath).Length / 1024, 1)
Write-Host "Built: $OutPath ($SizeKb KB)"

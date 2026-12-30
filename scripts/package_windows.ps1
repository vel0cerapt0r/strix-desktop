#Requires -Version 5.1
<#
.SYNOPSIS
    Package the built Strix Windows exe into a versioned zip.

.EXAMPLE
    pwsh -NoProfile -File scripts/package_windows.ps1 -Exe dist\strix.exe
#>
[CmdletBinding()]
param(
    [string]$Exe = "dist\strix.exe"
)

$ErrorActionPreference = "Stop"

if (-not (Test-Path -LiteralPath $Exe)) {
    throw "not found: $Exe"
}

$VERSION = (Select-String -Path pyproject.toml -Pattern '^version = "([^"]+)"').Matches[0].Groups[1].Value
New-Item -ItemType Directory -Force -Path dist\release, build\package | Out-Null
Copy-Item -LiteralPath $Exe -Destination build\package\strix.exe -Force
Compress-Archive -Path build\package\strix.exe -DestinationPath "dist\release\strix-$VERSION-windows-x86_64.zip" -Force
Get-ChildItem dist\release

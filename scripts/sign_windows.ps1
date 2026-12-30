#Requires -Version 5.1
<#
.SYNOPSIS
    Sign the built Strix Windows exe with a code-signing certificate.

.DESCRIPTION
    Reads the certificate from two environment variables:
      WIN_CERT_PFX_BASE64  base64 text of a .pfx file
      WIN_CERT_PASSWORD    password of the .pfx file
    Exits with an error when either value is missing.

.EXAMPLE
    pwsh -NoProfile -File scripts/sign_windows.ps1 -Exe dist\strix.exe
#>
[CmdletBinding()]
param(
    [string]$Exe = "dist\strix.exe"
)

$ErrorActionPreference = "Stop"

$b64 = $env:WIN_CERT_PFX_BASE64
$password = $env:WIN_CERT_PASSWORD
if ([string]::IsNullOrEmpty($b64) -or [string]::IsNullOrEmpty($password)) {
    throw "WIN_CERT_PFX_BASE64 and WIN_CERT_PASSWORD are required"
}
if (-not (Test-Path -LiteralPath $Exe)) {
    throw "not found: $Exe"
}

$tempDir = if ($env:RUNNER_TEMP) { $env:RUNNER_TEMP } else { [IO.Path]::GetTempPath() }
$pfx = Join-Path $tempDir "strix-sign.pfx"
[IO.File]::WriteAllBytes($pfx, [Convert]::FromBase64String($b64))

try {
    $signtool = Get-ChildItem "${env:ProgramFiles(x86)}\Windows Kits\10\bin\*\x64\signtool.exe" -ErrorAction SilentlyContinue |
        Sort-Object FullName -Descending | Select-Object -First 1
    if (-not $signtool) {
        throw "signtool.exe not found"
    }
    & $signtool.FullName sign /fd SHA256 /td SHA256 /tr http://timestamp.digicert.com /f $pfx /p $password $Exe
    if ($LASTEXITCODE -ne 0) {
        throw "signtool failed with exit code $LASTEXITCODE"
    }
} finally {
    Remove-Item -Force -LiteralPath $pfx -ErrorAction SilentlyContinue
}

Get-AuthenticodeSignature $Exe | Format-List Status, SignerCertificate

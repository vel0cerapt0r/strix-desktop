#Requires -Version 5.1
<#
.SYNOPSIS
    Sign the built Strix Windows exe with a code-signing certificate.

.DESCRIPTION
    Reads the certificate from two environment variables:
      WIN_CERT_PFX_BASE64  base64 text of a .pfx file
      WIN_CERT_PASSWORD    password of the .pfx file

    When either value is missing, the script prints a warning and exits 0
    so the build stays unsigned. When signing runs, it checks that the exe
    has a signature from the certificate and fails on other errors. A
    self-signed certificate is not trusted on this machine, so a status of
    UnknownError or NotTrusted is accepted with a warning.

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
    Write-Host "::warning::Code-signing certificate is not configured. Set WIN_CERT_PFX_BASE64 and WIN_CERT_PASSWORD to sign the exe."
    Write-Host "Skipping signing: the exe will be unsigned."
    exit 0
}
if (-not (Test-Path -LiteralPath $Exe)) {
    throw "not found: $Exe"
}

$tempDir = if ($env:RUNNER_TEMP) { $env:RUNNER_TEMP } else { [IO.Path]::GetTempPath() }
$pfx = Join-Path $tempDir "strix-sign.pfx"
try {
    [IO.File]::WriteAllBytes($pfx, [Convert]::FromBase64String($b64))
} catch {
    throw "WIN_CERT_PFX_BASE64 is not valid base64: $($_.Exception.Message)"
}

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

$sig = Get-AuthenticodeSignature -LiteralPath $Exe
$sig | Format-List Status, StatusMessage, SignerCertificate
if (-not $sig.SignerCertificate) {
    throw "the exe has no signature: $($sig.Status) $($sig.StatusMessage)"
}
if ($sig.Status -notin @("Valid", "UnknownError", "NotTrusted")) {
    throw "signature is not valid: $($sig.Status) $($sig.StatusMessage)"
}
if ($sig.Status -ne "Valid") {
    Write-Host "::warning::The signature is present but this machine does not trust the certificate (self-signed). Users must import the public certificate to trust it."
}
Write-Host "Signed: $Exe"

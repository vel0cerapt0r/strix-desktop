#Requires -Version 5.1
<#
.SYNOPSIS
    Short smoke test for a built Strix Windows exe.

.DESCRIPTION
    Checks that the exe answers on the command line and that `strix gui` starts
    the local web UI. The desktop window and the tray icon cannot be checked from
    a script, so this test only proves that the process starts and serves pages.

.EXAMPLE
    pwsh -NoProfile -File scripts/smoke_windows.ps1 -Exe dist\strix.exe
#>
[CmdletBinding()]
param(
    [string]$Exe = "dist\strix.exe",
    [int]$Port = 8731,
    [int]$TimeoutSeconds = 120
)

$ErrorActionPreference = "Stop"

function Fail([string]$Message) {
    Write-Host "FAIL: $Message"
    exit 1
}

if (-not (Test-Path -LiteralPath $Exe)) {
    Fail "not found: $Exe"
}

$ExePath = (Resolve-Path -LiteralPath $Exe).Path
Write-Host "exe: $ExePath ($((Get-Item -LiteralPath $ExePath).Length) bytes)"

# 1. The exe answers and lists the gui command.
$help = (& $ExePath --help 2>&1 | Out-String)
if ($LASTEXITCODE -ne 0) {
    Fail "strix --help exited with $LASTEXITCODE`n$help"
}
if ($help -notmatch "\bgui\b") {
    Fail "help text has no gui command`n$help"
}
Write-Host "ok: strix --help"

# 2. The gui command parses its own options.
$guiHelp = (& $ExePath gui --help 2>&1 | Out-String)
if ($LASTEXITCODE -ne 0) {
    Fail "strix gui --help exited with $LASTEXITCODE`n$guiHelp"
}
foreach ($option in @("--host", "--port", "--no-open")) {
    if ($guiHelp -notmatch [regex]::Escape($option)) {
        Fail "gui help has no $option`n$guiHelp"
    }
}
Write-Host "ok: strix gui --help"

# 3. The web UI starts and serves its page.
$outLog = Join-Path $env:TEMP "strix-smoke.out.log"
$errLog = Join-Path $env:TEMP "strix-smoke.err.log"
Remove-Item -LiteralPath $outLog, $errLog -ErrorAction SilentlyContinue

$proc = Start-Process -FilePath $ExePath `
    -ArgumentList @("gui", "--host", "127.0.0.1", "--port", "$Port", "--no-open") `
    -PassThru `
    -RedirectStandardOutput $outLog `
    -RedirectStandardError $errLog

$deadline = (Get-Date).AddSeconds($TimeoutSeconds)
$served = $false
try {
    while ((Get-Date) -lt $deadline) {
        Start-Sleep -Seconds 2
        if ($proc.HasExited) { break }
        try {
            $response = Invoke-WebRequest -Uri "http://127.0.0.1:$Port/" -UseBasicParsing -TimeoutSec 5
            if ($response.StatusCode -eq 200) {
                $served = $true
                break
            }
        } catch {
            # The server needs a moment to bind; keep polling until the deadline.
        }
    }
} finally {
    if (-not $proc.HasExited) {
        Stop-Process -Id $proc.Id -Force -ErrorAction SilentlyContinue
    }
}

$stdout = Get-Content -LiteralPath $outLog -Raw -ErrorAction SilentlyContinue
$stderr = Get-Content -LiteralPath $errLog -Raw -ErrorAction SilentlyContinue
if ($stderr) { Write-Host "--- stderr ---`n$stderr" }

if (-not $served) {
    Write-Host "--- stdout ---`n$stdout"
    Fail "the web UI did not answer on port $Port"
}
if ($stdout -notmatch "Strix web UI:") {
    Write-Host "--- stdout ---`n$stdout"
    Fail "the exe did not print its web UI address"
}
Write-Host "ok: strix gui serves http://127.0.0.1:$Port/"
Write-Host "note: the desktop window and the tray icon are not checked by this script"
Write-Host "PASS"

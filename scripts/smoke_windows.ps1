#Requires -Version 5.1
<#
.SYNOPSIS
    Short smoke test for a built Strix Windows exe.

.DESCRIPTION
    Checks that the exe answers on the command line, that the frozen bundle can
    import the Windows tray dependencies, and that `strix gui` starts the local
    web UI and authorizes a session through its printed URL. The desktop window
    and the tray icon itself cannot be checked from a script.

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

# 0. The frozen bundle can import the optional Windows tray dependencies.
$env:STRIX_CHECK_TRAY = "1"
$trayOut = (& $ExePath 2>&1 | Out-String)
$trayExit = $LASTEXITCODE
Remove-Item Env:\STRIX_CHECK_TRAY -ErrorAction SilentlyContinue
if ($trayExit -ne 0) {
    Fail "tray dependency check exited with $trayExit`n$trayOut"
}
if ($trayOut -notmatch "tray ok") {
    Fail "tray dependencies are not available in the bundle`n$trayOut"
}
Write-Host "ok: tray dependencies import"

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
        # Keep the process alive for the authorized-URL checks below.
    }
}

$stdout = Get-Content -LiteralPath $outLog -Raw -ErrorAction SilentlyContinue
$stderr = Get-Content -LiteralPath $errLog -Raw -ErrorAction SilentlyContinue
if ($stderr) { Write-Host "--- stderr ---`n$stderr" }

if (-not $served) {
    Write-Host "--- stdout ---`n$stdout"
    if (-not $proc.HasExited) { Stop-Process -Id $proc.Id -Force -ErrorAction SilentlyContinue }
    Fail "the web UI did not answer on port $Port"
}
if ($stdout -notmatch "Strix web UI:") {
    Write-Host "--- stdout ---`n$stdout"
    if (-not $proc.HasExited) { Stop-Process -Id $proc.Id -Force -ErrorAction SilentlyContinue }
    Fail "the exe did not print its web UI address"
}
Write-Host "ok: strix gui serves http://127.0.0.1:$Port/"

# 4. The authorized URL printed by the process actually authorizes a session.
if ($stdout -notmatch "Strix web UI:\s*(\S+)") {
    if (-not $proc.HasExited) { Stop-Process -Id $proc.Id -Force -ErrorAction SilentlyContinue }
    Fail "could not parse the authorized web UI URL`n$stdout"
}
$authUrl = $Matches[1].Trim()
if ($authUrl -notmatch "^http://127\.0\.0\.1:$Port/\?token=") {
    if (-not $proc.HasExited) { Stop-Process -Id $proc.Id -Force -ErrorAction SilentlyContinue }
    Fail "authorized URL does not point at port $Port`n$authUrl"
}

$session = $null
try {
    $authResp = Invoke-WebRequest -Uri $authUrl -UseBasicParsing -SessionVariable session -TimeoutSec 10
    if ($authResp.StatusCode -ne 200) {
        throw "status $($authResp.StatusCode)"
    }
} catch {
    if (-not $proc.HasExited) { Stop-Process -Id $proc.Id -Force -ErrorAction SilentlyContinue }
    Fail "authorized URL did not answer with HTTP 200`n$_"
}

# The session cookie minted by the authorized URL must unlock a protected endpoint.
try {
    $setupResp = Invoke-WebRequest -Uri "http://127.0.0.1:$Port/api/setup" -UseBasicParsing -WebSession $session -TimeoutSec 10
    if ($setupResp.StatusCode -ne 200) {
        throw "status $($setupResp.StatusCode)"
    }
    if ($setupResp.Content -notmatch "setup_mode") {
        throw "unexpected body: $($setupResp.Content)"
    }
} catch {
    if (-not $proc.HasExited) { Stop-Process -Id $proc.Id -Force -ErrorAction SilentlyContinue }
    Fail "authorized session did not unlock /api/setup`n$_"
}
Write-Host "ok: authorized URL mints a working session"

# A caller without the session capability must still be rejected.
$anonStatus = 0
try {
    $anonResp = Invoke-WebRequest -Uri "http://127.0.0.1:$Port/api/setup" -UseBasicParsing -TimeoutSec 10
    $anonStatus = [int]$anonResp.StatusCode
} catch {
    if ($_.Exception.Response) {
        $anonStatus = [int]$_.Exception.Response.StatusCode
    } else {
        $anonStatus = 0
    }
}
if ($anonStatus -ne 403) {
    if (-not $proc.HasExited) { Stop-Process -Id $proc.Id -Force -ErrorAction SilentlyContinue }
    Fail "unauthorized /api/setup returned $anonStatus instead of 403"
}
Write-Host "ok: unauthorized requests are rejected"

# Stop the server through its own API so it releases its instance file,
# then make sure the port is free before the next start.
try {
    Invoke-WebRequest -Uri "http://127.0.0.1:$Port/api/shutdown" -Method Post -ContentType "application/json" `
        -Body "{}" -UseBasicParsing -WebSession $session -TimeoutSec 10 | Out-Null
} catch {
    # Older builds or an already stopped server: fall through to the force stop.
}
if (-not $proc.WaitForExit(15000)) {
    Stop-Process -Id $proc.Id -Force -ErrorAction SilentlyContinue
    $null = $proc.WaitForExit(10000)
}
$freeDeadline = (Get-Date).AddSeconds(15)
while ((Get-Date) -lt $freeDeadline) {
    $stillUp = $false
    try {
        Invoke-WebRequest -Uri "http://127.0.0.1:$Port/" -UseBasicParsing -TimeoutSec 2 | Out-Null
        $stillUp = $true
    } catch {
        $stillUp = $false
    }
    if (-not $stillUp) { break }
    Start-Sleep -Seconds 1
}

# 5. With outbound network blocked, the UI still starts and answers.
$offlinePort = $Port + 1
$offlineOutLog = Join-Path $env:TEMP "strix-smoke-offline.out.log"
$offlineErrLog = Join-Path $env:TEMP "strix-smoke-offline.err.log"
Remove-Item -LiteralPath $offlineOutLog, $offlineErrLog -ErrorAction SilentlyContinue
$proxyNames = @("HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "http_proxy", "https_proxy", "all_proxy", "NO_PROXY", "no_proxy", "STRIX_TELEMETRY")
$savedEnv = @{}
foreach ($name in $proxyNames) {
    $savedEnv[$name] = [Environment]::GetEnvironmentVariable($name, "Process")
}
$offlineProc = $null
$offlineError = $null
try {
    foreach ($name in @("HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "http_proxy", "https_proxy", "all_proxy")) {
        Set-Item -Path "Env:$name" -Value "http://127.0.0.1:9"
    }
    $env:NO_PROXY = "127.0.0.1,localhost"
    $env:no_proxy = "127.0.0.1,localhost"
    $env:STRIX_TELEMETRY = "false"

    $offlineProc = Start-Process -FilePath $ExePath `
        -ArgumentList @("gui", "--host", "127.0.0.1", "--port", "$offlinePort", "--no-open") `
        -PassThru `
        -RedirectStandardOutput $offlineOutLog `
        -RedirectStandardError $offlineErrLog

    $offlineDeadline = (Get-Date).AddSeconds(60)
    $offlineServed = $false
    while ((Get-Date) -lt $offlineDeadline) {
        Start-Sleep -Seconds 2
        if ($offlineProc.HasExited) { break }
        try {
            $resp = Invoke-WebRequest -Uri "http://127.0.0.1:$offlinePort/" -UseBasicParsing -TimeoutSec 5
            if ($resp.StatusCode -eq 200) { $offlineServed = $true; break }
        } catch {
            # Keep polling until the deadline.
        }
    }
    $offlineStdout = Get-Content -LiteralPath $offlineOutLog -Raw -ErrorAction SilentlyContinue
    if (-not $offlineServed) {
        $offlineError = "the web UI did not answer with outbound network blocked`n$offlineStdout"
    } elseif ($offlineStdout -notmatch "Strix web UI:\s*(\S+)") {
        $offlineError = "the exe did not print its web UI address with outbound network blocked`n$offlineStdout"
    } else {
        $offlineUrl = $Matches[1].Trim()
        if ($offlineUrl -notmatch "^http://127\.0\.0\.1:$offlinePort/\?token=") {
            $offlineError = "offline URL does not point at port $offlinePort`n$offlineUrl"
        } else {
            try {
                $offlineSession = $null
                $offlineAuth = Invoke-WebRequest -Uri $offlineUrl -UseBasicParsing -SessionVariable offlineSession -TimeoutSec 10
                if ($offlineAuth.StatusCode -ne 200) { throw "status $($offlineAuth.StatusCode)" }
                $offlineSetup = Invoke-WebRequest -Uri "http://127.0.0.1:$offlinePort/api/setup" -UseBasicParsing -WebSession $offlineSession -TimeoutSec 10
                if ($offlineSetup.StatusCode -ne 200) { throw "status $($offlineSetup.StatusCode)" }
                if ($offlineSetup.Content -notmatch "setup_mode") { throw "unexpected body" }
            } catch {
                $offlineError = "the UI did not authorize a session with outbound network blocked`n$_"
            }
        }
    }
} finally {
    if ($offlineProc -and -not $offlineProc.HasExited) {
        Stop-Process -Id $offlineProc.Id -Force -ErrorAction SilentlyContinue
    }
    foreach ($name in $proxyNames) {
        if ($null -eq $savedEnv[$name]) {
            Remove-Item "Env:$name" -ErrorAction SilentlyContinue
        } else {
            Set-Item -Path "Env:$name" -Value $savedEnv[$name]
        }
    }
}
if ($offlineError) {
    Fail $offlineError
}
Write-Host "ok: the web UI starts with outbound network blocked"

Write-Host "note: the desktop window and the tray icon are not checked by this script"
Write-Host "PASS"

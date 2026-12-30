Desktop UI mode for Strix: run scans from a local browser page instead of a terminal.

## Features

- `strix gui` serves the local web UI and opens it in the browser. Options: `--host`, `--port`, `--no-open`.
- Start a scan from the page: target, instruction, model.
- Follow a live scan, steer it, and browse past runs.
- Credential settings, scan presets, a scan queue, and run downloads.
- Diagnostics page for the local environment.
- Optional Windows tray icon: open the window, stop the scan, quit.
- Builds for Windows, Linux (AppImage and tar.gz), and macOS (Intel).

## Changes in __VERSION__

- Fixed the Windows exe and CLI start, which failed on a missing import.
- The web UI now reports setup command errors and timeouts instead of dropping the request.
- Stopping a scan no longer waits forever when the scan does not stop.
- The release now ships `SHA256SUMS` for every asset and a Linux AppImage.

## Notes

- Needs Python 3.12+ and Docker, same as the Strix CLI.
- The viewer bundle ships inside the package, so Node.js is not needed to run it.

**Full Changelog**: https://github.com/vel0cerapt0r/strix-desktop/commits/v__VERSION__

## Known limitations

- The Windows exe is signed with a self-signed certificate. Windows does not trust it until you import `strix-windows-codesign.cer` into the trusted stores. SmartScreen can still show a warning. Check the file hash against `SHA256SUMS`.
- The Windows smoke test checks the command line, the tray imports, the web UI, the authorized URL, and offline start. It does not check the desktop window or the tray icon. Check those by hand.
- The macOS build is Intel (x86_64) and is not signed or notarized. On Apple Silicon it needs Rosetta 2. macOS Gatekeeper can block it. Open it with Right-click > Open.
- To run the AppImage on Linux, FUSE is needed. Without FUSE, run it with `--appimage-extract-and-run`.
- Docker and an API key for the selected model are needed before a scan can start.

## Windows code signing (self-signed)

The Windows exe is signed with the project's self-signed code-signing certificate. The public certificate is `strix-windows-codesign.cer` in the Assets section.

To trust the publisher on your Windows computer, run these commands in PowerShell in the folder with `strix-windows-codesign.cer`:

```powershell
Import-Certificate -FilePath .\strix-windows-codesign.cer -CertStoreLocation Cert:\CurrentUser\Root
Import-Certificate -FilePath .\strix-windows-codesign.cer -CertStoreLocation Cert:\CurrentUser\TrustedPublisher
```

After that, `Get-AuthenticodeSignature .\strix.exe` shows `Valid`. A self-signed certificate does not give SmartScreen reputation. Windows can still show a warning, and antivirus programs can still flag the file.

## Checksums

Download `SHA256SUMS` from the Assets section of this release. It contains the SHA-256 hashes of every file in this release.

Put `SHA256SUMS` in the same folder as the downloaded files.

**Linux:**

```bash
sha256sum -c SHA256SUMS
```

**Windows (PowerShell):**

```powershell
Get-FileHash .\strix-__VERSION__-windows-x86_64.zip -Algorithm SHA256
```

Compare the `Hash` value with the matching line in `SHA256SUMS`. Both must be the same.

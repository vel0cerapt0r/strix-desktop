#!/usr/bin/env bash
# Package a built Strix binary for Linux or macOS.
#
# Usage: bash scripts/package_unix.sh <target> [appimage]
#   target     for example linux-x86_64, macos-arm64, macos-x86_64
#   appimage   also build a Linux AppImage (x86_64 only)
#
# Reads the binary from $STRIX_BIN (default: dist/strix) and writes the files
# to dist/release.

set -euo pipefail

TARGET="${1:?usage: package_unix.sh <target> [appimage]}"
WITH_APPIMAGE="${2:-}"
BIN="${STRIX_BIN:-dist/strix}"

VERSION="$(sed -n 's/^version = "\(.*\)"/\1/p' pyproject.toml | head -1)"
[ -n "${VERSION}" ] || { echo "FAIL: version not found in pyproject.toml"; exit 1; }
[ -f "${BIN}" ] || { echo "FAIL: binary not found: ${BIN}"; exit 1; }

NAME="strix-${VERSION}-${TARGET}"
mkdir -p dist/release
cp "${BIN}" "dist/release/${NAME}"
chmod +x "dist/release/${NAME}"
tar -C dist/release -czf "dist/release/${NAME}.tar.gz" "${NAME}"
rm "dist/release/${NAME}"

if [ "${WITH_APPIMAGE}" = "appimage" ]; then
    rm -rf build/AppDir
    mkdir -p build/AppDir/usr/bin
    cp "${BIN}" build/AppDir/usr/bin/strix
    cp strix/interface/viewer/static/logo.png build/AppDir/strix.png
    cat > build/AppDir/strix.desktop <<'EOF'
[Desktop Entry]
Type=Application
Name=Strix
Comment=Local web UI for Strix scans
Exec=strix gui
Icon=strix
Terminal=false
Categories=Network;Security;
EOF
    cat > build/AppDir/AppRun <<'EOF'
#!/bin/sh
HERE="$(dirname "$(readlink -f "$0")")"
exec "$HERE/usr/bin/strix" gui "$@"
EOF
    chmod +x build/AppDir/AppRun
    if [ ! -x build/appimagetool.AppImage ]; then
        curl -fsSL -o build/appimagetool.AppImage \
            https://github.com/AppImage/appimagetool/releases/download/continuous/appimagetool-x86_64.AppImage
        chmod +x build/appimagetool.AppImage
    fi
    ARCH=x86_64 build/appimagetool.AppImage --appimage-extract-and-run build/AppDir \
        "dist/release/${NAME}.AppImage"
fi

ls -l dist/release

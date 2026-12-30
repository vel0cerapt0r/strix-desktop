#!/usr/bin/env bash
# Smoke test for a built Strix binary on Linux and macOS.
#
# Checks that the binary answers on the command line, that `strix gui` starts
# the local web UI, that the printed authorized URL mints a session, and that
# the UI still starts when outbound network access is blocked.
#
# Usage: bash scripts/smoke_unix.sh [path/to/strix] [port]

set -euo pipefail

EXE="${1:-dist/strix}"
PORT="${2:-8731}"
TIMEOUT="${STRIX_SMOKE_TIMEOUT:-120}"
WORK="$(mktemp -d)"
PID=""
OFFLINE_PID=""

fail() {
    echo "FAIL: $*"
    exit 1
}

cleanup() {
    if [ -n "${PID}" ]; then kill "${PID}" 2>/dev/null || true; fi
    if [ -n "${OFFLINE_PID}" ]; then kill "${OFFLINE_PID}" 2>/dev/null || true; fi
    rm -rf "${WORK}"
}
trap cleanup EXIT

[ -f "${EXE}" ] || fail "not found: ${EXE}"
EXE="$(cd "$(dirname "${EXE}")" && pwd)/$(basename "${EXE}")"
echo "exe: ${EXE} ($(wc -c < "${EXE}") bytes)"

# 1. The binary answers and lists the gui command.
"${EXE}" --help > "${WORK}/help.txt" 2>&1 || { cat "${WORK}/help.txt"; fail "strix --help failed"; }
grep -qw "gui" "${WORK}/help.txt" || { cat "${WORK}/help.txt"; fail "help text has no gui command"; }
echo "ok: strix --help"

# 2. The gui command parses its own options.
"${EXE}" gui --help > "${WORK}/gui-help.txt" 2>&1 || { cat "${WORK}/gui-help.txt"; fail "strix gui --help failed"; }
for option in --host --port --no-open; do
    grep -q -- "${option}" "${WORK}/gui-help.txt" || { cat "${WORK}/gui-help.txt"; fail "gui help has no ${option}"; }
done
echo "ok: strix gui --help"

# Start `strix gui`, wait until `/` answers, and print the process id.
# Extra arguments are KEY=VALUE environment overrides for the process.
start_ui() {
    local port="$1" out="$2" err="$3"
    shift 3
    env "$@" "${EXE}" gui --host 127.0.0.1 --port "${port}" --no-open > "${out}" 2> "${err}" &
    local pid=$!
    local deadline=$(( $(date +%s) + TIMEOUT ))
    while [ "$(date +%s)" -lt "${deadline}" ]; do
        sleep 2
        if ! kill -0 "${pid}" 2>/dev/null; then break; fi
        if curl -fsS --noproxy '*' -o /dev/null "http://127.0.0.1:${port}/" 2>/dev/null; then
            echo "${pid}"
            return 0
        fi
    done
    kill "${pid}" 2>/dev/null || true
    echo "--- stdout ---" >&2
    cat "${out}" >&2 || true
    echo "--- stderr ---" >&2
    cat "${err}" >&2 || true
    return 1
}

check_ui() {
    local port="$1" out="$2" pid="$3"
    local url
    url="$(grep -o 'Strix web UI: [^ ]*' "${out}" | head -1 | sed 's/^Strix web UI: //' || true)"
    [ -n "${url}" ] || { cat "${out}"; fail "the binary did not print its web UI address"; }
    case "${url}" in
        "http://127.0.0.1:${port}/?token="*) ;;
        *) fail "authorized URL does not point at port ${port}: ${url}" ;;
    esac

    local jar="${WORK}/cookies-${port}.txt"
    local code
    code="$(curl -s --noproxy '*' -c "${jar}" -o "${WORK}/index-${port}.html" -w '%{http_code}' "${url}")"
    [ "${code}" = "200" ] || fail "authorized URL returned ${code}"

    code="$(curl -s --noproxy '*' -b "${jar}" -o "${WORK}/setup-${port}.json" -w '%{http_code}' "http://127.0.0.1:${port}/api/setup")"
    [ "${code}" = "200" ] || fail "authorized session did not unlock /api/setup (${code})"
    grep -q "setup_mode" "${WORK}/setup-${port}.json" || fail "unexpected /api/setup body: $(cat "${WORK}/setup-${port}.json")"

    code="$(curl -s --noproxy '*' -o /dev/null -w '%{http_code}' "http://127.0.0.1:${port}/api/setup")"
    [ "${code}" = "403" ] || fail "unauthorized /api/setup returned ${code} instead of 403"

    kill "${pid}" 2>/dev/null || true
}

# 3. The web UI starts and serves its page.
PID="$(start_ui "${PORT}" "${WORK}/out.log" "${WORK}/err.log" STRIX_TELEMETRY=false STRIX_NO_UPDATE_CHECK=1)" \
    || fail "the web UI did not answer on port ${PORT}"
echo "ok: strix gui serves http://127.0.0.1:${PORT}/"

# 4. The authorized URL printed by the process actually authorizes a session.
check_ui "${PORT}" "${WORK}/out.log" "${PID}"
PID=""
echo "ok: authorized URL mints a working session, unauthorized requests are rejected"

# 5. With outbound network blocked, the UI still starts and answers.
OFFLINE_PORT=$((PORT + 1))
OFFLINE_PID="$(start_ui "${OFFLINE_PORT}" "${WORK}/offline.out.log" "${WORK}/offline.err.log" \
    HTTP_PROXY=http://127.0.0.1:9 HTTPS_PROXY=http://127.0.0.1:9 ALL_PROXY=http://127.0.0.1:9 \
    http_proxy=http://127.0.0.1:9 https_proxy=http://127.0.0.1:9 all_proxy=http://127.0.0.1:9 \
    NO_PROXY=127.0.0.1,localhost no_proxy=127.0.0.1,localhost STRIX_TELEMETRY=false)" \
    || fail "the web UI did not answer on port ${OFFLINE_PORT} when outbound network is blocked"
check_ui "${OFFLINE_PORT}" "${WORK}/offline.out.log" "${OFFLINE_PID}"
OFFLINE_PID=""
echo "ok: the web UI starts with outbound network blocked"

echo "PASS"

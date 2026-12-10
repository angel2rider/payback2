#!/bin/bash
# verify_native_net.sh - prove the native guest transport shims work over
# loopback: DNS resolution of "localhost" (shim_getaddrinfo synthesised in
# guest layout), UDP send/recv to a loopback echo peer, and TCP
# connect/send/recv/select/ioctl to a loopback peer - all offline.
#
# The harness (native_net_harness.c) #includes port/src/shims.c and calls
# the shim_* entry points with Linux/Bionic-shaped arguments, exactly as
# the guest Photon SDK does. The port binary is also rebuilt here so a
# shim compile break fails this gate. pbnative itself is NOT driven into
# a match: the guest still gates multiplayer on GMS_isSignedIn (default 0,
# PB_NET_TEST=1 makes it synthetic), and no Photon server exists in-repo.
# What is proven is the transport lifecycle below the guest, nothing more.
#
# Also proven, in a second harness run with PB_NET_SINKHOLE=1: the
# fail-closed guard that must precede any guest run with PB_NET_TEST=1.
# getaddrinfo("nonexistent.invalid") synthesises loopback without the host
# resolver, connect/sendto to TEST-NET 203.0.113.1:5055 refuse with Linux
# ENETUNREACH (101) without ever dialing, loopback still works, and the
# sinkhole log lines are emitted. The C2 control run (sinkhole OFF) above
# it proves the pre-existing suite is unchanged. No external network in
# either run: those names/destinations are only ever seen by the guard.
#
# Usage: PB_HEADLESS=1 port/tests/verify_native_net.sh   (exit 0 = pass)
set -uo pipefail
export PB_HEADLESS=1

ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
PORT="$ROOT/port"
WORK="$(mktemp -d)"
trap 'rm -rf "$WORK"' EXIT

say() { printf '\n== %s\n' "$*"; }
fail() { printf 'NET-FAIL: %s\n' "$*"; exit 1; }

say "build pbnative (PB_HEADLESS=$PB_HEADLESS, no window opened)"
make -C "$PORT" -s pbnative || fail "pbnative build"

say "build loopback harness from port/src/shims.c"
clang -O1 -g -Wall -Wextra -Wno-unused-parameter -Wno-unused-function \
    -fno-stack-protector -arch arm64 -mmacosx-version-min=13.0 \
    "$PORT/tests/native_net_harness.c" -o "$WORK/native_net_harness" -lm \
    || fail "harness build"

say "run loopback harness control: PB_NET_SINKHOLE=0 (timeout 20s, loopback only)"
PB_NET_SINKHOLE=0 timeout 20 "$WORK/native_net_harness" || fail "control (sinkhole OFF) harness exit != 0"

say "run loopback harness sinkhole ON: PB_NET_SINKHOLE=1 (nonexistent.invalid + TEST-NET never reach host)"
if ! PB_NET_SINKHOLE=1 timeout 20 "$WORK/native_net_harness" >"$WORK/sinkhole.stdout" 2>"$WORK/sinkhole.stderr"; then
    cat "$WORK/sinkhole.stdout" "$WORK/sinkhole.stderr"
    fail "sinkhole ON harness exit != 0"
fi
cat "$WORK/sinkhole.stdout"

say "assert sinkhole log lines on stderr (socket / getaddrinfo / connect / sendto)"
printf '%s\n' "--- sinkhole log lines ---"
grep '\[net-sinkhole\]' "$WORK/sinkhole.stderr" || fail "no [net-sinkhole] log lines emitted"
grep -qF '[net-sinkhole] socket domain=' "$WORK/sinkhole.stderr" \
    || fail "socket() sinkhole log line missing"
grep -qF 'getaddrinfo BLOCKED node=nonexistent.invalid' "$WORK/sinkhole.stderr" \
    || fail "getaddrinfo sinkhole BLOCKED log line missing"
grep -qF 'connect BLOCKED' "$WORK/sinkhole.stderr" \
    || fail "connect sinkhole BLOCKED log line missing"
grep -qF 'ip=203.0.113.1 port=5055' "$WORK/sinkhole.stderr" \
    || fail "connect/sendto TEST-NET destination missing from sinkhole log"
grep -qF 'sendto BLOCKED' "$WORK/sinkhole.stderr" \
    || fail "sendto sinkhole BLOCKED log line missing"
printf '%s\n' "--------------------------"

say "code inspection: sinkhole branches precede host calls in port/src/shims.c"
first_line() { grep -nF "$1" "$PORT/src/shims.c" | head -1 | cut -d: -f1; }
check_before() {
    local b a
    b=$(first_line "$2"); a=$(first_line "$3")
    if [ -z "$b" ] || [ -z "$a" ] || [ "$b" -ge "$a" ]; then
        fail "$1: sinkhole line '${b:-?}' must precede host line '${a:-?}'"
    fi
    printf 'ok: %s sinkhole line %s < host call line %s\n' "$1" "$b" "$a"
}
check_before "getaddrinfo" 'getaddrinfo BLOCKED' 'getaddrinfo(node, service'
check_before "connect" 'connect BLOCKED' 'connect(fd,'
check_before "sendto" 'sendto BLOCKED' 'sendto(fd,'

printf '\nNATIVE-NET PASS: shim transport lifecycle proven on loopback (PB_HEADLESS=1), sinkhole OFF control + ON guard both pass\n'
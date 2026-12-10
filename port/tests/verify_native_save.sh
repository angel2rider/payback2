#!/bin/bash
# verify_native_save.sh - prove the native port writes, reloads and
# recovers the engine's 26,744-byte saves through onSaveInstanceStateNative.
#
# Mirrors wasm_translator/test_scene_save_roundtrip.mjs on the native track,
# plus a native-only proof that the explicit save entry (0x31d0d8, wired as
# PB_SAVE_STATE=1 on clean exit in port/src/main.c) is what writes: with
# PB_TRACE_FILE=1 the guest's fopen(..., "wb") for both Backup.sav and
# Payback.ini lands immediately before the "[save] onSaveInstanceStateNative
# (0x31d0d8) -> 0" log line.
#
# Cases (each a fresh headless process, PB_HEADLESS=1 always forced here):
#   1. clean PB_DATA_DIR -> boot + PB_SAVE_STATE=1 writes both 26,744-byte
#      files, identical to each other, via the explicit save entry
#   2. same PB_DATA_DIR    -> boot reads the existing Backup.sav back
#      (successful fopen "rb"), files stay 26,744 bytes and identical,
#      and a repeated explicit save succeeds
#   3. truncated/corrupt saves -> boot recovers without faulting and the
#      explicit save rewrites both files at 26,744 bytes
#   4. SIGTERM during the headless hold, WITHOUT PB_SAVE_STATE -> the
#      signal handler flushes the same 0x31d0d8 save before exit (143)
#   5. same PB_DATA_DIR, SIGINT on the reload boot -> existing save read
#      back ("rb"), signal flush saves again, exit 130
#   6. PB_SAVE_STATE=0 + SIGTERM -> explicit opt-out: signals exit 143
#      with no onSaveInstanceStateNative call
#   7. PB_TAP UI taps (welcome dismiss + main-menu row taps, native
#      headless route) + SIGTERM -> persisted save differs from the
#      untapped baseline by >40 bytes; a no-tap reload boot + SIGTERM
#      re-save then differs from the tapped save by <40 bytes (volatile
#      counters only), i.e. the tap-introduced state survived reload.
#      The save blob is obfuscated and headless has no frame/OCR route,
#      so this proves a UI-tap mutation persisted, NOT which named
#      setting (speed units/gender as in the Chrome W1.1 proof) changed.
#      Window-close auto-save shares this exit path (window.m
#      windowWillClose -> terminate -> pb_window_run returns -> flush)
#      but cannot be exercised here: this gate never opens a window.
#
# Limitation: SIGKILL cannot be handled by design; case 7's mutation is
# unnamed (see above). Cases 1-3 prove write / reload / repeated-save /
# corrupt-recovery of the engine's own serializer output.
#
# Usage: PB_HEADLESS=1 port/tests/verify_native_save.sh   (exit 0 = pass)
set -uo pipefail

ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
PORT="$ROOT/port"
HOLD="${PB_SAVE_HOLD:-4}"
WORK="$(mktemp -d)"
trap 'rm -rf "$WORK"' EXIT
EXPECTED=26744

say() { printf '\n== %s\n' "$*"; }
fail() { printf 'SAVE-FAIL: %s\n' "$*"; exit 1; }

say "build"
make -C "$PORT" -s pbnative || fail "build"

run_case() {
    local label="$1" data="$2" log="$3"
    ( cd "$ROOT" && env -i PATH="$PATH" HOME="$HOME" \
        PB_HEADLESS=1 PB_TRACE_FILE=1 PB_SAVE_STATE=1 \
        PB_ASSETS="$ROOT/web/assets" PB_DATA_DIR="$data" PB_HOLD="$HOLD" \
        timeout $((HOLD + 40)) ./port/pbnative web/engine/libpayback2.so engine \
        >"$log" 2>&1 )
    local rc=$?
    if [ $rc -ne 0 ]; then
        echo "--- $label exit $rc; tail of log ---"; tail -20 "$log"
    fi
    return $rc
}

check_files() {
    python3 - "$1" "$2" "$EXPECTED" <<'PY' || fail "$2: save files missing/wrong size/not identical"
import pathlib, sys
data, label, exp = pathlib.Path(sys.argv[1]), sys.argv[2], int(sys.argv[3])
files = data / "files"
for name in ("Payback.ini", "Backup.sav"):
    p = files / name
    if not p.is_file():
        sys.exit(f"SAVE-FAIL: {label}: missing {p}")
    sz = p.stat().st_size
    if sz != exp:
        sys.exit(f"SAVE-FAIL: {label}: {name} is {sz} bytes, expected {exp}")
ini = (files / "Payback.ini").read_bytes()
sav = (files / "Backup.sav").read_bytes()
if ini != sav:
    ndiff = sum(x != y for x, y in zip(ini, sav))
    sys.exit(f"SAVE-FAIL: {label}: Payback.ini and Backup.sav differ in {ndiff} bytes")
print(f"PASS files[{label}]: Payback.ini and Backup.sav both {exp} bytes, byte-identical")
PY
}

check_save_log() {
    python3 - "$1" "$2" <<'PY' || fail "$2: no explicit-save write pair before the [save] log line"
import pathlib, re, sys
log, label = pathlib.Path(sys.argv[1]), sys.argv[2]
lines = log.read_text(errors="replace").splitlines()
idx = [i for i, l in enumerate(lines) if "[save] onSaveInstanceStateNative (0x31d0d8) -> 0" in l]
if len(idx) != 1:
    sys.exit(f"SAVE-FAIL: {label}: expected exactly one [save] -> 0 line, found {len(idx)}")
i = idx[0]
window = "\n".join(lines[max(0, i - 20):i])
for name in ("Backup.sav", "Payback.ini"):
    if not re.search(r'fopen\("[^"]*/' + name + r'", "wb"\) -> 0x[1-9a-fA-F]', window):
        sys.exit(f"SAVE-FAIL: {label}: no successful fopen wb for {name} within 20 lines before [save] (line {i + 1})")
print(f"PASS save[{label}]: onSaveInstanceStateNative (0x31d0d8) -> 0 at log line {i + 1}, both files opened wb immediately before it")
PY
}

# Launch headless with a long hold (no PB_SAVE_STATE unless passed as
# VAR=val args), wait for the drive-complete log line, send a signal,
# and require exit code 128+signo from the graceful-flush path.
run_signal_case() {
    local label="$1" data="$2" log="$3" sig="$4" expect="$5"; shift 5
    env -i PATH="$PATH" HOME="$HOME" \
        PB_HEADLESS=1 PB_TRACE_FILE=1 \
        PB_ASSETS="$ROOT/web/assets" PB_DATA_DIR="$data" PB_HOLD=30 "$@" \
        "$PORT/pbnative" "$ROOT/web/engine/libpayback2.so" engine >"$log" 2>&1 &
    local pid=$!
    local i
    for i in $(seq 1 120); do
        grep -q 'drive complete; holding' "$log" 2>/dev/null && break
        kill -0 $pid 2>/dev/null || break
        sleep 0.5
    done
    if ! grep -q 'drive complete; holding' "$log"; then
        kill -KILL $pid 2>/dev/null
        fail "$label: never reached headless hold"
    fi
    kill "-$sig" $pid
    wait $pid; local rc=$?
    if [ $rc -ne $expect ]; then
        echo "--- $label exit $rc, expected $expect; tail of log ---"; tail -20 "$log"
        fail "$label: exit $rc, expected $expect"
    fi
    echo "PASS signal-exit[$label]: SIG$sig -> exit $rc after graceful handling"
}

check_no_crash() {
    if grep -q "Segmentation fault\|Abort trap\|Bus error" "$1"; then
        fail "$2: crash markers in log"
    fi
}

say "boot 1: clean PB_DATA_DIR + PB_SAVE_STATE=1"
DATA1="$WORK/data-boot1"
run_case boot1 "$DATA1" "$WORK/boot1.log" || fail "boot1 did not exit 0"
check_no_crash "$WORK/boot1.log" boot1
check_files "$DATA1" boot1
check_save_log "$WORK/boot1.log" boot1
grep -q '\[data\] files dir '"$DATA1"'/files' "$WORK/boot1.log" || fail "boot1: PB_DATA_DIR did not map to $DATA1/files"
echo "PASS mapping[boot1]: PB_DATA_DIR -> $DATA1/files (log-backed)"

say "boot 2: reload existing saves from the same PB_DATA_DIR"
run_case boot2 "$DATA1" "$WORK/boot2.log" || fail "boot2 did not exit 0"
check_no_crash "$WORK/boot2.log" boot2
check_files "$DATA1" boot2
check_save_log "$WORK/boot2.log" boot2
python3 - "$WORK/boot2.log" <<'PY' || fail "boot2: existing Backup.sav was not successfully opened for reading"
import pathlib, re, sys
text = pathlib.Path(sys.argv[1]).read_text(errors="replace")
hits = re.findall(r'fopen\("[^"]*/Backup\.sav", "rb"\) -> (0x[0-9a-fA-F]+)', text)
if not hits or all(h.lower() == "0x0" for h in hits):
    sys.exit("SAVE-FAIL: boot2: no successful fopen rb for existing Backup.sav")
print(f"PASS restore[boot2]: existing Backup.sav opened rb -> {hits[0]}")
PY

say "boot 3: corrupt/truncated saves recover cleanly"
DATA3="$WORK/data-corrupt"
mkdir -p "$DATA3/files"
python3 - "$DATA3/files" <<'PY' || fail "boot3: seeding corrupt saves failed"
import pathlib, sys
files = pathlib.Path(sys.argv[1])
(files / "Payback.ini").write_bytes(bytes([0xa5]) * 37)
(files / "Backup.sav").write_bytes(bytes([0x5a]) * 19)
print("seeded Payback.ini=37B(0xa5), Backup.sav=19B(0x5a)")
PY
run_case boot3 "$DATA3" "$WORK/boot3.log" || fail "boot3 did not exit 0"
check_no_crash "$WORK/boot3.log" boot3
check_files "$DATA3" boot3
check_save_log "$WORK/boot3.log" boot3
echo "PASS corrupt-recovery[boot3]: truncated saves rewritten at 26744 bytes, no fault"

say "boot 4: SIGTERM auto-save without PB_SAVE_STATE (clean dir)"
DATA4="$WORK/data-sigterm"
run_signal_case boot4 "$DATA4" "$WORK/boot4.log" TERM 143
check_no_crash "$WORK/boot4.log" boot4
grep -q '\[save\] signal 15 during headless hold' "$WORK/boot4.log" || fail "boot4: no signal-flush log line"
grep -q '\[save\] exiting after signal 15 (saved=1)' "$WORK/boot4.log" || fail "boot4: signal exit did not record saved=1"
check_files "$DATA4" boot4
check_save_log "$WORK/boot4.log" boot4
cp "$DATA4/files/Backup.sav" "$WORK/baseline-sigterm.bin"
echo "PASS sigterm-save[boot4]: 0x31d0d8 flush on SIGTERM wrote both 26744-byte saves (no PB_SAVE_STATE); sha256:"
shasum -a 256 "$DATA4/files/Backup.sav" "$DATA4/files/Payback.ini"

say "boot 5: reload + SIGINT auto-save (same PB_DATA_DIR as boot4)"
run_signal_case boot5 "$DATA4" "$WORK/boot5.log" INT 130
check_no_crash "$WORK/boot5.log" boot5
grep -q '\[save\] exiting after signal 2 (saved=1)' "$WORK/boot5.log" || fail "boot5: signal exit did not record saved=1"
check_files "$DATA4" boot5
check_save_log "$WORK/boot5.log" boot5
python3 - "$WORK/boot5.log" <<'PY' || fail "boot5: existing Backup.sav was not successfully opened for reading"
import pathlib, re, sys
text = pathlib.Path(sys.argv[1]).read_text(errors="replace")
hits = re.findall(r'fopen\("[^"]*/Backup\.sav", "rb"\) -> (0x[0-9a-fA-F]+)', text)
if not hits or all(h.lower() == "0x0" for h in hits):
    sys.exit("SAVE-FAIL: boot5: no successful fopen rb for existing Backup.sav")
print(f"PASS restore[boot5]: existing Backup.sav opened rb -> {hits[0]} before SIGINT flush")
PY

say "boot 6: PB_SAVE_STATE=0 opt-out still exits gracefully on SIGTERM, no explicit save"
DATA6="$WORK/data-optout"
run_signal_case boot6 "$DATA6" "$WORK/boot6.log" TERM 143 PB_SAVE_STATE=0
check_no_crash "$WORK/boot6.log" boot6
grep -q '\[save\] exiting after signal 15 (saved=0)' "$WORK/boot6.log" || fail "boot6: opt-out exit did not record saved=0"
if grep -q '\[save\] onSaveInstanceStateNative' "$WORK/boot6.log"; then
    fail "boot6: PB_SAVE_STATE=0 still called onSaveInstanceStateNative"
fi
echo "PASS optout[boot6]: PB_SAVE_STATE=0 suppressed the 0x31d0d8 flush on SIGTERM, exit 143"

say "boot 7: PB_TAP UI taps + SIGTERM persist a mutation; boot 8 reload keeps it"
DATA7="$WORK/data-tap"
env -i PATH="$PATH" HOME="$HOME" \
    PB_HEADLESS=1 PB_TRACE_FILE=1 PB_INPUT_LOG=1 \
    PB_ASSETS="$ROOT/web/assets" PB_DATA_DIR="$DATA7" PB_HOLD=40 \
    PB_TAP="6:960:540,9:1740:200,12:1800:300,13:1800:350,14:1800:400" \
    "$PORT/pbnative" "$ROOT/web/engine/libpayback2.so" engine >"$WORK/boot7.log" 2>&1 &
TAP_PID=$!
for i in $(seq 1 120); do
    grep -q 'tap 14.00s at 1800,400' "$WORK/boot7.log" 2>/dev/null && break
    kill -0 $TAP_PID 2>/dev/null || break
    sleep 0.5
done
if ! grep -q 'tap 14.00s at 1800,400' "$WORK/boot7.log"; then
    kill -KILL $TAP_PID 2>/dev/null
    fail "boot7: PB_TAP sequence never fired its last tap"
fi
sleep 2
kill -TERM $TAP_PID
wait $TAP_PID; TAP_RC=$?
[ $TAP_RC -eq 143 ] || fail "boot7: exit $TAP_RC, expected 143 (SIGTERM flush)"
check_no_crash "$WORK/boot7.log" boot7
check_files "$DATA7" boot7
check_save_log "$WORK/boot7.log" boot7
cp "$DATA7/files/Backup.sav" "$WORK/tap-saved.bin"
echo "tapped save sha256: $(shasum -a 256 "$WORK/tap-saved.bin" | cut -d' ' -f1)"
run_signal_case boot8 "$DATA7" "$WORK/boot8.log" TERM 143
check_no_crash "$WORK/boot8.log" boot8
check_files "$DATA7" boot8
python3 - "$WORK/baseline-sigterm.bin" "$WORK/tap-saved.bin" "$DATA7/files/Backup.sav" <<'PY' || fail "tap-mutation: tapped state did not persist through reload+resave"
import pathlib, sys
base = pathlib.Path(sys.argv[1]).read_bytes()
tap = pathlib.Path(sys.argv[2]).read_bytes()
rel = pathlib.Path(sys.argv[3]).read_bytes()
d_tap = sum(x != y for x, y in zip(base, tap))
d_rel = sum(x != y for x, y in zip(tap, rel))
print(f"tap-mutation: untapped-baseline vs tapped diff={d_tap} bytes; tapped vs no-tap-reload diff={d_rel} bytes")
if d_tap <= 40:
    sys.exit(f"SAVE-FAIL: tap-mutation: taps changed only {d_tap} bytes vs untapped baseline (want >40)")
if d_rel >= 40:
    sys.exit(f"SAVE-FAIL: tap-mutation: reload+resave changed {d_rel} bytes vs tapped save (want <40, volatile counters only)")
print("PASS tap-mutation[boot7->boot8]: UI-tap state persisted through SIGTERM save + reload + resave")
PY

printf '\nNATIVE-SAVE PASS: clean write -> reload+repeated save -> corrupt recovery -> SIGTERM/SIGINT auto-save -> PB_SAVE_STATE=0 opt-out -> UI-tap mutation survives reload (headless)\n'
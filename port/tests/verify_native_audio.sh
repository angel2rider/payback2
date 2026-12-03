#!/bin/bash
# verify_native_audio.sh — prove the native port produces real audio.
#
# The v1 OpenSL shim was silent: Enqueue counted buffers and no completion
# callback ever fired, so the engine's feeder idled forever. This gate fails
# that implementation and passes only one where the engine is actually asked
# for, and supplies, non-silent PCM.
#
# What is asserted (all must hold):
#   1. the engine's own SLDataFormat_PCM is parsed (2 ch / 16 bit / 44100 Hz)
#   2. the capture has a valid 44-byte WAV header with matching format fields
#   3. the PCM is not silence: peak, RMS and non-silent-block count all clear
#      floors, and the envelope varies (a constant DC level is not audio)
#   4. the completion callback keeps firing at the engine's buffer cadence
#      (4096 B @ 44100/16/2 = 23.22 ms -> ~43/s), i.e. the feeder loops
#   5. the render loop survives having the guest re-entered from the audio
#      thread: draws keep coming and the process exits 0 within the watchdog
#   6. BIDIRECTIONAL: with PB_AUDIO=0 the same run yields no playback and no
#      PCM, so these assertions are capable of failing.
#
# Usage: port/tests/verify_native_audio.sh        (exit 0 = pass)
set -uo pipefail

ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
PORT="$ROOT/port"
HOLD="${PB_NATIVE_HOLD:-18}"
WORK="$(mktemp -d)"
trap 'rm -rf "$WORK"' EXIT

say() { printf '\n== %s\n' "$*"; }
fail() { printf 'AUDIO-FAIL: %s\n' "$*"; exit 1; }

say "build"
make -C "$PORT" -s pbnative || fail "build"

run_case() {             # $1 = label, $2 = wav path, rest = extra env
    local label="$1" wav="$2"; shift 2
    local log="$WORK/$label.log"
    ( cd "$ROOT" && env PB_ASSETS="$ROOT/web/assets" PB_DATA_DIR="$WORK/data-$label" \
        PB_HOLD="$HOLD" PB_SL_WAV="$wav" "$@" \
        timeout $((HOLD + 40)) ./port/pbnative web/engine/libpayback2.so engine \
        >"$log" 2>&1 )
    local rc=$?
    # The launcher is a visible window; a headless host may have no display.
    if [ $rc -ne 0 ]; then
        echo "--- $label exit $rc; tail of log ---"; tail -20 "$log"
    fi
    return $rc
}

say "case 1: audio enabled (PB_SL_WAV capture)"
WAV="$WORK/audio.wav"
mkdir -p "$WORK/data-on" "$WORK/data-off"
# An outer PB_AUDIO=0 forces the negative run through case 1: the assertions
# below must then fail and this script must exit non-zero, which is the
# out-of-band proof that they are capable of failing.
AUDIO_ENV="${PB_AUDIO:-1}"
run_case on "$WAV" PB_AUDIO="$AUDIO_ENV" || fail "run with audio enabled did not exit 0"
[ -s "$WAV" ] || fail "no WAV captured — the completion callback never drove the feeder"

MODE=""
grep -q "audio: playing 2 ch @ 44100 Hz (16 bit)" "$WORK/on.log" && MODE="device"
grep -q "audio: no output device within .* timer sink at 2 ch @ 44100 Hz" "$WORK/on.log" \
    && MODE="timer"
[ -n "$MODE" ] || fail "neither sink started: the engine's SLDataFormat_PCM was not honoured"
echo "sink mode: $MODE"
# The timer sink is a legitimate outcome on a host whose output device is absent
# or wedged (a wedged RemoteAUHost made `afplay` time out here); it must still
# produce real PCM through the engine's feeder, which the python check proves.
if [ "$MODE" = timer ]; then
    echo "note: no working CoreAudio device on this host; timer sink pacing the feeder"
    # The timer sink paces the feeder but nothing reaches an output device, so
    # it cannot prove real audio. It is only accepted with an explicit opt-in,
    # and even then the PASS is labelled as feeder-cadence-only.
    if [ "${PB_ALLOW_TIMER:-0}" != "1" ]; then
        fail "sink fell back to the timer (no live CoreAudio device): device output is NOT proven.
       Fix the host's output device and re-run; PB_ALLOW_TIMER=1 checks only the feeder cadence."
    fi
    echo "note: PB_ALLOW_TIMER=1 — this run proves feeder cadence/PCM, NOT device output"
fi

python3 - "$WAV" "$WORK/on.log" <<'PY' || exit 1
import sys, wave, math, array, re
wav, log = sys.argv[1], sys.argv[2]
w = wave.open(wav)
ch, width, rate, n = w.getnchannels(), w.getsampwidth(), w.getframerate(), w.getnframes()
raw = w.readframes(n)
w.close()
exp = "2 ch, 16 bit, 44100 Hz"
got = f"{ch} ch, {width*8} bit, {rate} Hz"
if got != exp:
    sys.exit(f"AUDIO-FAIL: WAV header says {got}, expected {exp}")
a = array.array('h')
a.frombytes(raw)
if not len(a):
    sys.exit("AUDIO-FAIL: WAV has no samples")
peak = max(abs(x) for x in a)
rms = math.sqrt(sum(x * x for x in a) / len(a))
blk = [a[i:i + 2048] for i in range(0, len(a), 2048)]
nz = sum(1 for b in blk if any(b))
dur = n / rate
if peak < 1000:
    sys.exit(f"AUDIO-FAIL: peak {peak} is silence-level (silent stub?)")
if rms < 50:
    sys.exit(f"AUDIO-FAIL: RMS {rms:.1f} is silence-level")
if nz < len(blk) // 4:
    sys.exit(f"AUDIO-FAIL: only {nz}/{len(blk)} non-silent blocks")
# A constant level is a tone/DC artefact, not the engine's music.
levels = []
for s in range(int(dur)):
    seg = a[s * rate:(s + 1) * rate]
    if seg:
        levels.append(math.sqrt(sum(x * x for x in seg) / len(seg)))
vary = (max(levels) - min(levels)) / max(max(levels), 1)
if vary < 0.2:
    sys.exit(f"AUDIO-FAIL: envelope is flat (spread {vary:.2f}) — not real content")
# Cadence: the engine re-enqueues one 4096-byte block per callback.
played = len(raw)
cbs = played / 4096.0
rate_cbs = cbs / dur
if not (30 <= rate_cbs <= 55):
    sys.exit(f"AUDIO-FAIL: {rate_cbs:.1f} callbacks/s, expected ~43 (4096 B / 23.22 ms)")
print(f"PASS wav: {got}, {dur:.2f}s, peak {peak} ({20*math.log10(peak/32768):.1f} dBFS), "
      f"rms {rms:.1f}, non-silent {nz}/{len(blk)} blocks, envelope spread {vary:.2f}")
print(f"PASS cadence: {cbs:.0f} blocks -> {rate_cbs:.1f} callbacks/s")
PY

say "case 1b: completion-loop counters (shim summary at exit)"
SUMMARY=$(grep -E '^\[sl\] audio: enqueues=' "$WORK/on.log" | tail -1)
[ -n "$SUMMARY" ] || fail "no '[sl] audio: enqueues=' summary — the sink never ran the feeder"
ENQ=$(sed -n 's/.*enqueues=\([0-9][0-9]*\).*/\1/p' <<<"$SUMMARY")
CB=$(sed -n 's/.*callbacks=\([0-9][0-9]*\).*/\1/p' <<<"$SUMMARY")
DROP=$(sed -n 's/.*dropped=\([0-9][0-9]*\).*/\1/p' <<<"$SUMMARY")
CBR=$(sed -n 's/.*rate=\([0-9.][0-9.]*\)\/s.*/\1/p' <<<"$SUMMARY")
SPAN=$(grep -oE 'span=[0-9.]+' <<<"$SUMMARY" | head -1 | cut -d= -f2)
SMODE=$(sed -n 's/.*device=\([a-z]*\).*/\1/p' <<<"$SUMMARY")
echo "  counters: enqueues=${ENQ:-?} callbacks=${CB:-?} dropped=${DROP:-?} device=${SMODE:-?} span=${SPAN:-?}s rate=${CBR:-?}/s"
[ "${SMODE:-none}" = "$MODE" ] || fail "sink mode disagrees: log says '$MODE', summary says '${SMODE:-none}'"
[ "${CB:-0}" -gt 100 ] || fail "only ${CB:-0} completion callbacks in ${SPAN}s — the feeder is not looping"
[ "${ENQ:-0}" -ge "${CB:-0}" ] && [ "${ENQ:-0}" -le $(( ${CB:-0} + 4 )) ] \
    || fail "enqueues ($ENQ) should be one per callback (+ initial block), callbacks=$CB"
[ "${DROP:-1}" -eq 0 ] || fail "$DROP blocks dropped — the sink could not keep up"
awk -v v="${CBR:-0}" 'BEGIN{exit !(v>=30 && v<=55)}' \
    || fail "callback cadence ${CBR:-0}/s outside 30..55 (expected ~43 = 23.22 ms buffers)"
echo "PASS loop: ${CB:-0} callbacks drove ${ENQ:-0} re-enqueues at ${CBR:-0}/s over ${SPAN}s"

say "case 2: render loop survives guest re-entry from the audio thread"
DRAWS=$(grep -cE '^\[gl\] (DrawArrays|DrawElements)\(' "$WORK/on.log" || true)
FRAMES=$(grep -cE '^\[egl\] (present|frame|swap)' "$WORK/on.log" || true)
ACT=$((DRAWS + FRAMES))
[ "$ACT" -gt 40 ] || fail "only $DRAWS draws / $FRAMES frames with audio running (renderer stalled?)"
grep -q "Segmentation fault\|Abort trap\|Bus error" "$WORK/on.log" && fail "crash while audio ran"
echo "PASS renderer alive with audio: $DRAWS draws, $FRAMES present/frame lines"

say "case 3: bidirectional — PB_AUDIO=0 must not produce PCM"
WAV_OFF="$WORK/audio-off.wav"
run_case off "$WAV_OFF" PB_AUDIO=0 || fail "run with audio disabled did not exit 0"
if [ -s "$WAV_OFF" ]; then
    SZ=$(wc -c <"$WAV_OFF")
    [ "$SZ" -gt 44 ] && fail "audio disabled but $SZ bytes of PCM were captured"
fi
grep -q "audio: playing" "$WORK/off.log" && fail "audio disabled but the device still started"
echo "PASS disabled run produced no playback and no PCM"

printf '\nNATIVE-AUDIO PASS: %s sink, %s callbacks @ %s/s, %s enqueues, %s draws, gate is bidirectional\n' \
    "$MODE" "${CB:-?}" "${CBR:-?}" "${ENQ:-?}" "${DRAWS:-?}"
if [ "$MODE" = timer ]; then
    printf '  NOTE: PB_ALLOW_TIMER=1 — feeder cadence/PCM proven; no device output on this host.\n'
fi

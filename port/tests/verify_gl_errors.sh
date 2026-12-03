#!/usr/bin/env bash
# verify_gl_errors.sh — automated regression gate for the native GL error state.
#
# Context: the engine feeds the raw result of glGetAttribLocation (-1 for names
# the shader compiler optimised away) straight into glEnableVertexAttribArray /
# glDisableVertexAttribArray / glVertexAttribPointer.  ES2 rejects that index
# with GL_INVALID_VALUE, which showed up as ~80 mis-attributed `[gl] ERR` lines
# plus capped `[gl] ATTRIB-ERR` lines.  port/src/egl_shim.c now drops those
# calls.  This script proves the fix holds *and* that the renderer is alive:
# "no errors" must not be reachable by a dead renderer, so a minimum count of
# draw/frame log lines is asserted too.
#
# Usage:
#   port/tests/verify_gl_errors.sh
#
# Env overrides:
#   PB_NATIVE_HOLD   seconds to hold the game open (default 18)
#   PB_TEST_TIMEOUT  hard wall-clock limit for the run, in seconds (default 90)
#   PB_NATIVE_BIN    binary under test (default <repo>/port/pbnative); e.g. a
#                    guard-disabled build at port/pbnative_noguard
#   PB_MIN_DRAW      minimum draw/frame log lines required (default 100)
#
# Exit status: 0 = PASS, 1 = FAIL.
set -uo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ROOT="$(cd "$SCRIPT_DIR/../.." && pwd)"
PORT_DIR="$ROOT/port"

PB_NATIVE_HOLD="${PB_NATIVE_HOLD:-18}"
PB_TEST_TIMEOUT="${PB_TEST_TIMEOUT:-90}"
PB_MIN_DRAW="${PB_MIN_DRAW:-100}"
PB_NATIVE_BIN="${PB_NATIVE_BIN:-$PORT_DIR/pbnative}"
SO="$ROOT/web/engine/libpayback2.so"
ASSETS="$ROOT/web/assets"

RUN_DATA="$(mktemp -d "${TMPDIR:-/tmp}/pb_gl_data.XXXXXX")"
LOG="$(mktemp "${TMPDIR:-/tmp}/pb_gl_log.XXXXXX")"
RUN_PID=""

cleanup() {
    if [[ -n "$RUN_PID" ]] && kill -0 "$RUN_PID" 2>/dev/null; then
        kill -TERM "$RUN_PID" 2>/dev/null
        sleep 1
        kill -KILL "$RUN_PID" 2>/dev/null
    fi
    rm -rf "$RUN_DATA"
}
trap cleanup EXIT INT TERM

log() { printf '%s\n' "$*"; }

# ------------------------------------------------------------------ preflight
log "== native GL error gate =="
log "repo      : $ROOT"
log "binary    : $PB_NATIVE_BIN"
log "hold      : ${PB_NATIVE_HOLD}s   timeout: ${PB_TEST_TIMEOUT}s"

[[ -f "$SO" ]]     || { log "FAIL: engine binary missing: $SO"; exit 1; }
[[ -d "$ASSETS/Data" ]] || { log "FAIL: assets missing: $ASSETS/Data"; exit 1; }

# ---------------------------------------------------------------------- build
log ""
log "-- build: make -C port pbnative"
if ! make -C "$PORT_DIR" pbnative; then
    log "FAIL: build failed"
    exit 1
fi
if [[ ! -x "$PB_NATIVE_BIN" ]]; then
    log "FAIL: binary not executable: $PB_NATIVE_BIN"
    exit 1
fi

# ------------------------------------------------------------------------ run
log ""
log "-- run: PB_HOLD=$PB_NATIVE_HOLD (headless of human input, window appears briefly)"
(
    export PB_ASSETS="$ASSETS"
    export PB_DATA_DIR="$RUN_DATA"
    export PB_HOLD="$PB_NATIVE_HOLD"
    exec "$PB_NATIVE_BIN" "$SO" engine
) >"$LOG" 2>&1 &
RUN_PID=$!

START=$(date +%s)
DEADLINE=$((START + PB_TEST_TIMEOUT))
TIMED_OUT=0
while kill -0 "$RUN_PID" 2>/dev/null; do
    now=$(date +%s)
    if (( now >= DEADLINE )); then
        TIMED_OUT=1
        kill -TERM "$RUN_PID" 2>/dev/null
        sleep 1
        kill -KILL "$RUN_PID" 2>/dev/null
        break
    fi
    sleep 0.2
done
wait "$RUN_PID" 2>/dev/null
RC=$?
RUN_PID=""
ELAPSED=$(( $(date +%s) - START ))

# --------------------------------------------------------------------- counts
count() { grep -cE "$1" "$LOG" 2>/dev/null || true; }

N_ATTRIB_ERR=$(count 'ATTRIB-ERR')
N_GL_ERR=$(count '^\[gl\] ERR ')
N_PHRASE=$(count 'optimised away')
N_DRAW=$(count '^\[gl\] (DrawArrays|DrawElements)\(')
N_FRAME=$(count '^\[gl\] present #')
N_ACTIVITY=$((N_DRAW + N_FRAME))
N_LINES=$(wc -l <"$LOG" | tr -d ' ')

# ------------------------------------------------------------------ assertions
FAILS=0
row() {  # row <status> <label> <value> <requirement>
    printf '  %-4s | %-28s | %-10s | %s\n' "$1" "$2" "$3" "$4"
    [[ "$1" == "PASS" ]] || FAILS=$((FAILS + 1))
}
verdict() { if (( $1 )); then echo PASS; else echo FAIL; fi; }

log ""
log "  status | assertion                    | value      | requirement"
log "  -------+------------------------------+------------+----------------------------------"
row "$(verdict "$N_ATTRIB_ERR == 0")" \
    "ATTRIB-ERR lines" "$N_ATTRIB_ERR" "must be 0"
row "$(verdict "$N_GL_ERR == 0")" \
    "[gl] ERR lines" "$N_GL_ERR" "must be 0"
row "$(verdict "$N_ACTIVITY > PB_MIN_DRAW")" \
    "draw/frame log lines" "$N_ACTIVITY" "must be > $PB_MIN_DRAW (renderer alive)"
row "$(verdict "$TIMED_OUT == 0")" \
    "run terminated by itself" "$ELAPSED s" "must not hit the ${PB_TEST_TIMEOUT}s timeout"
row "$(verdict "$RC == 0")" \
    "exit status" "$RC" "must be 0"

log ""
log "  info: 'optimised away' lines (optional, not asserted): $N_PHRASE"
log "  info: draws=$N_DRAW present-frames=$N_FRAME log lines=$N_LINES"
log "  info: log kept at $LOG"

if (( FAILS == 0 )); then
    log ""
    log "RESULT: PASS (${N_ATTRIB_ERR} ATTRIB-ERR, ${N_GL_ERR} [gl] ERR, ${N_ACTIVITY} draw/frame lines)"
    exit 0
fi
log ""
log "RESULT: FAIL ($FAILS failing assertion(s); ${N_ATTRIB_ERR} ATTRIB-ERR, ${N_GL_ERR} [gl] ERR)"
if (( N_ATTRIB_ERR > 0 )); then
    log "-- first ATTRIB-ERR lines:"
    grep -m 3 'ATTRIB-ERR' "$LOG" | sed 's/^/   /'
fi
if (( N_GL_ERR > 0 )); then
    log "-- first [gl] ERR lines:"
    grep -m 3 '^\[gl\] ERR ' "$LOG" | sed 's/^/   /'
fi
exit 1

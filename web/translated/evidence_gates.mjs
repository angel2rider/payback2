/**
 * Pure evidence evaluator for the runtime owner's strict stats schema.
 *
 * No guest frames are produced or judged here. It only turns recorded host
 * evidence into explicit booleans/counts used by run_v2.mjs and acceptance.mjs:
 *   - successful managed-buffer clears (before > 0 -> after === 0) on the
 *     tagged game thread; cumulative motion/key consumption counts;
 *   - pipe reads paired with registered ALooper events on that same thread;
 *   - the exact two successful loader joins.
 * Swaps, draw counters and empty clears are deliberately NOT input proof.
 */

export const GAME_THREAD_TAGS = ["0x320334", "f_320334"];
export const LOADER_JOIN_ENTRIES = ["0x1a23e0", "0x22662c"];

export const isGameThreadTag = (tag) => GAME_THREAD_TAGS.includes(tag);

export function evaluateEvidence(stats = {}) {
  const input = stats.input || {};
  const pipe = stats.pipe || {};
  const looper = stats.looper || {};
  // The persistent game thread is identified by its spawn entry, exactly as
  // the strict Node validator does. A null threadId is never accepted.
  const gameThread = (stats.threads || []).find((t) => t.entry === "0x320334" &&
    (t.phases || []).includes("spawn"));
  const gameThreadId = gameThread?.id && String(gameThread.id) !== "null" ? String(gameThread.id) : null;

  // Only successful clears of a managed guest buffer from a NONEMPTY count to
  // zero, recorded in gameClears with that same persistent game-thread id.
  // gameClears is a rolling window (<=256) but gameClearCount is cumulative
  // and advances once per pushed sample, so each sample's logical sequence is
  // recoverable even after older samples have shifted out.
  const clearCount = input.gameClearCount || 0;
  const gameClears = (input.gameClears || []).map((sample, index, all) => ({
    ...sample,
    sequence: clearCount - (all.length - 1 - index),
  }));
  const successfulClears = gameClears.filter((c) => !!gameThreadId &&
    c.threadId === gameThreadId && Number(c.before) > 0 && Number(c.after) === 0);
  const motionClears = successfulClears.filter((c) =>
    c.name === "android_app_clear_motion_events");
  const gameThreadConsumption = {
    gameThreadId,
    dispatches: input.pointer || 0,
    keyDispatches: input.key || 0,
    looperQueued: input.looperQueued || 0,
    motionConsumed: input.motionConsumed || 0,
    keyConsumed: input.keyConsumed || 0,
    // Cumulative counter (not a capped rolling sample count) so it keeps
    // increasing across a long match and can gate every gesture.
    gameClearCount: clearCount,
    latestGameClear: successfulClears.length ? successfulClears[successfulClears.length - 1] : null,
    latestMotionClear: motionClears.length ? motionClears[motionClears.length - 1] : null,
    successfulClears: successfulClears.length,
    clearSample: successfulClears.slice(-8).map((c) => ({
      name: c.name, slot: c.slot, before: c.before, after: c.after,
      sequence: c.sequence, threadTag: c.threadTag, threadId: c.threadId,
    })),
  };

  // A pipe read counts only when it is paired with the registered looper event
  // (same fd/ident/thread) that was verified on the game thread.
  const pipeSamples = pipe.samples || [];
  const looperSamples = looper.samples || [];
  const verifiedPairs = looperSamples
    .filter((sample) => !!gameThreadId && sample.threadId === gameThreadId &&
      sample.pairVerified === true && sample.matchedAddFd === true &&
      isGameThreadTag(sample.threadTag))
    .flatMap((sample) => pipeSamples
      .filter((read) => read.threadId === gameThreadId && read.fd === sample.fd &&
        read.ident === sample.ident && isGameThreadTag(read.threadTag) &&
        Number(read.bytes) > 0)
      .map((read) => ({ fd: read.fd, ident: read.ident, bytes: read.bytes,
        threadTag: read.threadTag, threadId: read.threadId,
        data: sample.data, matchedAddFd: sample.matchedAddFd,
        pairVerified: sample.pairVerified })));
  const pipeLooperPair = {
    gameThreadReads: pipe.gameThreadReads || 0,
    gameThreadEvents: looper.gameThreadEvents || 0,
    pipeSamples: pipeSamples.slice(-8),
    looperSamples: looperSamples.slice(-8),
    verifiedPairs: verifiedPairs.slice(-8),
    eligible: verifiedPairs.length > 0 && (pipe.gameThreadReads || 0) > 0 &&
      (looper.gameThreadEvents || 0) > 0,
  };

  const joins = stats.joins || [];
  const successfulJoins = joins.filter((j) => j.phase === "join" && j.result === "0x0" &&
    !!gameThreadId && j.threadId === gameThreadId && isGameThreadTag(j.threadTag));
  const loaderJoins = {
    gameThreadId,
    joins: joins.slice(-8),
    successful: successfulJoins.map((j) => ({ entry: j.entry, result: j.result,
      threadTag: j.threadTag, threadId: j.threadId })),
    required: LOADER_JOIN_ENTRIES,
    matched: LOADER_JOIN_ENTRIES.map((entry) =>
      successfulJoins.find((j) => j.entry === entry) || null),
    complete: LOADER_JOIN_ENTRIES.every((entry) =>
      successfulJoins.some((j) => j.entry === entry)),
  };

  return { gameThreadConsumption, pipeLooperPair, loaderJoins };
}

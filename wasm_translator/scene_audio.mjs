/** scene_audio.mjs — WebAudio sink for the static Payback 2 port.
 *
 * The engine mixes OpenSL ES PCM blocks in guest memory and hands them to
 * `SLAndroidSimpleBufferQueueItf.Enqueue`.  scene_opensl.mjs copies those bytes
 * and forwards them here through `onPcm`; this module is the only place that
 * talks to WebAudio.
 *
 * Design constraints (all deliberate):
 *  - No external file and no network: the AudioWorklet processor source is
 *    registered from a Blob URL created at runtime.
 *  - No-op construction when `AudioContext` / `AudioWorklet` are absent, so the
 *    strict Node validator and unit tests can install the same object model.
 *  - Nothing starts before a user gesture: `resume()` is the only entry point
 *    that creates an AudioContext, and the page calls it from the first
 *    `pointerdown` / `keydown`.
 *  - Bytes always land in a real ring buffer first (so the ring is the single
 *    producer/consumer boundary and PCM is never silently discarded), and are
 *    drained into the worklet only while the context is running.
 *
 * Telemetry is deliberately plain JSON (state, frames, underruns, dropped
 * frames) so a probe can read it without touching BigInts or AudioNodes.
 *
 * Browser-safe: no node: imports and no filesystem access.
 */

/** Sink lifecycle states (also reported verbatim in telemetry). */
export const AUDIO_STATE = Object.freeze({
  OFF: "off",                 // disabled by ?audio=0 or opts.enabled === false
  UNAVAILABLE: "unavailable", // no AudioContext/AudioWorklet in this realm (Node)
  IDLE: "idle",               // sink built, no AudioContext yet (needs a gesture)
  STARTING: "starting",       // resume() in flight
  SUSPENDED: "suspended",     // AudioContext exists but is suspended
  RUNNING: "running",         // AudioContext running and draining the ring
  FAILED: "failed",           // construction/addModule failed; ring still records
  CLOSED: "closed",
});

/** AudioWorklet processor.  Kept as a string: no external module file, and the
 *  Blob URL has the page origin so `audioWorklet.addModule` accepts it. */
export const WORKLET_SOURCE = `
class PBSinkProcessor extends AudioWorkletProcessor {
  constructor(options) {
    super();
    const o = (options && options.processorOptions) || {};
    this.channels = o.channels || 2;
    this.maxChunks = o.maxChunks || 4;
    this.queue = [];
    this.offset = 0;
    this.underruns = 0;
    this.droppedFrames = 0;
    this.framesOut = 0;
    this.reportEvery = (o.reportEvery || 16384) | 0;
    this.nextReport = this.reportEvery;
    this.port.onmessage = (event) => {
      const msg = event.data || {};
      if (msg.type === "pcm" && msg.data) {
        this.queue.push(msg.data);
        while (this.queue.length > this.maxChunks) {
          const gone = this.queue.shift();
          this.droppedFrames += (gone.length / this.channels) | 0;
        }
      } else if (msg.type === "flush") {
        this.queue.length = 0;
        this.offset = 0;
      }
    };
  }
  process(inputs, outputs) {
    const out = outputs[0] || [];
    const frames = out[0] ? out[0].length : 0;
    const ch = this.channels;
    for (let c = 0; c < out.length; c++) out[c].fill(0);
    let done = 0;
    while (done < frames && this.queue.length) {
      const chunk = this.queue[0];
      const left = (chunk.length - this.offset) / ch;
      const n = Math.min(frames - done, left);
      for (let c = 0; c < ch; c++) {
        const dst = out[c];
        if (!dst) continue;
        for (let i = 0; i < n; i++) dst[done + i] += chunk[this.offset + i * ch + c];
      }
      this.offset += n * ch;
      done += n;
      if (this.offset >= chunk.length) { this.queue.shift(); this.offset = 0; }
    }
    if (done < frames) this.underruns++;
    this.framesOut += frames;
    if (this.framesOut >= this.nextReport) {
      this.nextReport += this.reportEvery;
      this.port.postMessage({ type: "stats", underruns: this.underruns,
        queuedChunks: this.queue.length, framesOut: this.framesOut,
        droppedFrames: this.droppedFrames });
    }
    return true;
  }
}
registerProcessor("pb-audio-sink", PBSinkProcessor);
`;

/** Interleaved float32 ring buffer.  Producers write interleaved PCM; the
 *  consumer drains whole frames.  Oldest frames are dropped on overflow (a
 *  live sink must never block or grow without bound), and that is counted. */
export class PcmRing {
  constructor({ channels = 2, capacityFrames = 8192 } = {}) {
    this.channels = Math.max(1, channels | 0);
    this.capacityFrames = Math.max(1, capacityFrames | 0);
    this.data = new Float32Array(this.capacityFrames * this.channels);
    this.writeFrame = 0;  // absolute frame counter (monotonic)
    this.readFrame = 0;
    this.droppedFrames = 0;
  }
  get availableFrames() { return this.writeFrame - this.readFrame; }
  clear() { this.readFrame = this.writeFrame; }

  /** Convert interleaved PCM bytes into floats and append them.
   *  @param {Uint8Array|Int16Array} pcm
   *  @param {number} bitsPerSample 8 or 16 (OpenSL SLDataFormat_PCM)
   *  @returns {number} frames appended (0 when the input holds none) */
  write(pcm, bitsPerSample = 16) {
    if (!pcm || !pcm.length) return 0;
    const ch = this.channels;
    let samples;
    let src;
    if (bitsPerSample === 8) {
      src = pcm instanceof Uint8Array ? pcm : new Uint8Array(pcm.buffer, pcm.byteOffset, pcm.byteLength);
      samples = null;
    } else {
      let bytes;
      if (pcm instanceof Uint8Array) bytes = pcm;
      else if (pcm instanceof ArrayBuffer) bytes = new Uint8Array(pcm);
      else bytes = new Uint8Array(pcm.buffer, pcm.byteOffset, pcm.byteLength);
      const count = Math.floor(bytes.length / 2);
      let view;
      if (bytes.byteOffset % 2 === 0) {
        view = new Int16Array(bytes.buffer, bytes.byteOffset, count);
      } else {
        view = new Int16Array(count);
        const dv = new DataView(bytes.buffer, bytes.byteOffset, count * 2);
        for (let i = 0; i < count; i++) view[i] = dv.getInt16(i * 2, true);
      }
      samples = view;
    }
    const sampleCount = samples ? samples.length : src.length;
    const frames = Math.floor(sampleCount / ch);
    if (!frames) return 0;
    // Drop oldest frames first so the newest audio always survives.
    const overflow = Math.max(0, (this.availableFrames + frames) - this.capacityFrames);
    if (overflow) {
      this.readFrame += overflow;
      this.droppedFrames += overflow;
    }
    let w = (this.writeFrame % this.capacityFrames) * ch;
    for (let f = 0; f < frames; f++) {
      for (let c = 0; c < ch; c++) {
        const i = f * ch + c;
        const v = samples ? samples[i] / 32768 : (src[i] - 128) / 128;
        this.data[w] = v;
        w++;
        if (w >= this.data.length) w = 0;
      }
    }
    this.writeFrame += frames;
    return frames;
  }

  /** Copy out up to `frames` frames of interleaved float32.  The returned
   *  array owns its memory so it can be transferred to an AudioWorklet. */
  read(frames) {
    const want = Math.min(Math.max(0, frames | 0), this.availableFrames);
    const ch = this.channels;
    const out = new Float32Array(want * ch);
    let r = (this.readFrame % this.capacityFrames) * ch;
    for (let i = 0; i < out.length; i++) {
      out[i] = this.data[r];
      r++;
      if (r >= this.data.length) r = 0;
    }
    this.readFrame += want;
    return out;
  }
}

const nowMs = (clock) => (typeof clock === "function"
  ? Number(clock())
  : (typeof performance !== "undefined" && performance.now
    ? performance.now() : Date.now()));

/**
 * Build a WebAudio sink.
 *
 * @param {object} [opts]
 * @param {boolean} [opts.enabled=true] false -> permanent no-op (state "off")
 * @param {number} [opts.sampleRate=44100] from the recovered SLDataFormat_PCM
 * @param {number} [opts.channels=2]
 * @param {number} [opts.bitsPerSample=16]
 * @param {number} [opts.ringMs=600] main-thread ring length
 * @param {Function} [opts.clock] monotonic ms clock (tests)
 * @param {object} [opts.audioContextCtor] injected ctor (tests)
 */
export function createAudioSink({
  enabled = true, sampleRate = 44100, channels = 2, bitsPerSample = 16,
  ringMs = 600, clock, audioContextCtor, workletSource,
} = {}) {
  const AC = audioContextCtor ||
    (typeof AudioContext === "function" ? AudioContext
      : (typeof webkitAudioContext === "function" ? webkitAudioContext : null));
  const ring = new PcmRing({ channels, capacityFrames: Math.max(1024,
    Math.round((sampleRate || 44100) * ringMs / 1000)) });
  const state0 = !enabled ? AUDIO_STATE.OFF
    : (!AC || typeof AC !== "function" ? AUDIO_STATE.UNAVAILABLE : AUDIO_STATE.IDLE);
  const stats = {
    state: state0,
    reason: !enabled ? "disabled by caller" :
      (!AC ? "no AudioContext in this realm" : null),
    sampleRate, channels, bitsPerSample,
    bytesFed: 0, framesFed: 0, framesPosted: 0, framesConsumed: 0,
    droppedFrames: 0, underruns: 0, workletDroppedFrames: 0,
    workletQueuedChunks: 0, worklet: "none", error: null,
    resumeCalls: 0, resumeOk: 0,
  };
  let ctx = null, node = null, scriptNode = null;
  let resumePromise = null;
  let framesAtStart = 0, startTime = 0;
  const fifo = []; // ScriptProcessor fallback queue (interleaved float32)

  const setState = (s, reason) => {
    stats.state = s;
    if (reason !== undefined) stats.reason = reason;
  };

  /** Frames pushed to the sink but not yet played back (estimated from the
   *  AudioContext playback clock).  Used by the pump to pace itself. */
  function bufferedFrames() {
    if (!ctx) return ring.availableFrames;
    if (stats.state !== AUDIO_STATE.RUNNING) return ring.availableFrames + fifoFrames();
    const played = Math.max(0, (ctx.currentTime - startTime) * (ctx.sampleRate || sampleRate));
    return Math.max(0, (stats.framesPosted - framesAtStart) - played) + ring.availableFrames;
  }
  function fifoFrames() {
    let n = 0;
    for (const c of fifo) n += c.length / channels;
    return n;
  }

  function postChunk(f32) {
    if (!f32.length) return;
    // Measure *before* the transfer: a transferred ArrayBuffer is detached on
    // the sender side, so f32.length is 0 by the time the counter would read
    // it (this silently broke the "how much is already queued" estimate).
    const frames = f32.length / channels;
    if (node && node.port) {
      try { node.port.postMessage({ type: "pcm", data: f32 }, [f32.buffer]); }
      catch { /* a closed context rejects posts; the ring keeps recording */ }
    } else if (scriptNode) {
      fifo.push(f32);
      if (fifo.length > 32) fifo.shift();
    }
    stats.framesPosted += frames;
  }

  /** Move everything the ring holds into the live node. */
  function drain() {
    while (ring.availableFrames > 0) {
      const frames = Math.min(ring.availableFrames, 2048);
      postChunk(ring.read(frames));
    }
  }

  /** Producer entry point (scene_opensl onPcm).  Never throws. */
  function push(pcm, bits = bitsPerSample) {
    if (stats.state === AUDIO_STATE.OFF || stats.state === AUDIO_STATE.CLOSED) return 0;
    let frames = 0;
    try { frames = ring.write(pcm, bits || 16); }
    catch (e) { stats.error = `ring write: ${e.message || e}`; return 0; }
    stats.bytesFed += pcm && pcm.length ? pcm.length : 0;
    stats.framesFed += frames;
    stats.droppedFrames = ring.droppedFrames;
    if (stats.state === AUDIO_STATE.RUNNING) drain();
    return frames;
  }

  async function startWorkletOrScript() {
    const WorkletCtor = typeof Blob === "function" && typeof URL !== "undefined" &&
      typeof URL.createObjectURL === "function" && ctx.audioWorklet;
    if (WorkletCtor) {
      const url = URL.createObjectURL(new Blob([workletSource || WORKLET_SOURCE],
        { type: "application/javascript" }));
      try {
        await ctx.audioWorklet.addModule(url);
      } finally {
        try { URL.revokeObjectURL(url); } catch { /* nothing to revoke */ }
      }
      const n = new AudioWorkletNode(ctx, "pb-audio-sink", {
        numberOfInputs: 0, numberOfOutputs: 1, outputChannelCount: [channels],
        processorOptions: { channels, maxChunks: 4 },
      });
      n.port.onmessage = (event) => {
        const msg = event.data || {};
        if (msg.type === "stats") {
          stats.underruns = msg.underruns | 0;
          stats.workletQueuedChunks = msg.queuedChunks | 0;
          if (msg.droppedFrames != null) stats.workletDroppedFrames = msg.droppedFrames | 0;
        }
      };
      n.connect(ctx.destination);
      node = n;
      stats.worklet = "audioworklet";
      return;
    }
    // Defensive fallback: ScriptProcessorNode exists in every engine that has
    // an AudioContext.  Same ring, bigger callbacks.
    const sp = ctx.createScriptProcessor(2048, 0, channels);
    sp.onaudioprocess = (event) => {
      const out = event.outputBuffer;
      const frames = out.length;
      for (let c = 0; c < out.numberOfChannels; c++) out.getChannelData(c).fill(0);
      let done = 0;
      while (done < frames && fifo.length) {
        const chunk = fifo[0];
        const left = chunk.length / channels;
        const n = Math.min(frames - done, left);
        for (let c = 0; c < out.numberOfChannels; c++) {
          const dst = out.getChannelData(c);
          for (let i = 0; i < n; i++) dst[done + i] += chunk[i * channels + c];
        }
        if (n >= left) { fifo.shift(); }
        else { fifo[0] = chunk.subarray(n * channels); }
        done += n;
      }
      if (done < frames) stats.underruns++;
    };
    sp.connect(ctx.destination);
    scriptNode = sp;
    stats.worklet = "scriptprocessor";
  }

  /** Create/resume the AudioContext.  Call from a user gesture. */
  function resume() {
    if (stats.state === AUDIO_STATE.OFF || stats.state === AUDIO_STATE.UNAVAILABLE)
      return Promise.resolve(false);
    if (resumePromise) return resumePromise;
    stats.resumeCalls++;
    setState(AUDIO_STATE.STARTING, null);
    resumePromise = (async () => {
      try {
        if (!ctx) {
          ctx = new AC({ sampleRate, latencyHint: "interactive" });
          await startWorkletOrScript();
        }
        if (ctx.state === "suspended") await ctx.resume();
        if (ctx.state !== "running") {
          setState(AUDIO_STATE.SUSPENDED, `AudioContext state ${ctx.state}`);
          return false;
        }
        // Anything written before the gesture is stale: start at "now".
        ring.clear();
        ring.droppedFrames = 0; // pre-gesture overflow must not look like glitches
        fifo.length = 0;
        if (node && node.port) node.port.postMessage({ type: "flush" });
        framesAtStart = stats.framesPosted;
        startTime = ctx.currentTime;
        setState(AUDIO_STATE.RUNNING, null);
        stats.resumeOk++;
        drain();
        return true;
      } catch (e) {
        stats.error = `resume: ${e.message || e}`;
        setState(AUDIO_STATE.FAILED, stats.error);
        return false;
      }
    })();
    return resumePromise;
  }

  function close() {
    try { node?.disconnect?.(); } catch { /* already detached */ }
    try { scriptNode?.disconnect?.(); } catch { /* already detached */ }
    try { ctx?.close?.(); } catch { /* already closed */ }
    node = null; scriptNode = null; ctx = null;
    resumePromise = null;
    setState(AUDIO_STATE.CLOSED, "closed by caller");
  }

  function telemetry() {
    return {
      state: stats.state,
      reason: stats.reason || null,
      worklet: stats.worklet,
      sampleRate, channels, bitsPerSample,
      bytesFed: stats.bytesFed,
      framesFed: stats.framesFed,
      framesPosted: Math.round(stats.framesPosted),
      bufferedFrames: Math.round(bufferedFrames()),
      ringAvailableFrames: ring.availableFrames,
      droppedFrames: ring.droppedFrames + (stats.workletDroppedFrames | 0),
      underruns: stats.underruns,
      queuedChunks: stats.workletQueuedChunks | 0,
      contextState: ctx ? ctx.state : null,
      error: stats.error || null,
    };
  }

  return {
    states: AUDIO_STATE,
    ring,
    stats,
    push,
    drain,
    resume,
    close,
    telemetry,
    bufferedFrames,
    get state() { return stats.state; },
    get running() { return stats.state === AUDIO_STATE.RUNNING; },
    get clock() { return nowMs(clock); },
  };
}

export default createAudioSink;

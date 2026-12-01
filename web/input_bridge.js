/* Payback 2 GameActivity input-buffer bridge (classic Worker script).
 * Static ABI evidence and integration instructions: ../WEB_INPUT_ABI.md.
 * No Java objects, Unicorn register changes, DOM access, or implicit installs.
 */
(function installPaybackInputBridge(root) {
  "use strict";

  const ABI = Object.freeze({
    headerSize: 0x30,
    motionSize: 0x6e0,
    keySize: 0x40,
    maxPointers: 8,
    pointerOffset: 0x3c,
    pointerSize: 0xd0,
    axisOffset: 8,
    axisCount: 48,
    rawXOffset: 0xc8,
    rawYOffset: 0xcc,
    historySizeOffset: 0x6bc,
    historyMillisOffset: 0x6c0,
    historyNanosOffset: 0x6c8,
    historyAxesOffset: 0x6d0,
    xPrecisionOffset: 0x6d8,
    yPrecisionOffset: 0x6dc,
  });
  const ANDROID = Object.freeze({
    DOWN: 0, UP: 1, MOVE: 2, CANCEL: 3, POINTER_DOWN: 5, POINTER_UP: 6,
    ACTION_MASK: 0xff, POINTER_INDEX_SHIFT: 8,
    SOURCE_TOUCHSCREEN: 0x1002, SOURCE_KEYBOARD: 0x101,
    TOOL_FINGER: 1, TOOL_STYLUS: 2, TOOL_MOUSE: 3,
    KEY_BACK: 4,
    META_SHIFT_ON: 1, META_ALT_ON: 2, META_CTRL_ON: 0x1000, META_META_ON: 0x10000,
  });
  const MAX_NS = 0x7fffffffffffffffn;
  const KEY_CODES = Object.freeze({
    Escape: 4, BrowserBack: 4,
    ArrowUp: 19, ArrowDown: 20, ArrowLeft: 21, ArrowRight: 22,
    Enter: 66, NumpadEnter: 160, Space: 62, Tab: 61,
    Backspace: 67, Delete: 112, Insert: 124,
    Home: 122, End: 123, PageUp: 92, PageDown: 93,
    ShiftLeft: 59, ShiftRight: 60, AltLeft: 57, AltRight: 58,
    ControlLeft: 113, ControlRight: 114, MetaLeft: 117, MetaRight: 118,
    CapsLock: 115, NumLock: 143, ScrollLock: 116,
    Minus: 69, Equal: 70, BracketLeft: 71, BracketRight: 72,
    Backslash: 73, Semicolon: 74, Quote: 75, Backquote: 68,
    Comma: 55, Period: 56, Slash: 76,
    NumpadDivide: 154, NumpadMultiply: 155, NumpadSubtract: 156,
    NumpadAdd: 157, NumpadDecimal: 158, NumpadEqual: 161,
  });

  function keyCodeFor(code) {
    if (typeof code !== "string") return null;
    if (Object.prototype.hasOwnProperty.call(KEY_CODES, code)) return KEY_CODES[code];
    if (/^Key[A-Z]$/.test(code)) return 29 + code.charCodeAt(3) - 65;
    if (/^Digit[0-9]$/.test(code)) return 7 + code.charCodeAt(5) - 48;
    if (/^Numpad[0-9]$/.test(code)) return 144 + code.charCodeAt(6) - 48;
    const f = /^F([1-9]|1[0-2])$/.exec(code);
    return f ? 130 + Number(f[1]) : null;
  }

  function createState() {
    return {
      pendingMotion: [], pendingKeys: [], pointers: new Map(), keys: new Map(),
      lastTimeNs: 0n, gestureDownTimeNs: 0n, nextSlot: 0,
      stats: { motion: 0, keys: 0, rejected: 0, coalescedMotion: 0, coalescedKeys: 0,
        discardedMoves: 0, discardedRepeats: 0, batches: 0 },
    };
  }

  function boundedInteger(value, min, max, name) {
    if (!Number.isSafeInteger(value) || value < min || value > max) {
      throw new RangeError(name + " is outside its supported integer range");
    }
    return value;
  }
  function i32(value, fallback) {
    if (value === undefined) return fallback === undefined ? 0 : fallback;
    return boundedInteger(value, -0x80000000, 0x7fffffff, "event field");
  }
  function finite(value, fallback) {
    if (value === undefined && fallback !== undefined) return fallback;
    if (typeof value !== "number" || !Number.isFinite(value)) {
      throw new TypeError("event coordinate/axis must be finite");
    }
    return value;
  }
  function clamp(value, low, high) { return Math.min(high, Math.max(low, value)); }
  function address(value, size) {
    const n = typeof value === "bigint" ? Number(value) : value;
    boundedInteger(n, 1, Number.MAX_SAFE_INTEGER, "guest address");
    boundedInteger(size, 0, Number.MAX_SAFE_INTEGER, "guest size");
    if (!Number.isSafeInteger(n + size)) throw new RangeError("guest range overflows");
    return n;
  }
  function nsFromMilliseconds(ms) {
    finite(ms);
    if (ms < 0) throw new RangeError("event time cannot be negative");
    const whole = Math.trunc(ms);
    if (!Number.isSafeInteger(whole)) throw new RangeError("event time loses precision");
    const ns = BigInt(whole) * 1000000n + BigInt(Math.trunc((ms - whole) * 1000000));
    if (ns > MAX_NS) throw new RangeError("event time exceeds int64");
    return ns;
  }
  function metaFor(payload) {
    if (payload.metaState !== undefined) return i32(payload.metaState);
    return (payload.shiftKey ? ANDROID.META_SHIFT_ON : 0) |
      (payload.altKey ? ANDROID.META_ALT_ON : 0) |
      (payload.ctrlKey ? ANDROID.META_CTRL_ON : 0) |
      (payload.metaKey ? ANDROID.META_META_ON : 0);
  }
  function newRecord(size) {
    const bytes = new Uint8Array(size);
    return { bytes, view: new DataView(bytes.buffer) };
  }

  function encodeMotion(event) {
    const { bytes, view: v } = newRecord(ABI.motionSize);
    v.setInt32(0, event.deviceId, true);
    v.setInt32(4, ANDROID.SOURCE_TOUCHSCREEN, true);
    v.setInt32(8, event.action, true);
    v.setBigInt64(0x10, event.eventTimeNs, true);
    v.setBigInt64(0x18, event.downTimeNs, true);
    v.setInt32(0x20, event.flags, true);
    v.setInt32(0x24, event.metaState, true);
    v.setInt32(0x28, event.actionButton, true);
    v.setInt32(0x2c, event.buttonState, true);
    v.setInt32(0x30, event.classification, true);
    v.setInt32(0x34, event.edgeFlags, true);
    v.setUint32(0x38, event.pointers.length, true);
    event.pointers.forEach((p, index) => {
      const base = ABI.pointerOffset + index * ABI.pointerSize;
      v.setInt32(base, p.id, true);
      v.setInt32(base + 4, p.toolType, true);
      const axes = [p.x, p.y, p.pressure, p.size, p.touchMajor, p.touchMinor];
      axes.forEach((value, axis) => v.setFloat32(base + 8 + axis * 4, value, true));
      v.setFloat32(base + 8 + 8 * 4, p.orientation, true);
      v.setFloat32(base + ABI.rawXOffset, p.rawX, true);
      v.setFloat32(base + ABI.rawYOffset, p.rawY, true);
    });
    // historySize and all three owning history pointers remain zero.
    v.setFloat32(ABI.xPrecisionOffset, 1, true);
    v.setFloat32(ABI.yPrecisionOffset, 1, true);
    return bytes;
  }

  function encodeKey(event) {
    const { bytes, view: v } = newRecord(ABI.keySize);
    v.setInt32(0, event.deviceId, true);
    v.setInt32(4, ANDROID.SOURCE_KEYBOARD, true);
    v.setInt32(8, event.action, true);
    v.setBigInt64(0x10, event.eventTimeNs, true);
    v.setBigInt64(0x18, event.downTimeNs, true);
    v.setInt32(0x20, event.flags, true);
    v.setInt32(0x24, event.metaState, true);
    v.setInt32(0x28, event.modifiers, true);
    v.setInt32(0x2c, event.repeatCount, true);
    v.setInt32(0x30, event.keyCode, true);
    v.setInt32(0x34, event.scanCode, true);
    v.setInt32(0x38, event.unicodeChar, true);
    return bytes;
  }

  function create(options) {
    options = options || {};
    const memory = options.memory;
    if (!memory || typeof memory.read !== "function" || typeof memory.write !== "function" ||
        typeof memory.alloc !== "function") {
      throw new TypeError("memory.read, memory.write and memory.alloc must be injected");
    }
    const state = options.state || createState();
    if (!Array.isArray(state.pendingMotion) || !Array.isArray(state.pendingKeys) ||
        !state.pointers || !state.keys || typeof state.pointers.set !== "function" ||
        typeof state.keys.set !== "function" || typeof state.lastTimeNs !== "bigint" ||
        !state.stats) throw new TypeError("state must come from createState()");
    const motionCapacity = boundedInteger(options.motionCapacity === undefined ? 16 : options.motionCapacity,
      1, 256, "motion capacity");
    const keyCapacity = boundedInteger(options.keyCapacity === undefined ? 4 : options.keyCapacity,
      1, 256, "key capacity");
    const maxPendingMotion = boundedInteger(options.maxPendingMotion === undefined ? 256 : options.maxPendingMotion,
      2, 65536, "pending motion limit");
    const maxPendingKeys = boundedInteger(options.maxPendingKeys === undefined ? 128 : options.maxPendingKeys,
      2, 65536, "pending key limit");
    let width = boundedInteger(options.width === undefined ? 1920 : options.width, 1, 65535, "width");
    let height = boundedInteger(options.height === undefined ? 1080 : options.height, 1, 65535, "height");
    const clock = options.clock || (() => root.performance ? root.performance.now() : 0);
    if (typeof clock !== "function") throw new TypeError("clock must return monotonic milliseconds");
    // Translated scene_threads guests need DOWN and UP in distinct frame buffers:
    // their UI accumulator sees a single frame's final pointer state, so a same-
    // batch tap is invisible.  The emulator/default keeps its original batching.
    const splitContactTransitions = options.splitContactTransitions === true;
    const slots = [];
    const arenaSize = ABI.headerSize + motionCapacity * ABI.motionSize + keyCapacity * ABI.keySize;

    function write(ptr, bytes) {
      address(ptr, bytes.length);
      memory.write(ptr, bytes);
    }
    function headerBytes(slot, motionCount, keyCount) {
      const { bytes, view: v } = newRecord(ABI.headerSize);
      v.setBigUint64(0, BigInt(slot.motionAddress), true);
      v.setBigUint64(8, BigInt(motionCount), true);
      v.setBigUint64(0x10, BigInt(motionCapacity), true);
      v.setBigUint64(0x18, BigInt(slot.keyAddress), true);
      v.setBigUint64(0x20, BigInt(keyCount), true);
      v.setBigUint64(0x28, BigInt(keyCapacity), true);
      return bytes;
    }
    for (let index = 0; index < 2; index++) {
      const ptr = address(memory.alloc(arenaSize), arenaSize);
      if (ptr % 8) throw new RangeError("input arena must be 8-byte aligned");
      if (slots.some(s => ptr < s.address + arenaSize && s.address < ptr + arenaSize)) {
        throw new RangeError("input arena allocations overlap");
      }
      const slot = Object.freeze({ address: ptr, size: arenaSize,
        motionAddress: ptr + ABI.headerSize,
        keyAddress: ptr + ABI.headerSize + motionCapacity * ABI.motionSize });
      slots.push(slot);
      write(ptr, headerBytes(slot, 0, 0));
    }

    function readHeader(slot) {
      const bytes = new Uint8Array(memory.read(slot.address, ABI.headerSize));
      if (bytes.length !== ABI.headerSize) throw new RangeError("short input header read");
      const v = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
      const m = v.getBigUint64(8, true), k = v.getBigUint64(0x20, true);
      if (v.getBigUint64(0, true) !== BigInt(slot.motionAddress) ||
          v.getBigUint64(0x18, true) !== BigInt(slot.keyAddress) ||
          v.getBigUint64(0x10, true) !== BigInt(motionCapacity) ||
          v.getBigUint64(0x28, true) !== BigInt(keyCapacity) ||
          m > BigInt(motionCapacity) || k > BigInt(keyCapacity)) {
        throw new RangeError("input header ownership/capacity was corrupted");
      }
      return { motion: Number(m), keys: Number(k) };
    }
    function timeFor(payload) {
      let time;
      if (payload.timeStampNs !== undefined) {
        time = payload.timeStampNs;
        if (typeof time === "number" && Number.isSafeInteger(time)) time = BigInt(time);
        if (typeof time !== "bigint" || time < 0n || time > MAX_NS) {
          throw new RangeError("timeStampNs must be a nonnegative int64");
        }
      } else {
        const ms = payload.timeStampMs !== undefined ? payload.timeStampMs :
          payload.timeStamp !== undefined ? payload.timeStamp : clock();
        time = nsFromMilliseconds(ms);
      }
      return time < state.lastTimeNs ? state.lastTimeNs : time;
    }
    function reject() { state.stats.rejected++; return false; }

    // Reserve one future release per active contact/key. Critical UP/CANCEL events
    // cannot be crowded out by MOVE/autorepeat traffic after an accepted DOWN.
    function append(queue, event, limit, reserve, kind) {
      const isMotion = kind === "Motion";
      const discardable = isMotion ? e => e.action === ANDROID.MOVE :
        e => e.action === ANDROID.DOWN && e.repeatCount > 0;
      const last = queue[queue.length - 1];
      const canCoalesce = last && (isMotion ?
        event.action === ANDROID.MOVE && last.action === ANDROID.MOVE &&
        event.pointers.length === last.pointers.length &&
        event.pointers.every((p, i) => p.id === last.pointers[i].id) :
        event.action === ANDROID.DOWN && event.repeatCount > 0 &&
        last.action === ANDROID.DOWN && last.repeatCount > 0 && last.keyCode === event.keyCode);
      if (canCoalesce) {
        queue[queue.length - 1] = event;
        state.stats["coalesced" + kind]++;
        return true;
      }
      const needed = Math.max(0, queue.length + 1 + reserve - limit);
      const drops = [];
      for (let i = 0; i < queue.length && drops.length < needed; i++) {
        if (discardable(queue[i])) drops.push(i);
      }
      if (drops.length < needed) return false;
      for (let i = drops.length - 1; i >= 0; i--) queue.splice(drops[i], 1);
      state.stats[isMotion ? "discardedMoves" : "discardedRepeats"] += drops.length;
      queue.push(event);
      return true;
    }

    function pointerFrom(payload, old, id) {
      const x = clamp(finite(payload.x, old && old.x), 0, width - 1);
      const y = clamp(finite(payload.y, old && old.y), 0, height - 1);
      let toolType = old ? old.toolType : ANDROID.TOOL_FINGER;
      if (payload.pointerType !== undefined) {
        const tools = { touch: ANDROID.TOOL_FINGER, pen: ANDROID.TOOL_STYLUS, mouse: ANDROID.TOOL_MOUSE };
        if (typeof payload.pointerType !== "string" ||
            !Object.prototype.hasOwnProperty.call(tools, payload.pointerType)) {
          throw new TypeError("unsupported pointerType");
        }
        toolType = tools[payload.pointerType];
      }
      return {
        id, x, y, toolType,
        rawX: clamp(finite(payload.rawX, x), 0, width - 1),
        rawY: clamp(finite(payload.rawY, y), 0, height - 1),
        pressure: clamp(finite(payload.pressure, payload.type === "up" ? 0 : old ? old.pressure : 1), 0, 1),
        size: clamp(finite(payload.size, old ? old.size : 0), 0, 1),
        touchMajor: clamp(finite(payload.width, old ? old.touchMajor : 0), 0, 65535),
        touchMinor: clamp(finite(payload.height, old ? old.touchMinor : 0), 0, 65535),
        orientation: clamp(finite(payload.orientation, old ? old.orientation : 0), -Math.PI, Math.PI),
      };
    }
    function enqueuePointer(payload) {
      if (!payload || typeof payload !== "object") return reject();
      try {
        const type = payload.type;
        if (!["down", "move", "up", "cancel"].includes(type)) return reject();
        const browserId = boundedInteger(payload.pointerId === undefined ? 0 : payload.pointerId,
          0, Number.MAX_SAFE_INTEGER, "pointerId");
        const old = state.pointers.get(browserId);
        if (type !== "cancel" && (type === "down" ? !!old : !old)) return reject();
        if (type === "cancel" && (state.pointers.size === 0 ||
            (payload.pointerId !== undefined && !old))) return reject();
        if (type === "down" && state.pointers.size >= ABI.maxPointers) return reject();
        const time = timeFor(payload);
        const next = new Map(state.pointers);
        let downTime = state.gestureDownTimeNs;
        let action, snapshot;
        if (type === "cancel") {
          action = ANDROID.CANCEL;
          const cancelled = payload.pointerId === undefined ? Array.from(next.keys()) : [browserId];
          snapshot = cancelled.map(id => ({ ...next.get(id), pressure: 0 }));
          cancelled.forEach(id => next.delete(id));
        } else {
          let id = old && old.id;
          if (type === "down") {
            const used = new Set(Array.from(next.values(), p => p.id));
            id = 0;
            while (used.has(id)) id++;
            if (next.size === 0) downTime = time;
          }
          next.set(browserId, pointerFrom(payload, old, id));
          snapshot = Array.from(next.values(), p => ({ ...p }));
          const index = Array.from(next.keys()).indexOf(browserId);
          if (type === "down") action = snapshot.length === 1 ? ANDROID.DOWN :
            ANDROID.POINTER_DOWN | (index << ANDROID.POINTER_INDEX_SHIFT);
          else if (type === "up") {
            action = snapshot.length === 1 ? ANDROID.UP :
              ANDROID.POINTER_UP | (index << ANDROID.POINTER_INDEX_SHIFT);
            next.delete(browserId);
          } else action = ANDROID.MOVE;
        }
        const event = { action, pointers: snapshot, eventTimeNs: time, downTimeNs: downTime,
          deviceId: i32(payload.deviceId), flags: i32(payload.flags), metaState: metaFor(payload),
          actionButton: i32(payload.actionButton), buttonState: i32(payload.buttons),
          classification: i32(payload.classification), edgeFlags: i32(payload.edgeFlags) };
        if (type === "cancel") {
          // Payback's raw 0xea828 CANCEL consumer handles one selected ID only.
          // Fan out to single-contact records; a multi-pointer CANCEL leaves the
          // other contacts pressed. Preflight the complete batch before changing state.
          const events = snapshot.map(p => ({ ...event, pointers: [p] }));
          if (state.pendingMotion.length + events.length + next.size > maxPendingMotion) return reject();
          state.pendingMotion.push(...events);
        } else if (!append(state.pendingMotion, event, maxPendingMotion, next.size, "Motion")) return reject();
        state.pointers = next;
        state.gestureDownTimeNs = next.size ? downTime : 0n;
        state.lastTimeNs = time;
        state.stats.motion += type === "cancel" ? snapshot.length : 1;
        return true;
      } catch (error) {
        if (error instanceof TypeError || error instanceof RangeError) return reject();
        throw error;
      }
    }

    function enqueueKey(payload) {
      if (!payload || typeof payload !== "object" || typeof payload.isDown !== "boolean") return reject();
      try {
        const code = payload.androidKeyCode === undefined ? keyCodeFor(payload.code) :
          boundedInteger(payload.androidKeyCode, 0, 0x7fffffff, "androidKeyCode");
        if (code === null) return reject();
        const previous = state.keys.get(code);
        if (!payload.isDown && !previous) return reject();
        const time = timeFor(payload);
        const repeatCount = payload.isDown && previous ?
          boundedInteger(previous.repeatCount + 1, 0, 0x7fffffff, "repeat count") : 0;
        const downTime = previous ? previous.downTimeNs : time;
        const unicode = payload.unicodeChar !== undefined ? i32(payload.unicodeChar) :
          typeof payload.key === "string" && Array.from(payload.key).length === 1 ? payload.key.codePointAt(0) : 0;
        const metaState = metaFor(payload);
        const event = { action: payload.isDown ? ANDROID.DOWN : ANDROID.UP, keyCode: code,
          eventTimeNs: time, downTimeNs: downTime, repeatCount, unicodeChar: unicode,
          deviceId: i32(payload.deviceId), flags: i32(payload.flags), metaState,
          modifiers: i32(payload.modifiers, metaState), scanCode: i32(payload.scanCode) };
        const reserve = state.keys.size + (payload.isDown ? previous ? 0 : 1 : -1);
        if (!append(state.pendingKeys, event, maxPendingKeys, reserve, "Keys")) return reject();
        if (payload.isDown) state.keys.set(code, { downTimeNs: downTime, repeatCount });
        else state.keys.delete(code);
        state.lastTimeNs = time;
        state.stats.keys++;
        return true;
      } catch (error) {
        if (error instanceof TypeError || error instanceof RangeError) return reject();
        throw error;
      }
    }

    function swapInputBuffers() {
      if (!state.pendingMotion.length && !state.pendingKeys.length) return 0;
      let slot, index;
      for (let n = 0; n < slots.length; n++) {
        const i = (state.nextSlot + n) % slots.length;
        const counts = readHeader(slots[i]);
        if (!counts.motion && !counts.keys) { slot = slots[i]; index = i; break; }
      }
      if (!slot) return 0; // Never reuse a still-borrowed guest buffer.
      let motionCount = Math.min(state.pendingMotion.length, motionCapacity);
      if (splitContactTransitions) {
        // Let the guest see a pressed frame even if both edges arrived before
        // its next input pump. Preserve order and allow distinct contacts.
        const transitioned = new Set();
        for (let i = 0; i < motionCount; i++) {
          const event = state.pendingMotion[i];
          const action = event.action & ANDROID.ACTION_MASK;
          if (action === ANDROID.MOVE) continue;
          const pointerIndex = (event.action >> ANDROID.POINTER_INDEX_SHIFT) & 0xff;
          const id = event.pointers[pointerIndex].id;
          if (transitioned.has(id)) {
            motionCount = i;
            break;
          }
          transitioned.add(id);
        }
      }
      const motions = state.pendingMotion.slice(0, motionCount);
      const keys = state.pendingKeys.slice(0, keyCapacity);
      motions.forEach((e, i) => write(slot.motionAddress + i * ABI.motionSize, encodeMotion(e)));
      keys.forEach((e, i) => write(slot.keyAddress + i * ABI.keySize, encodeKey(e)));
      write(slot.address, headerBytes(slot, motions.length, keys.length)); // Publish counts last.
      state.pendingMotion.splice(0, motions.length);
      state.pendingKeys.splice(0, keys.length);
      state.nextSlot = (index + 1) % slots.length;
      state.stats.batches++;
      return slot.address;
    }
    function clear(ptr, countOffset) {
      const slot = slots.find(s => BigInt(s.address) === (typeof ptr === "bigint" ? ptr :
        Number.isSafeInteger(ptr) && ptr >= 0 ? BigInt(ptr) : -1n));
      if (!slot) return false;
      readHeader(slot);
      write(slot.address + countOffset, new Uint8Array(8));
      return true;
    }
    function cancelAll(payload) {
      payload = payload || {};
      let count = 0;
      if (state.pointers.size && enqueuePointer({ ...payload, type: "cancel", pointerId: undefined })) count++;
      for (const code of Array.from(state.keys.keys())) {
        if (enqueueKey({ ...payload, androidKeyCode: code, isDown: false })) count++;
      }
      return count;
    }

    return Object.freeze({
      state, slots: Object.freeze(slots), enqueuePointer, enqueueKey, cancelAll, swapInputBuffers,
      clearMotionEvents: ptr => clear(ptr, 8), clearKeyEvents: ptr => clear(ptr, 0x20),
      hasPending: () => !!(state.pendingMotion.length || state.pendingKeys.length),
      setSurfaceSize(w, h) {
        const newWidth = boundedInteger(w, 1, 65535, "width");
        const newHeight = boundedInteger(h, 1, 65535, "height");
        width = newWidth; height = newHeight;
        for (const [id, p] of state.pointers) {
          state.pointers.set(id, { ...p, x: clamp(p.x, 0, width - 1), y: clamp(p.y, 0, height - 1),
            rawX: clamp(p.rawX, 0, width - 1), rawY: clamp(p.rawY, 0, height - 1) });
        }
      },
    });
  }

  root.PaybackInputBridge = Object.freeze({ ABI, ANDROID, keyCodeFor, createState, create });
})(typeof self !== "undefined" ? self : globalThis);

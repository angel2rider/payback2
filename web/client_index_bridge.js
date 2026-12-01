/**
 * Isolated GLES client-index-array adapter (classic Worker script).
 * This does NOT stage vertex arrays: audited native vertex paths use VBO offsets.
 * Install after GLES shims, before draws; do not modify guest PC/LR/registers.
 *
 * installClientIndexBridge({ engine, uc, gl, replaceShim, getShimHandler,
 *   maxTransferBytes?: 16*1024*1024, onClientDraw?: (metadata) => {} });
 * getShimHandler(name) returns the existing worker trampoline handler. Chaining
 * it preserves the worker's draw counter and native return convention. An engine
 * read proxy changes ONLY the host shim's X3 view to zero after staging; actual
 * guest registers and all other methods remain untouched.
 *
 * With an EBO already bound, pass through exactly (indices is a GPU byte offset).
 * With no EBO and positive valid count/type, copy guest indices into one owned
 * temporary EBO, draw at offset zero, and restore the prior current-VAO EBO in
 * finally. No glGetError consumption, shader/resource-map edits, or implicit IO.
 */
(function (root) {
  "use strict";
  const ELEMENT_ARRAY_BUFFER = 0x8893;
  const ELEMENT_ARRAY_BUFFER_BINDING = 0x8895;
  const STREAM_DRAW = 0x88e0;
  const sizes = new Map([[0x1401, 1], [0x1403, 2], [0x1405, 4]]);
  root.installClientIndexBridge = function installClientIndexBridge(options) {
    const o = options || {};
    const { engine, uc, gl, replaceShim, getShimHandler } = o;
    if (!engine || !uc || typeof replaceShim !== "function" || typeof getShimHandler !== "function") {
      throw new TypeError("Client index bridge requires engine/uc and shim accessors");
    }
    const old = getShimHandler("glDrawElements");
    if (typeof old !== "function") throw new TypeError("Existing glDrawElements handler required");
    const maxBytes = o.maxTransferBytes === undefined ? 16 * 1024 * 1024 : o.maxTransferBytes;
    if (!Number.isSafeInteger(maxBytes) || maxBytes <= 0) throw new RangeError("Invalid client index transfer limit");
    const stats = { clientDraws: 0, clientBytes: 0, forwardedDraws: 0 };
    let temporary = null;
    function safeUnsigned(e, index) {
      return BigInt.asUintN(64, BigInt(e.reg_read_i64(uc["ARM64_REG_X" + index])));
    }
    function draw(e) {
      e = e || engine;
      if (!gl) { stats.forwardedDraws++; return old(e); }
      const bound = gl.getParameter(ELEMENT_ARRAY_BUFFER_BINDING);
      const count = Number(BigInt.asIntN(32, safeUnsigned(e, 1)));
      const type = Number(BigInt.asUintN(32, safeUnsigned(e, 2)));
      const elementBytes = sizes.get(type);
      // Let the original/WebGL validation handle invalid counts/types and zero
      // draws; never turn an invalid count/type into a client-memory transfer.
      if (bound !== null && bound !== undefined || count <= 0 || !elementBytes) {
        stats.forwardedDraws++;
        return old(e);
      }
      const pointer = Number(safeUnsigned(e, 3));
      const length = count * elementBytes;
      if (!Number.isSafeInteger(pointer) || pointer <= 0 || !Number.isSafeInteger(pointer + length)) {
        throw new RangeError("Invalid native client index pointer");
      }
      if (!Number.isSafeInteger(length) || length > maxBytes) throw new RangeError("Client index transfer exceeds safety limit");
      const bytes = new Uint8Array(engine.mem_read(pointer, length));
      if (bytes.byteLength !== length) throw new RangeError("Short native client index read");
      if (!temporary) {
        temporary = gl.createBuffer();
        if (!temporary) throw new Error("Unable to allocate temporary client index EBO");
      }
      const hostView = new Proxy(e, {
        get(target, key) {
          if (key === "reg_read_i64") return register => register === uc.ARM64_REG_X3 ? 0n : target.reg_read_i64(register);
          const value = Reflect.get(target, key, target);
          return typeof value === "function" ? value.bind(target) : value;
        }
      });
      try {
        gl.bindBuffer(ELEMENT_ARRAY_BUFFER, temporary);
        gl.bufferData(ELEMENT_ARRAY_BUFFER, bytes, STREAM_DRAW);
        const result = old(hostView);
        stats.clientDraws++;
        stats.clientBytes += length;
        if (typeof o.onClientDraw === "function") {
          o.onClientDraw({ pointer, count, type, bytes: length });
        }
        return result;
      } finally {
        // EBO binding is VAO state in WebGL2: restore it on THIS current VAO,
        // never switch VAOs or leave our private resource captured by it.
        gl.bindBuffer(ELEMENT_ARRAY_BUFFER, bound || null);
      }
    }
    replaceShim("glDrawElements", draw);
    return Object.freeze({ stats,
      dispose() { if (temporary) { gl.deleteBuffer(temporary); temporary = null; } }
    });
  };
})(typeof self !== "undefined" ? self : globalThis);

// Stateless ES Module helper worker for parallel single-block WASM PoW verification.
//
// Zero network I/O, zero OPFS, zero consensus fork-choice: receives pre-fetched WASM bytes
// once, then verifies individual canonical 1-block NPK1 packs via fresh `NocketWasm` instances.

import initWasm, { NocketWasm } from "./nocket_wasm.js";

let ready = false;
let requiredK = 1;
let upstreamCount = 1;

self.addEventListener("message", async (event) => {
  const msg = event.data;
  if (!msg || typeof msg !== "object") {
    return;
  }
  if (msg.type === "init") {
    try {
      await initWasm({ module_or_path: msg.wasmBytes });
      requiredK = msg.requiredK;
      upstreamCount = msg.upstreamCount;
      ready = true;
      self.postMessage({ type: "ready" });
    } catch (err) {
      self.postMessage({
        type: "init_error",
        detail: err instanceof Error ? err.message : String(err),
      });
    }
    return;
  }
  if (msg.type === "verify") {
    if (!ready) {
      self.postMessage({
        type: "verify_error",
        index: msg.index,
        detail: "helper worker not initialized",
      });
      return;
    }
    let verifier = null;
    try {
      verifier = new NocketWasm(requiredK, upstreamCount);
      const rawOutcome = verifier.pokeProofPack(1, msg.packBytes);
      self.postMessage({ type: "result", index: msg.index, rawOutcome });
    } catch (err) {
      self.postMessage({
        type: "verify_error",
        index: msg.index,
        detail: err instanceof Error ? err.message : String(err),
      });
    } finally {
      if (verifier !== null) {
        try {
          verifier.free();
        } catch {
          // Best-effort WASM cleanup.
        }
      }
    }
  }
});

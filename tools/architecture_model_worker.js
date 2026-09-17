// Builds the living-architecture model off the main thread.
//
// generate_architecture.buildModel() walks tools/, reads the 7k-line provider
// and several large files to derive the endpoint/tab inventory. On a
// OneDrive-backed checkout that is ~11s of synchronous fs work, and it ran on
// every single /v1/architecture/model request with no cache. While it ran the
// Node event loop was blocked, so /v1/architecture itself (a static file read)
// took 32s and /health timed out — the whole provider looked dead.
//
// The build now happens in a worker thread and the result is cached, so the
// page opens immediately and the model is only recomputed when it goes stale.

const { Worker, isMainThread, parentPort } = require("worker_threads");

if (!isMainThread && parentPort) {
  try {
    const model = require("./generate_architecture").buildModel();
    parentPort.postMessage({ ok: true, model });
  } catch (error) {
    parentPort.postMessage({ ok: false, error: error?.message || String(error) });
  }
}

const CACHE_TTL_MS = 5 * 60_000;

const state = { model: null, at: 0, inflight: null };

function buildInWorker(timeoutMs = 120_000) {
  return new Promise((resolve) => {
    let worker;
    try {
      worker = new Worker(__filename);
    } catch (error) {
      return resolve({ ok: false, error: error?.message || String(error) });
    }
    const killTimer = setTimeout(() => worker.terminate().catch(() => {}), timeoutMs);
    if (typeof killTimer.unref === "function") killTimer.unref();
    let settled = false;
    const finish = (value) => {
      if (settled) return;
      settled = true;
      clearTimeout(killTimer);
      resolve(value);
    };
    worker.on("message", (message) => finish(message));
    worker.on("error", (error) => finish({ ok: false, error: error?.message || String(error) }));
    worker.on("exit", () => finish({ ok: false, error: "architecture_worker_exited" }));
  });
}

/**
 * Cached model. Returns the previous model immediately when one exists and
 * refreshes in the background, so a stale-but-instant answer always beats a
 * fresh-but-30-second one.
 */
async function getModel({ force = false } = {}) {
  const fresh = state.model && Date.now() - state.at < CACHE_TTL_MS;
  if (fresh && !force) return state.model;

  if (!state.inflight) {
    state.inflight = buildInWorker()
      .then((result) => {
        if (result?.ok && result.model) {
          state.model = result.model;
          state.at = Date.now();
        } else if (!state.model) {
          state.model = { error: result?.error || "architecture_model_unavailable" };
          state.at = Date.now();
        }
        return state.model;
      })
      .finally(() => { state.inflight = null; });
  }

  // A cached model exists: hand it back now, let the refresh land later.
  if (state.model && !force) return state.model;
  return state.inflight;
}

function warm() {
  getModel({ force: true }).catch(() => {});
}

module.exports = { getModel, warm, CACHE_TTL_MS };

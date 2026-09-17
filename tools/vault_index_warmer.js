// Keeps the vault search index warm without ever stalling the server.
//
// Indexing walks and reads every markdown file in a OneDrive-backed vault. On
// this machine that is ~15s of synchronous fs work. Doing it on the main thread
// — which is what happened whenever a search arrived with a cold or expired
// cache — froze HTTP responses and WebSocket transcript pushes for the whole
// rebuild. That is the single biggest source of "the app randomly freezes".
//
// So the rebuild runs in a worker thread and the finished index is handed back
// to the parent's cache. The main thread never walks the vault.
//
// This file is both the module and the worker entry point.

const path = require("path");
const { Worker, isMainThread, parentPort, workerData } = require("worker_threads");

// --- worker side ------------------------------------------------------------

// A cheap answer to "has anything changed since the last build".
//
// stat only: no file is opened, nothing is parsed, nothing is cloned. Over a
// vault of a few thousand notes this is milliseconds against the ~15 seconds a
// full rebuild costs. Covers exactly the file set indexVault walks, because it
// uses the same walk.
function vaultSignature(knowledgeVault, root) {
  const fs = require("fs");
  const files = knowledgeVault.walkMarkdown(root);
  let newest = 0;
  let bytes = 0;
  for (const file of files) {
    const stat = fs.statSync(file, { throwIfNoEntry: false });
    if (!stat) continue;
    if (stat.mtimeMs > newest) newest = stat.mtimeMs;
    bytes += stat.size;
  }
  return `${files.length}:${bytes}:${Math.round(newest)}`;
}

if (!isMainThread && parentPort) {
  try {
    const knowledgeVault = require("./knowledge_vault");
    const root = workerData?.root || knowledgeVault.vaultPath();
    const started = Date.now();

    // Skip the rebuild when the vault has not moved.
    //
    // This ran unconditionally every 45 seconds: walk the vault, read and parse
    // every note, then structured-clone the whole index back to the parent.
    // Measured on the running provider, that was ~19% CPU sustained while
    // completely idle, and an RSS sawtooth between 615 MB and 977 MB as each
    // clone was allocated and collected. A personal vault changes a few times a
    // day, so almost every one of those ~1,900 daily rebuilds produced an index
    // identical to the one already cached.
    const signature = vaultSignature(knowledgeVault, root);
    if (workerData?.signature && workerData.signature === signature) {
      parentPort.postMessage({ ok: true, root, unchanged: true, signature, tookMs: Date.now() - started });
    } else {
      const index = knowledgeVault.indexVault(root);
      parentPort.postMessage({
        ok: true,
        root,
        signature,
        tookMs: Date.now() - started,
        // Structured-clone the plain index object back to the parent.
        index,
      });
    }
  } catch (error) {
    parentPort.postMessage({ ok: false, error: error?.message || String(error) });
  }
}

// --- main-thread side -------------------------------------------------------

// Slightly under knowledge_vault's 60s cache TTL, so the foreground never finds
// an expired cache and never triggers a synchronous rebuild.
const DEFAULT_INTERVAL_MS = 45_000;
const DEFAULT_FIRST_DELAY_MS = 1_000;

const state = {
  timer: null,
  running: false,
  lastResult: null,
  lastError: null,
  builds: 0,
  // How many wake-ups found the vault unchanged and skipped the rebuild. The
  // ratio of skipped to builds is the whole point of the change signature.
  skipped: 0,
  signature: null,
};

function runOnce(options = {}) {
  if (state.running) return Promise.resolve(null);
  state.running = true;
  const root = options.root || null;
  return new Promise((resolve) => {
    let worker;
    try {
      worker = new Worker(__filename, { workerData: { root, signature: state.signature } });
    } catch (error) {
      state.running = false;
      state.lastError = error?.message || String(error);
      return resolve(null);
    }
    // A hung filesystem must not leak a worker forever.
    const killTimer = setTimeout(() => {
      worker.terminate().catch(() => {});
    }, options.timeoutMs || 120_000);
    if (typeof killTimer.unref === "function") killTimer.unref();

    worker.on("message", (message) => {
      clearTimeout(killTimer);
      if (message?.ok && message.unchanged) {
        // The cached index is still correct, but its 60s TTL is not aware of
        // that. Without this touch the cache would expire anyway and the next
        // search would rebuild it synchronously on the main thread -- the exact
        // multi-second freeze this warmer exists to prevent. Skipping the
        // rebuild without extending the cache would have been worse than not
        // skipping at all.
        try { require("./knowledge_vault").touchIndexCache(message.root); } catch { /* cache is optional */ }
        state.skipped += 1;
        state.signature = message.signature || state.signature;
        state.lastError = null;
        state.lastResult = { ...(state.lastResult || {}), lastCheckedAt: new Date().toISOString(), unchanged: true, checkMs: message.tookMs };
      } else if (message?.ok && message.index) {
        try {
          require("./knowledge_vault").primeIndexCache(message.index, message.root);
          state.builds += 1;
          state.signature = message.signature || state.signature;
          state.lastResult = { at: new Date().toISOString(), tookMs: message.tookMs, documents: message.index.documents.length, unchanged: false };
          state.lastError = null;
        } catch (error) {
          state.lastError = error?.message || String(error);
        }
      } else if (message && message.ok === false) {
        state.lastError = message.error || "index_worker_failed";
      }
      // Deliberately NOT resolving here. `state.running` is only cleared on
      // exit, so resolving on the message let an awaiting caller start a second
      // run that returned immediately and silently did nothing. The 45s timer
      // never noticed; a test awaiting two runs back to back did.
    });
    worker.on("error", (error) => {
      clearTimeout(killTimer);
      state.lastError = error?.message || String(error);
    });
    worker.on("exit", () => {
      clearTimeout(killTimer);
      state.running = false;
      resolve(state.lastResult);
    });
  });
}

function start(options = {}) {
  if (state.timer) return state;
  const intervalMs = Number(options.intervalMs) > 0 ? Number(options.intervalMs) : DEFAULT_INTERVAL_MS;
  const firstDelayMs = Number(options.firstDelayMs) >= 0 ? Number(options.firstDelayMs) : DEFAULT_FIRST_DELAY_MS;

  const kickoff = setTimeout(() => {
    runOnce(options);
    state.timer = setInterval(() => runOnce(options), intervalMs);
    if (typeof state.timer.unref === "function") state.timer.unref();
  }, firstDelayMs);
  if (typeof kickoff.unref === "function") kickoff.unref();
  state.timer = kickoff;
  return state;
}

function stop() {
  if (state.timer) {
    clearTimeout(state.timer);
    clearInterval(state.timer);
    state.timer = null;
  }
}

function status() {
  return {
    running: state.running,
    builds: state.builds,
    // Wake-ups that found the vault unchanged and skipped a ~15s rebuild.
    skipped: state.skipped,
    lastResult: state.lastResult,
    lastError: state.lastError,
  };
}

module.exports = { start, stop, status, runOnce, DEFAULT_INTERVAL_MS };

/**
 * conversation_capture_watchdog.js
 *
 * Keeps the conversation capture server (:4025) alive between launcher runs.
 *
 * The capture server has died silently twice (2026-08-18 and 2026-10-29), each
 * time leaving the userscript's "Brain desligado" pill on for days: it is
 * started once per login and nothing watched it afterwards. The provider is the
 * one process that is always up, so it probes the capture health endpoint and
 * restarts the server itself, with its output appended to the launcher's logs
 * so the next death leaves a trace.
 *
 * Only a refused connection triggers a restart: a port that answers, even
 * badly or slowly, belongs to something else or to a busy server, and the
 * launcher's rule for that case is to leave it alone.
 */

const fs = require("fs");
const http = require("http");
const path = require("path");
const { spawn } = require("child_process");

const DEFAULT_INTERVAL_MS = 2 * 60_000;
// Two refused probes in a row, so a restart already under way is not doubled.
const DEFAULT_FAILURES_BEFORE_RESTART = 2;
// A server that dies on startup is retried at this pace, not every probe.
const DEFAULT_MIN_RESTART_GAP_MS = 10 * 60_000;

function probeCaptureHealth({ host = "127.0.0.1", port, timeoutMs = 4000 } = {}) {
  return new Promise((resolve) => {
    const request = http.get({ host, port, path: "/v1/capture/health", timeout: timeoutMs }, (response) => {
      let body = "";
      response.setEncoding("utf8");
      response.on("data", (chunk) => { if (body.length < 4096) body += chunk; });
      response.on("end", () => {
        try { resolve(JSON.parse(body).ok === true ? "ok" : "unhealthy"); } catch { resolve("unhealthy"); }
      });
    });
    request.on("timeout", () => { request.destroy(); resolve("unhealthy"); });
    request.on("error", (error) => resolve(error.code === "ECONNREFUSED" ? "down" : "unhealthy"));
  });
}

function spawnCaptureServer({ scriptPath, cwd, logDir }) {
  fs.mkdirSync(logDir, { recursive: true });
  const out = fs.openSync(path.join(logDir, "conversation-capture-launcher.out.log"), "a");
  const err = fs.openSync(path.join(logDir, "conversation-capture-launcher.err.log"), "a");
  try {
    const child = spawn(process.execPath, [scriptPath], {
      cwd,
      detached: true,
      windowsHide: true,
      stdio: ["ignore", out, err],
      // The digests call external LLMs through the corporate TLS proxy.
      env: { ...process.env, NODE_USE_SYSTEM_CA: "1" },
    });
    child.on("error", () => { /* reported by the next probe */ });
    child.unref();
    return child.pid;
  } finally {
    fs.closeSync(out);
    fs.closeSync(err);
  }
}

function createCaptureWatchdog({
  port,
  host = "127.0.0.1",
  scriptPath,
  cwd,
  logDir,
  intervalMs = DEFAULT_INTERVAL_MS,
  failuresBeforeRestart = DEFAULT_FAILURES_BEFORE_RESTART,
  minRestartGapMs = DEFAULT_MIN_RESTART_GAP_MS,
  probe = () => probeCaptureHealth({ host, port }),
  restart = () => spawnCaptureServer({ scriptPath, cwd, logDir }),
  log = (message) => console.log(`[capture-watchdog] ${message}`),
  now = () => Date.now(),
} = {}) {
  const state = { failures: 0, lastRestartAt: 0, restarts: 0, lastStatus: null, lastCheckedAt: 0 };
  let timer = null;
  let running = false;

  async function tick() {
    if (running) return state;
    running = true;
    try {
      const status = await probe();
      state.lastStatus = status;
      state.lastCheckedAt = now();
      if (status !== "down") {
        state.failures = 0;
        return state;
      }
      state.failures += 1;
      if (state.failures < failuresBeforeRestart) return state;
      if (state.lastRestartAt && now() - state.lastRestartAt < minRestartGapMs) return state;
      state.lastRestartAt = now();
      state.failures = 0;
      state.restarts += 1;
      try {
        const pid = restart();
        log(`capture server on :${port} refused ${failuresBeforeRestart} probes; restarted it (PID ${pid}).`);
      } catch (error) {
        log(`capture server on :${port} is down and the restart failed: ${error.message}`);
      }
      return state;
    } finally {
      running = false;
    }
  }

  function start({ firstDelayMs = 30_000 } = {}) {
    if (timer) return;
    const first = setTimeout(() => { tick().catch(() => {}); }, firstDelayMs);
    first.unref?.();
    timer = setInterval(() => { tick().catch(() => {}); }, intervalMs);
    timer.unref?.();
  }

  function stop() {
    if (timer) clearInterval(timer);
    timer = null;
  }

  return { tick, start, stop, state };
}

module.exports = { createCaptureWatchdog, probeCaptureHealth, spawnCaptureServer };

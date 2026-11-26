"use strict";

// This PC sits behind a TLS-inspecting proxy, so every outbound HTTPS/WSS call
// (Soniox, Deepgram, OpenAI, Todoist, ...) only verifies when Windows' own
// certificate store is trusted. That used to depend entirely on the launcher
// setting NODE_USE_SYSTEM_CA=1 — and it has failed silently twice:
//   - 2026-10: scheduled tasks did not set it (481 Todoist actions failed);
//   - 2026-11-19: `cmd /c set NODE_USE_SYSTEM_CA=1 && node ...` stores "1 "
//     (cmd keeps the space before &&), Node ignores it, and a whole meeting was
//     recorded with every STT provider rejected and 0 characters transcribed.
// Node 24 can add the system store at runtime, which covers https, fetch and ws
// alike as long as the caller does not pass its own `ca`.

const tls = require("tls");

function ensureSystemCa({ env = process.env, tlsModule = tls } = {}) {
  const raw = env.NODE_USE_SYSTEM_CA;
  if (raw === "1") return { applied: false, reason: "env" };
  if (String(raw || "").trim() === "0") return { applied: false, reason: "disabled" };
  if (typeof tlsModule.getCACertificates !== "function" || typeof tlsModule.setDefaultCACertificates !== "function") {
    return { applied: false, reason: "unsupported" };
  }
  try {
    const system = tlsModule.getCACertificates("system");
    if (!system.length) return { applied: false, reason: "no_system_certs" };
    const merged = [...new Set([...tlsModule.getCACertificates("default"), ...system])];
    tlsModule.setDefaultCACertificates(merged);
    return { applied: true, reason: raw === undefined ? "env_missing" : "env_malformed", system: system.length, total: merged.length };
  } catch (error) {
    return { applied: false, reason: "error", message: String(error && error.message || error) };
  }
}

module.exports = { ensureSystemCa };

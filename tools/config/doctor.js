"use strict";

const fs = require("fs");
const path = require("path");
const { ensureDirectory, readJsonFile } = require("./atomic_file");
const { sanitizeError } = require("./redaction");

const STATUS = Object.freeze({
  READY: "READY",
  MISSING_REQUIRED: "MISSING_REQUIRED",
  OPTIONAL_NOT_CONFIGURED: "OPTIONAL_NOT_CONFIGURED",
  INVALID: "INVALID",
  CONNECTION_FAILED: "CONNECTION_FAILED",
  PERMISSION_REQUIRED: "PERMISSION_REQUIRED",
  EXPIRED: "EXPIRED",
});

function result(id, label, status, detail, extra = {}) {
  return { id, label, status, ok: status === STATUS.READY, detail, ...extra };
}

async function fetchJson(url, options = {}, timeoutMs = 1800, fetchImpl = global.fetch) {
  if (typeof fetchImpl !== "function") throw new Error("fetch is unavailable");
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetchImpl(url, { ...options, signal: controller.signal });
    const text = await response.text();
    let body = null;
    try { body = text ? JSON.parse(text) : null; } catch { body = { text: text.slice(0, 200) }; }
    return { ok: response.ok, status: response.status, body };
  } finally { clearTimeout(timer); }
}

function writableDirectoryCheck(directory) {
  try {
    ensureDirectory(directory);
    const probe = path.join(directory, `.doctor-${process.pid}-${Date.now()}.tmp`);
    fs.writeFileSync(probe, "Even Brain Doctor\n", { mode: 0o600 });
    fs.unlinkSync(probe);
    return result("data_directory", "Data directory", STATUS.READY, "writable");
  } catch (error) {
    return result("data_directory", "Data directory", STATUS.PERMISSION_REQUIRED, sanitizeError(error));
  }
}

function vaultCheck(configService) {
  const enabled = configService.get("integrations.obsidian.enabled", true);
  if (!enabled) return result("obsidian", "Obsidian", STATUS.OPTIONAL_NOT_CONFIGURED, "disabled");
  const vault = String(configService.get("storage.vaultPath", "") || "");
  if (!vault) return result("obsidian", "Obsidian", STATUS.MISSING_REQUIRED, "Vault path not configured");
  try {
    if (!fs.existsSync(vault) || !fs.statSync(vault).isDirectory()) return result("obsidian", "Obsidian", STATUS.INVALID, "Vault directory not found");
    const obsidianMarker = fs.existsSync(path.join(vault, ".obsidian"));
    fs.accessSync(vault, fs.constants.R_OK | fs.constants.W_OK);
    return result("obsidian", "Obsidian", STATUS.READY, obsidianMarker ? "Vault readable and writable" : "Directory readable and writable (no .obsidian marker)");
  } catch (error) {
    return result("obsidian", "Obsidian", STATUS.PERMISSION_REQUIRED, sanitizeError(error));
  }
}

function secretCheck(configService, id, label, optional = true, checkId = null) {
  const status = configService.secretStatus(id);
  return status.configured
    ? result(checkId || id.replace(/\./g, "_"), label, STATUS.READY, `configured via ${status.source}`)
    : result(checkId || id.replace(/\./g, "_"), label, optional ? STATUS.OPTIONAL_NOT_CONFIGURED : STATUS.MISSING_REQUIRED, "not configured");
}

function ingestionCheck(configService, provider) {
  const enabled = configService.get(`integrations.${provider}.enabled`, false);
  if (!enabled) return result(`${provider}_ingestion`, `${provider === "chatgpt" ? "ChatGPT" : "Claude"} ingestion`, STATUS.OPTIONAL_NOT_CONFIGURED, "disabled");
  const vault = configService.get("storage.vaultPath", "");
  const folder = path.join(vault || "", "90_Imports", provider === "chatgpt" ? "ChatGPT" : "Claude");
  if (!vault || !fs.existsSync(folder)) return result(`${provider}_ingestion`, `${provider === "chatgpt" ? "ChatGPT" : "Claude"} ingestion`, STATUS.INVALID, "destination folder not found");
  const stateNames = provider === "chatgpt" ? ["chatgpt-capture-state.json", "chatgpt-import-state.json"] : ["claude-capture-state.json"];
  const state = stateNames.some((name) => fs.existsSync(path.join(folder, name)));
  return result(`${provider}_ingestion`, `${provider === "chatgpt" ? "ChatGPT" : "Claude"} ingestion`, STATUS.READY, state ? "configured; state found" : "configured; awaiting first capture");
}

function calendarCheck(configService) {
  if (!configService.get("integrations.google.enabled", false)) return result("calendar", "Calendar", STATUS.OPTIONAL_NOT_CONFIGURED, "Google Calendar disabled");
  const access = configService.secretStatus("integrations.google.access_token").configured;
  const refresh = configService.secretStatus("integrations.google.refresh_token").configured;
  if (!access && !refresh) return result("calendar", "Calendar", STATUS.MISSING_REQUIRED, "OAuth token not configured");
  const vault = configService.get("storage.vaultPath", "");
  const authState = vault ? readJsonFile(path.join(vault, "99_Config", "google-calendar-auth-state.json"), null) : null;
  const reason = [authState?.auth, authState?.last_error_reason, authState?.reason].filter(Boolean).join(" ").toLowerCase();
  if (/expired|reauth|invalid_grant/.test(reason)) return result("calendar", "Calendar", STATUS.EXPIRED, "OAuth token expired or reauthorization required");
  if (String(authState?.sync || "").toUpperCase() === "FAILED" && authState?.last_error) {
    return result("calendar", "Calendar", STATUS.CONNECTION_FAILED, "last calendar sync failed");
  }
  return result("calendar", "Calendar", STATUS.READY, refresh ? "OAuth refresh token configured" : "access token configured");
}

async function notebookCheck(configService, options) {
  if (!configService.get("integrations.notebooklm.enabled", false)) return result("notebooklm", "NotebookLM", STATUS.OPTIONAL_NOT_CONFIGURED, "disabled");
  const url = String(configService.get("integrations.notebooklm.bridgeUrl", "http://127.0.0.1:4810")).replace(/\/$/, "");
  try {
    const response = await fetchJson(`${url}/health`, {}, options.timeoutMs || 1800, options.fetchImpl);
    return response.ok && response.body?.ready !== false
      ? result("notebooklm", "NotebookLM", STATUS.READY, "local bridge ready")
      : result("notebooklm", "NotebookLM", STATUS.CONNECTION_FAILED, response.body?.reason || `HTTP ${response.status}`);
  } catch (error) {
    return result("notebooklm", "NotebookLM", STATUS.CONNECTION_FAILED, sanitizeError(error));
  }
}

async function providerCheck(configService, options) {
  const host = configService.get("server.host", "127.0.0.1");
  const port = configService.get("server.port", 4011);
  const checkHost = ["0.0.0.0", "::"].includes(host) ? "127.0.0.1" : host;
  try {
    const response = await fetchJson(`http://${checkHost}:${port}/health`, {}, options.timeoutMs || 1200, options.fetchImpl);
    return response.ok && response.body?.ok
      ? result("http_provider", "HTTP provider", STATUS.READY, `listening on ${host}:${port}`)
      : result("http_provider", "HTTP provider", STATUS.CONNECTION_FAILED, `unexpected health response on ${host}:${port}`);
  } catch (error) {
    return result("http_provider", "HTTP provider", STATUS.CONNECTION_FAILED, sanitizeError(error));
  }
}

async function onlineOpenAiCheck(configService, options) {
  const key = configService.getSecret("ai.openai.api_key");
  if (!key) return secretCheck(configService, "ai.openai.api_key", "OpenAI key", true, "openai_key");
  try {
    const response = await fetchJson("https://api.openai.com/v1/models", { headers: { Authorization: `Bearer ${key}` } }, options.timeoutMs || 5000, options.fetchImpl);
    return response.ok ? result("openai_key", "OpenAI key", STATUS.READY, "authenticated") : result("openai_key", "OpenAI key", STATUS.INVALID, `authentication failed (HTTP ${response.status})`);
  } catch (error) {
    return result("openai_key", "OpenAI key", STATUS.CONNECTION_FAILED, sanitizeError(error, [key]));
  }
}

async function runDoctor(configService, options = {}) {
  configService.ensureLoaded();
  const checks = [];
  const major = Number(process.versions.node.split(".")[0]);
  checks.push(result("runtime", "Node.js", major >= 18 ? STATUS.READY : STATUS.MISSING_REQUIRED, process.version));
  try { require.resolve("ws"); checks.push(result("dependencies", "Dependencies", STATUS.READY, "required Node modules available")); }
  catch { checks.push(result("dependencies", "Dependencies", STATUS.MISSING_REQUIRED, "run npm install")); }
  checks.push(writableDirectoryCheck(configService.dataDirectory));
  checks.push(vaultCheck(configService));
  checks.push(options.online ? await onlineOpenAiCheck(configService, options) : secretCheck(configService, "ai.openai.api_key", "OpenAI key", true, "openai_key"));
  checks.push(secretCheck(configService, "transcription.soniox.api_key", "Soniox", true, "soniox"));
  checks.push(ingestionCheck(configService, "chatgpt"));
  checks.push(ingestionCheck(configService, "claude"));
  checks.push(calendarCheck(configService));
  checks.push(await notebookCheck(configService, options));
  checks.push(await providerCheck(configService, options));
  const g2Enabled = configService.get("devices.g2.enabled", false);
  checks.push(g2Enabled
    ? (configService.get("devices.g2.relayUrl", "") ? result("g2", "G2", STATUS.READY, "relay configured") : result("g2", "G2", STATUS.INVALID, "relay URL missing"))
    : result("g2", "G2", STATUS.OPTIONAL_NOT_CONFIGURED, "disabled"));

  const filtered = options.target ? checks.filter((check) => check.id === options.target || check.id.startsWith(`${options.target}_`)) : checks;
  const blocking = filtered.filter((check) => ![STATUS.READY, STATUS.OPTIONAL_NOT_CONFIGURED].includes(check.status));
  return {
    ok: blocking.length === 0,
    generatedAt: new Date().toISOString(),
    online: Boolean(options.online),
    secretsIncluded: false,
    summary: { ready: filtered.filter((check) => check.status === STATUS.READY).length, attention: filtered.filter((check) => check.status !== STATUS.READY && check.status !== STATUS.OPTIONAL_NOT_CONFIGURED).length, optional: filtered.filter((check) => check.status === STATUS.OPTIONAL_NOT_CONFIGURED).length },
    checks: filtered,
  };
}

function doctorToText(report) {
  const lines = ["Even Brain Doctor", ""];
  for (const check of report.checks) {
    const label = check.status === STATUS.READY ? "OK" : check.status;
    lines.push(`${check.label}: ${label}${check.detail ? ` — ${check.detail}` : ""}`);
  }
  lines.push("", `Ready: ${report.summary.ready} · Attention: ${report.summary.attention} · Optional not configured: ${report.summary.optional}`);
  return lines.join("\n");
}

module.exports = { STATUS, doctorToText, fetchJson, runDoctor };

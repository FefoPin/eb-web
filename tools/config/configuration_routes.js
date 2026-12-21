"use strict";

const path = require("path");
const { execFile, spawn } = require("child_process");
const { runDoctor } = require("./doctor");
const { shadowingVariable, testKey } = require("./key_test");
const { SECRET_DEFINITIONS } = require("./schema");
const { sanitizeError } = require("./redaction");

function runTool(command, args, timeoutMs) {
  return new Promise((resolve) => {
    execFile(command, args, { timeout: timeoutMs, windowsHide: true, env: process.env, maxBuffer: 1024 * 1024 }, (error, stdout, stderr) => {
      resolve({ code: error ? (typeof error.code === "number" ? error.code : 1) : 0, stdout: String(stdout || ""), stderr: String(stderr || "") });
    });
  });
}

function lastJsonLine(text) {
  const trimmed = String(text || "").trim();
  try { return JSON.parse(trimmed); } catch { /* multi-line output */ }
  for (const line of trimmed.split(/\r?\n/).reverse()) {
    try { return JSON.parse(line); } catch { /* not JSON */ }
  }
  return null;
}

function isLoopbackAddress(address) {
  const value = String(address || "").toLowerCase();
  return value === "127.0.0.1" || value.startsWith("127.") || value === "::1" || value === "::ffff:127.0.0.1";
}

function sameOriginOrCli(req) {
  const origin = req.headers.origin;
  if (!origin) return true;
  try { return new URL(origin).host === String(req.headers.host || ""); } catch { return false; }
}

function writeJson(req, res, status, body) {
  const payload = JSON.stringify(body);
  const headers = {
    "content-type": "application/json; charset=utf-8",
    "content-length": Buffer.byteLength(payload),
    "cache-control": "no-store",
    "x-content-type-options": "nosniff",
    "access-control-allow-methods": "GET,PUT,POST,DELETE,OPTIONS",
    "access-control-allow-headers": "content-type",
    "vary": "Origin",
  };
  if (req.headers.origin && sameOriginOrCli(req)) headers["access-control-allow-origin"] = req.headers.origin;
  res.writeHead(status, headers);
  res.end(payload);
}

function readJsonBody(req, limit = 64 * 1024) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on("data", (chunk) => {
      size += chunk.length;
      if (size > limit) {
        reject(Object.assign(new Error("Request body too large"), { statusCode: 413 }));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      try {
        const raw = Buffer.concat(chunks).toString("utf8").trim();
        resolve(raw ? JSON.parse(raw) : {});
      } catch { reject(Object.assign(new Error("Invalid JSON body"), { statusCode: 400 })); }
    });
    req.on("error", reject);
  });
}

async function handleConfigurationRoute({ req, res, url, configService, doctor = runDoctor }) {
  if (!url.pathname.startsWith("/v1/config/")) return false;
  const local = isLoopbackAddress(req.socket?.remoteAddress);
  const originAllowed = sameOriginOrCli(req);
  if (!local || !originAllowed) {
    writeJson(req, res, 403, { ok: false, error: "Configuration is available only from the local Even Brain UI." });
    return true;
  }
  if (req.method === "OPTIONS") {
    res.writeHead(204, {
      "access-control-allow-origin": req.headers.origin || `http://${req.headers.host || "127.0.0.1"}`,
      "access-control-allow-methods": "GET,PUT,POST,DELETE,OPTIONS",
      "access-control-allow-headers": "content-type",
      "cache-control": "no-store",
      "vary": "Origin",
    });
    res.end();
    return true;
  }

  try {
    configService.ensureLoaded();
    if (req.method === "GET" && url.pathname === "/v1/config/schema") {
      writeJson(req, res, 200, { ok: true, schema: configService.schema(), secretsIncluded: false });
      return true;
    }
    if (req.method === "GET" && url.pathname === "/v1/config/public") {
      // `edition` is resolved (environment first, then the saved choice), so
      // the cockpit shows exactly what the provider is running.
      writeJson(req, res, 200, { ok: true, ...configService.publicConfig(), edition: require("../edition").resolveEdition(configService), secretsIncluded: false });
      return true;
    }
    if ((req.method === "PUT" || req.method === "POST") && url.pathname === "/v1/config/settings") {
      const body = await readJsonBody(req);
      const saved = configService.update(body.patch || body.config || body);
      writeJson(req, res, 200, { ok: true, revision: saved.config.revision, config: saved.config, validation: saved.validation, change: saved.change, secretsIncluded: false });
      return true;
    }
    if (req.method === "GET" && url.pathname === "/v1/config/export") {
      res.setHeader("content-disposition", "attachment; filename=even-brain-config.json");
      writeJson(req, res, 200, configService.exportPortable());
      return true;
    }
    if (req.method === "POST" && url.pathname === "/v1/config/import/preview") {
      const body = await readJsonBody(req, 512 * 1024);
      writeJson(req, res, 200, configService.previewImport(body));
      return true;
    }
    if (req.method === "POST" && url.pathname === "/v1/config/import/apply") {
      const body = await readJsonBody(req, 512 * 1024);
      writeJson(req, res, 200, { ok: true, ...configService.applyImport(body), secretsIncluded: false });
      return true;
    }
    if (req.method === "POST" && url.pathname === "/v1/config/integrations/google/import-oauth-client") {
      const body = await readJsonBody(req, 256 * 1024);
      const imported = configService.importGoogleOAuthCredentials(body);
      writeJson(req, res, 200, { ok: true, ...imported, secretValueReturned: false, secretsIncluded: false });
      return true;
    }
    const secretMatch = url.pathname.match(/^\/v1\/config\/secrets\/([^/]+)$/);
    if (secretMatch && (req.method === "POST" || req.method === "DELETE")) {
      const id = decodeURIComponent(secretMatch[1]);
      if (!SECRET_DEFINITIONS[id]) {
        writeJson(req, res, 404, { ok: false, error: "Unknown secret ID" });
        return true;
      }
      const status = req.method === "DELETE"
        ? configService.deleteSecret(id)
        : configService.setSecret(id, (await readJsonBody(req)).value);
      writeJson(req, res, 200, { ok: true, id, status, shadowedBy: shadowingVariable(configService, id), secretValueReturned: false });
      return true;
    }
    const testMatch = url.pathname.match(/^\/v1\/config\/test\/([^/]+)$/);
    if (req.method === "POST" && testMatch) {
      const requested = decodeURIComponent(testMatch[1]);
      const body = await readJsonBody(req);
      if (SECRET_DEFINITIONS[requested]) {
        const secretStatus = configService.secretStatus(requested);
        if (body.online) {
          // `value`: a key typed but not saved yet can be tested before saving.
          const tested = await (options.testKey || testKey)(configService, requested, { value: typeof body.value === "string" ? body.value : "" });
          writeJson(req, res, 200, { ok: ["live", "limited", "untestable"].includes(tested.state), target: requested, ...tested, secretsIncluded: false });
          return true;
        }
        {
          writeJson(req, res, 200, { ok: secretStatus.configured, target: requested, status: secretStatus.configured ? "READY" : "OPTIONAL_NOT_CONFIGURED", detail: secretStatus.configured ? "configured" : "not configured", secretsIncluded: false });
          return true;
        }
      }
      const report = await doctor(configService, { target: requested, online: Boolean(body.online) });
      writeJson(req, res, 200, { ok: report.ok, target: requested, checks: report.checks, secretsIncluded: false });
      return true;
    }
    // First-steps tour (brain_dashboard.html): the two setup steps that used to
    // need a terminal. Both run the existing tool as a child process — argv,
    // never a shell — so they behave exactly as from the command line.
    if (req.method === "POST" && url.pathname === "/v1/config/integrations/notion/setup") {
      const body = await readJsonBody(req);
      const { parseNotionId } = require("../notion_sync");
      const page = parseNotionId(body.page);
      if (!page) {
        writeJson(req, res, 400, { ok: false, error: "Cole o link da página do Notion compartilhada com a integração." });
        return true;
      }
      const result = await runTool(process.execPath, [path.join(__dirname, "..", "notion_sync.js"), "setup", page], 90000);
      const parsed = lastJsonLine(result.stdout) || lastJsonLine(result.stderr) || {};
      if (result.code !== 0 || !parsed.ok) {
        writeJson(req, res, 400, { ok: false, error: parsed.error || "O Notion recusou a página. Ela foi compartilhada com a integração (••• → Conexões)?" });
        return true;
      }
      // The first copy takes minutes at Notion's rate limit; it runs on its own.
      spawn(process.execPath, [path.join(__dirname, "..", "notion_sync.js"), "run"], { detached: true, stdio: "ignore", windowsHide: true, env: process.env }).unref();
      writeJson(req, res, 200, { ok: true, todayPage: parsed.today_page || "", secretsIncluded: false });
      return true;
    }
    if (req.method === "POST" && url.pathname === "/v1/config/routine/install") {
      if (process.platform !== "win32") {
        writeJson(req, res, 400, { ok: false, error: "A instalação automática existe só no Windows. No macOS, agende tools/daily_brief.js morning (7h45) e standup (18h) no cron." });
        return true;
      }
      const script = path.join(__dirname, "..", "install_daily_brief_tasks.ps1");
      const result = await runTool("powershell.exe", ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", script], 60000);
      writeJson(req, res, result.code === 0 ? 200 : 500, { ok: result.code === 0, output: sanitizeError(result.stdout || result.stderr).slice(0, 600), secretsIncluded: false });
      return true;
    }
    if (req.method === "GET" && url.pathname === "/v1/config/doctor") {
      const report = await doctor(configService, { online: url.searchParams.get("online") === "1" });
      writeJson(req, res, 200, report);
      return true;
    }
    writeJson(req, res, 404, { ok: false, error: "Configuration route not found" });
    return true;
  } catch (error) {
    const status = error.statusCode || (error.validation ? 400 : 500);
    writeJson(req, res, status, { ok: false, error: sanitizeError(error), validation: error.validation ? { errors: error.validation.errors, warnings: error.validation.warnings } : undefined, secretsIncluded: false });
    return true;
  }
}

module.exports = { handleConfigurationRoute, isLoopbackAddress, readJsonBody, sameOriginOrCli, writeJson };

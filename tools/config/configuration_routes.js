"use strict";

const { runDoctor } = require("./doctor");
const { SECRET_DEFINITIONS } = require("./schema");
const { sanitizeError } = require("./redaction");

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
      writeJson(req, res, 200, { ok: true, ...configService.publicConfig(), secretsIncluded: false });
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
      writeJson(req, res, 200, { ok: true, id, status, secretValueReturned: false });
      return true;
    }
    const testMatch = url.pathname.match(/^\/v1\/config\/test\/([^/]+)$/);
    if (req.method === "POST" && testMatch) {
      const requested = decodeURIComponent(testMatch[1]);
      const body = await readJsonBody(req);
      if (SECRET_DEFINITIONS[requested]) {
        const secretStatus = configService.secretStatus(requested);
        const target = requested === "ai.openai.api_key" ? "openai" : (requested === "transcription.soniox.api_key" ? "soniox" : null);
        if (!target || !body.online) {
          writeJson(req, res, 200, { ok: secretStatus.configured, target: requested, status: secretStatus.configured ? "READY" : "OPTIONAL_NOT_CONFIGURED", detail: secretStatus.configured ? "configured" : "not configured", secretsIncluded: false });
          return true;
        }
        const report = await doctor(configService, { target, online: true });
        writeJson(req, res, 200, { ok: report.ok, target: requested, checks: report.checks, secretsIncluded: false });
        return true;
      }
      const report = await doctor(configService, { target: requested, online: Boolean(body.online) });
      writeJson(req, res, 200, { ok: report.ok, target: requested, checks: report.checks, secretsIncluded: false });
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

"use strict";

const assert = require("node:assert/strict");
const http = require("http");
const fs = require("fs");
const os = require("os");
const path = require("path");
const test = require("node:test");
const { ConfigService } = require("./config_service");
const { handleConfigurationRoute } = require("./configuration_routes");
const { MemorySecretStore } = require("./secret_store");

async function fixture() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "even-brain-config-route-test-"));
  const projectRoot = path.join(root, "project");
  const homeDirectory = path.join(root, "home");
  fs.mkdirSync(projectRoot, { recursive: true });
  fs.mkdirSync(homeDirectory, { recursive: true });
  const service = new ConfigService({ projectRoot, homeDirectory, dataDirectory: path.join(root, "data"), env: {}, secretStore: new MemorySecretStore() });
  service.loadSync({ autoMigrate: false });
  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, `http://${req.headers.host}`);
    if (!await handleConfigurationRoute({ req, res, url, configService: service, doctor: async () => ({ ok: true, checks: [], secretsIncluded: false }) })) {
      res.writeHead(404); res.end();
    }
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  return { root, service, server, base: `http://127.0.0.1:${address.port}`, cleanup: async () => { await new Promise((resolve) => server.close(resolve)); fs.rmSync(root, { recursive: true, force: true }); } };
}

test("configuration API returns secret status but never values", async () => {
  const f = await fixture();
  try {
    const value = "sk-proj-synthetic-route-value";
    let response = await fetch(`${f.base}/v1/config/secrets/ai.openai.api_key`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ value }) });
    assert.equal(response.status, 200);
    assert.doesNotMatch(await response.text(), /synthetic-route-value/);
    response = await fetch(`${f.base}/v1/config/public`);
    const text = await response.text();
    assert.match(text, /"configured":true/);
    assert.doesNotMatch(text, /synthetic-route-value/);
  } finally { await f.cleanup(); }
});

test("configuration API validates settings and preserves the last valid file", async () => {
  const f = await fixture();
  try {
    f.service.ensureInitialized();
    const before = fs.readFileSync(f.service.settingsFile, "utf8");
    const response = await fetch(`${f.base}/v1/config/settings`, { method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify({ server: { port: 99999 } }) });
    assert.equal(response.status, 400);
    assert.equal(fs.readFileSync(f.service.settingsFile, "utf8"), before);
  } finally { await f.cleanup(); }
});

test("configuration API rejects a browser Origin that is not the provider origin", async () => {
  const f = await fixture();
  try {
    const response = await fetch(`${f.base}/v1/config/public`, { headers: { Origin: "https://attacker.example" } });
    assert.equal(response.status, 403);
    assert.equal(response.headers.get("access-control-allow-origin"), null);
  } finally { await f.cleanup(); }
});

test("Google OAuth JSON import separates portable client id from protected client secret", async () => {
  const f = await fixture();
  try {
    const secret = "synthetic-google-client-secret";
    const response = await fetch(`${f.base}/v1/config/integrations/google/import-oauth-client`, {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ installed: { client_id: "123-example.apps.googleusercontent.com", client_secret: secret, redirect_uris: ["http://localhost"] } }),
    });
    assert.equal(response.status, 200);
    const text = await response.text();
    assert.doesNotMatch(text, new RegExp(secret));
    assert.equal(f.service.get("integrations.google.clientId"), "123-example.apps.googleusercontent.com");
    assert.equal(f.service.get("integrations.google.enabled"), true);
    assert.equal(f.service.getSecret("integrations.google.client_secret"), secret);
    assert.doesNotMatch(JSON.stringify(f.service.exportPortable()), new RegExp(secret));
  } finally { await f.cleanup(); }
});

test("Google OAuth JSON import rejects unrelated JSON without changing settings", async () => {
  const f = await fixture();
  try {
    const before = f.service.get("integrations.google.clientId");
    const response = await fetch(`${f.base}/v1/config/integrations/google/import-oauth-client`, {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ hello: "world" }),
    });
    assert.equal(response.status, 400);
    assert.equal(f.service.get("integrations.google.clientId"), before);
    assert.equal(f.service.secretStatus("integrations.google.client_secret").configured, false);
  } finally { await f.cleanup(); }
});

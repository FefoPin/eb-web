"use strict";

const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");
const test = require("node:test");
const { ConfigService } = require("./config_service");
const { MemorySecretStore } = require("./secret_store");
const provider = require("../g2_static_provider");

test("provider serves the configuration application and protected public model", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "even-brain-provider-config-"));
  const service = new ConfigService({
    projectRoot: path.join(__dirname, "..", ".."),
    homeDirectory: path.join(root, "home"),
    dataDirectory: path.join(root, "data"),
    env: {},
    secretStore: new MemorySecretStore({ "ai.openai.api_key": "synthetic-provider-route-secret" }),
  });
  fs.mkdirSync(service.homeDirectory, { recursive: true });
  service.loadSync({ autoMigrate: false });
  const server = provider.createServer({ configService: service });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    const page = await fetch(`${base}/v1/configuration`);
    assert.equal(page.status, 200);
    assert.match(await page.text(), /Even Brain.*System/s);
    assert.match(page.headers.get("content-security-policy"), /frame-ancestors 'self'/);
    const app = await fetch(`${base}/v1/configuration/app.js`);
    assert.equal(app.status, 200);
    assert.match(await app.text(), /Guided Setup/);
    const guide = await fetch(`${base}/v1/configuration/guide.md`);
    assert.equal(guide.status, 200);
    assert.match(await guide.text(), /EB-Web installation guide/);
    const response = await fetch(`${base}/v1/config/public`);
    const body = await response.text();
    assert.equal(response.status, 200);
    assert.match(body, /"configured":true/);
    assert.match(body, /"installation"/);
    assert.doesNotMatch(body, /synthetic-provider-route-secret/);
  } finally {
    await new Promise((resolve) => server.close(resolve));
    fs.rmSync(root, { recursive: true, force: true });
  }
});

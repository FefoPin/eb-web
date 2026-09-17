"use strict";

const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");
const test = require("node:test");
const { DpapiSecretStore } = require("./secret_store");

test("Windows DPAPI store round-trips a secret without plaintext at rest", { skip: process.platform !== "win32" }, () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "even-brain-dpapi-test-"));
  try {
    const file = path.join(root, "secrets.dpapi.json");
    const value = "synthetic-dpapi-roundtrip-secret-value";
    const store = new DpapiSecretStore(file);
    store.set("ai.openai.api_key", value);
    assert.equal(store.get("ai.openai.api_key"), value);
    assert.doesNotMatch(fs.readFileSync(file, "utf8"), /synthetic-dpapi-roundtrip-secret-value/);
    assert.equal(store.status("ai.openai.api_key").backend, "windows_dpapi");
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

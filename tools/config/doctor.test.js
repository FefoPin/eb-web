"use strict";

const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");
const test = require("node:test");
const { ConfigService } = require("./config_service");
const { doctorToText, runDoctor, STATUS } = require("./doctor");
const { MemorySecretStore } = require("./secret_store");

function createFixture() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "even-brain-doctor-test-"));
  const projectRoot = path.join(root, "project");
  const homeDirectory = path.join(root, "home");
  const dataDirectory = path.join(root, "data");
  fs.mkdirSync(projectRoot, { recursive: true });
  fs.mkdirSync(homeDirectory, { recursive: true });
  const store = new MemorySecretStore();
  const service = new ConfigService({ projectRoot, homeDirectory, dataDirectory, env: {}, secretStore: store });
  service.loadSync({ autoMigrate: false });
  return { root, projectRoot, homeDirectory, dataDirectory, store, service, cleanup: () => fs.rmSync(root, { recursive: true, force: true }) };
}

const healthyFetch = async () => ({ ok: true, status: 200, text: async () => JSON.stringify({ ok: true, ready: true }) });

test("Doctor reports a clean install instead of throwing", async () => {
  const f = createFixture();
  try {
    const report = await runDoctor(f.service, { fetchImpl: healthyFetch });
    assert.equal(report.secretsIncluded, false);
    assert.equal(report.checks.find((check) => check.id === "obsidian").status, STATUS.MISSING_REQUIRED);
    assert.equal(report.checks.find((check) => check.id === "openai_key").status, STATUS.OPTIONAL_NOT_CONFIGURED);
    assert.equal(report.checks.find((check) => check.id === "g2").status, STATUS.OPTIONAL_NOT_CONFIGURED);
    assert.equal(report.ok, false);
  } finally { f.cleanup(); }
});

test("Doctor produces the requested concise integration status without secret values", async () => {
  const f = createFixture();
  try {
    const vault = path.join(f.root, "vault");
    fs.mkdirSync(path.join(vault, ".obsidian"), { recursive: true });
    fs.mkdirSync(path.join(vault, "90_Imports", "ChatGPT"), { recursive: true });
    fs.mkdirSync(path.join(vault, "90_Imports", "Claude"), { recursive: true });
    f.service.ensureInitialized();
    f.service.update({
      storage: { vaultPath: vault },
      integrations: { chatgpt: { enabled: true }, claude: { enabled: true }, google: { enabled: true } },
      devices: { g2: { enabled: true, relayUrl: "wss://relay.example.test/v1" } },
    });
    f.service.setSecret("ai.openai.api_key", "sk-proj-synthetic-doctor-value");
    f.service.setSecret("transcription.soniox.api_key", "synthetic-soniox-doctor-value");
    f.service.setSecret("integrations.google.refresh_token", "synthetic-google-refresh-value");
    const report = await runDoctor(f.service, { fetchImpl: healthyFetch });
    const text = doctorToText(report);
    assert.match(text, /Obsidian: OK/);
    assert.match(text, /Soniox: OK/);
    assert.match(text, /OpenAI key: OK/);
    assert.match(text, /ChatGPT ingestion: OK/);
    assert.match(text, /Claude ingestion: OK/);
    assert.match(text, /Calendar: OK/);
    assert.doesNotMatch(JSON.stringify(report), /synthetic-.*-value/);
  } finally { f.cleanup(); }
});

test("Doctor online OpenAI failure is redacted", async () => {
  const f = createFixture();
  try {
    const secret = "sk-proj-synthetic-online-doctor-value";
    f.service.setSecret("ai.openai.api_key", secret);
    const failingFetch = async () => { throw new Error(`connection failed for Bearer ${secret}`); };
    const report = await runDoctor(f.service, { online: true, target: "openai", fetchImpl: failingFetch });
    assert.equal(report.checks[0].status, STATUS.CONNECTION_FAILED);
    assert.doesNotMatch(JSON.stringify(report), /synthetic-online-doctor-value/);
  } finally { f.cleanup(); }
});

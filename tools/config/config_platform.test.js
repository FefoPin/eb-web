"use strict";

const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");
const test = require("node:test");
const { atomicWriteJson } = require("./atomic_file");
const { ConfigService } = require("./config_service");
const { LegacyAdapter } = require("./legacy_adapter");
const { assertPortableObject, redactObject, redactText } = require("./redaction");
const { MemorySecretStore } = require("./secret_store");
const { AI_PRESETS, defaultConfig, effectiveAiConfig, validateConfig } = require("./schema");

function fixture() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "even-brain-config-test-"));
  const projectRoot = path.join(root, "project");
  const homeDirectory = path.join(root, "home");
  const dataDirectory = path.join(root, "data");
  fs.mkdirSync(path.join(projectRoot, "config"), { recursive: true });
  fs.mkdirSync(path.join(homeDirectory, ".openclaw"), { recursive: true });
  return {
    root, projectRoot, homeDirectory, dataDirectory,
    cleanup() { fs.rmSync(root, { recursive: true, force: true }); },
  };
}

test("schema exposes four AI presets and Balanced preserves the golden routing", () => {
  assert.deepEqual(Object.keys(AI_PRESETS), ["fast", "balanced", "best_quality", "advanced"]);
  const effective = effectiveAiConfig(defaultConfig());
  assert.equal(effective.preset, "balanced");
  assert.equal(effective.roles.generalFast.openai, "gpt-4o-mini");
  assert.equal(effective.roles.interviewPrimary.model, "claude-haiku-4-5-20251001");
});

test("glasses clients require boolean opt-in and retain saved preferences", () => {
  const f = fixture();
  try {
    const options = { projectRoot: f.projectRoot, homeDirectory: f.homeDirectory, dataDirectory: f.dataDirectory, env: {}, secretStore: new MemorySecretStore() };
    const service = new ConfigService(options);
    service.loadSync({ autoMigrate: false });
    assert.equal(service.get("devices.g2.enabled"), false);
    assert.equal(service.get("devices.iphone.enabled"), false);
    assert.throws(() => service.update({ devices: { g2: { enabled: "false" } } }), /validation/i);
    assert.throws(() => service.update({ devices: { iphone: { enabled: "true" } } }), /validation/i);
    const saved = service.update({ devices: { g2: { enabled: true }, iphone: { enabled: true } } });
    assert.equal(saved.change, "live");
    const reloaded = new ConfigService(options);
    reloaded.loadSync();
    assert.equal(reloaded.get("devices.g2.enabled"), true);
    assert.equal(reloaded.get("devices.iphone.enabled"), true);
  } finally { f.cleanup(); }
});

test("standalone configuration ignores legacy devices, Vault pointers and credentials", () => {
  const f = fixture();
  try {
    const legacyRoot = path.join(f.homeDirectory, ".openclaw");
    const legacyVault = path.join(f.root, "unrelated-vault");
    const legacyKey = "synthetic-unrelated-legacy-key";
    fs.writeFileSync(path.join(legacyRoot, "even-knowledge-vault-path.txt"), legacyVault);
    fs.writeFileSync(path.join(legacyRoot, "openai-api-key.txt"), legacyKey);
    fs.writeFileSync(path.join(legacyRoot, "openclaw.json"), JSON.stringify({ plugins: { entries: { ocuclaw: { config: { sonioxApiKey: legacyKey } } } } }));
    const mobileDirectory = path.join(f.projectRoot, "tools", "meeting-hub-app");
    fs.mkdirSync(mobileDirectory, { recursive: true });
    fs.writeFileSync(path.join(mobileDirectory, ".env"), "VITE_PROVIDER_HTTP_URL=https://legacy.example.test/api\nVITE_PROVIDER_WS_URL=wss://legacy.example.test/meeting\n");
    const service = new ConfigService({ projectRoot: f.projectRoot, homeDirectory: f.homeDirectory, dataDirectory: f.dataDirectory, env: { EVEN_BRAIN_NO_LEGACY: "1" }, secretStore: new MemorySecretStore() });
    service.loadSync();
    assert.equal(service.get("storage.vaultPath"), "");
    assert.equal(service.get("devices.g2.enabled"), false);
    assert.equal(service.get("devices.iphone.enabled"), false);
    assert.equal(service.getSecret("ai.openai.api_key"), null);
    assert.equal(service.secretStatus("transcription.soniox.api_key").configured, false);
    assert.deepEqual(service.legacy.openClaw, {});
    assert.deepEqual(service.legacy.mobileEnv, {});
    assert.equal(service.legacy.discoverSettings().legacyDetected, false);
    assert.equal(service.migrateLegacySync().reason, "legacy_disabled");
    assert.equal(fs.existsSync(service.settingsFile), false);
    service.setSecret("ai.openai.api_key", "synthetic-user-configured-key");
    assert.equal(service.getSecret("ai.openai.api_key"), "synthetic-user-configured-key");
  } finally { f.cleanup(); }
});

test("automatic migration can be disabled without disabling explicit migration", () => {
  const f = fixture();
  try {
    const vault = path.join(f.root, "legacy-vault");
    fs.mkdirSync(vault);
    fs.writeFileSync(path.join(f.homeDirectory, ".openclaw", "even-knowledge-vault-path.txt"), vault);
    const service = new ConfigService({ projectRoot: f.projectRoot, homeDirectory: f.homeDirectory, dataDirectory: f.dataDirectory, env: { EVEN_BRAIN_NO_AUTO_MIGRATE: "1" }, secretStore: new MemorySecretStore() });
    service.loadSync();
    assert.equal(service.get("storage.vaultPath"), "");
    assert.equal(fs.existsSync(service.settingsFile), false);
    assert.equal(service.migrateLegacySync().activated, true);
    service.loadSync();
    assert.equal(service.get("storage.vaultPath"), vault);
  } finally { f.cleanup(); }
});

test("configuration precedence is CLI over environment over user over app over defaults", () => {
  const f = fixture();
  try {
    fs.writeFileSync(path.join(f.projectRoot, "config", "app.json"), JSON.stringify({ server: { port: 4100 }, profile: { timezone: "UTC" } }));
    const settings = defaultConfig();
    settings.server.port = 4200;
    settings.profile.timezone = "Europe/London";
    atomicWriteJson(path.join(f.dataDirectory, "config", "settings.json"), settings);
    const service = new ConfigService({
      projectRoot: f.projectRoot, homeDirectory: f.homeDirectory, dataDirectory: f.dataDirectory,
      env: { G2_STATIC_PORT: "4300", G2_MEETING_TIMEZONE: "Europe/Paris" },
      cliOverrides: { server: { port: 4400 } }, secretStore: new MemorySecretStore(),
    });
    service.loadSync({ autoMigrate: false });
    assert.equal(service.get("server.port"), 4400);
    assert.equal(service.get("profile.timezone"), "Europe/Paris");
  } finally { f.cleanup(); }
});

test("portable export includes Vault configuration and cannot include a secret", () => {
  const f = fixture();
  try {
    const store = new MemorySecretStore();
    const service = new ConfigService({ projectRoot: f.projectRoot, homeDirectory: f.homeDirectory, dataDirectory: f.dataDirectory, env: {}, secretStore: store });
    service.loadSync({ autoMigrate: false });
    service.update({ integrations: { obsidian: { enabled: true } }, storage: { vaultPath: "C:/Vault" } });
    service.setSecret("ai.openai.api_key", "sk-proj-synthetic-unit-test-value");
    const exported = service.exportPortable();
    const serialized = JSON.stringify(exported);
    assert.match(serialized, /C:\/Vault/);
    assert.doesNotMatch(serialized, /synthetic-unit-test-value/);
    assertPortableObject(exported);
    assert.throws(() => assertPortableObject({ openai_api_key: "bad" }), /forbidden secret field/);
  } finally { f.cleanup(); }
});

test("configuration changes report precise operational impact and imports show safe diffs", () => {
  const f = fixture();
  try {
    const service = new ConfigService({ projectRoot: f.projectRoot, homeDirectory: f.homeDirectory, dataDirectory: f.dataDirectory, env: {}, secretStore: new MemorySecretStore() });
    service.loadSync({ autoMigrate: false });
    let saved = service.update({ profile: { language: "fr" } });
    assert.equal(saved.change, "live");
    assert.deepEqual(saved.changedPaths, ["profile.language"]);
    saved = service.update({ ai: { preset: "fast" } });
    assert.equal(saved.change, "reconnect_required");
    saved = service.update({ server: { port: 4123 } });
    assert.equal(saved.change, "restart_required");
    const preview = service.previewImport({ config: { devices: { g2: { relayUrl: "wss://relay.example.test/meeting" } } } });
    assert.equal(preview.ok, true);
    assert.equal(preview.change, "repackage_required");
    assert.deepEqual(preview.changes, [{ path: "devices.g2.relayUrl", before: "", after: "wss://relay.example.test/meeting" }]);
  } finally { f.cleanup(); }
});

test("secret deletion blocks legacy fallback without changing the legacy file", () => {
  const f = fixture();
  try {
    const legacyFile = path.join(f.homeDirectory, ".openclaw", "openai-api-key.txt");
    fs.writeFileSync(legacyFile, "sk-proj-synthetic-legacy-value");
    const store = new MemorySecretStore();
    const service = new ConfigService({ projectRoot: f.projectRoot, homeDirectory: f.homeDirectory, dataDirectory: f.dataDirectory, env: {}, secretStore: store });
    assert.equal(service.getSecret("ai.openai.api_key"), "sk-proj-synthetic-legacy-value");
    service.deleteSecret("ai.openai.api_key");
    assert.equal(service.getSecret("ai.openai.api_key"), null);
    assert.equal(fs.readFileSync(legacyFile, "utf8"), "sk-proj-synthetic-legacy-value");
  } finally { f.cleanup(); }
});

test("legacy migration separates Vault path from encrypted-store destination and verifies equality", () => {
  const f = fixture();
  try {
    const vault = path.join(f.root, "vault");
    fs.mkdirSync(path.join(vault, "99_Config"), { recursive: true });
    fs.mkdirSync(path.join(vault, "tools"), { recursive: true });
    fs.writeFileSync(path.join(f.homeDirectory, ".openclaw", "even-knowledge-vault-path.txt"), vault);
    fs.writeFileSync(path.join(f.homeDirectory, ".openclaw", "openai-api-key.txt"), "sk-proj-synthetic-migration-value");
    fs.writeFileSync(path.join(f.homeDirectory, ".openclaw", "even-brain.local.json"), JSON.stringify({ services: { provider: { host: "127.0.0.1", port: 4011 } } }));
    const store = new MemorySecretStore();
    const legacy = new LegacyAdapter({ projectRoot: vault, homeDirectory: f.homeDirectory, env: {} });
    const service = new ConfigService({ projectRoot: vault, homeDirectory: f.homeDirectory, dataDirectory: f.dataDirectory, env: {}, secretStore: store, legacyAdapter: legacy });
    const result = service.migrateLegacySync();
    assert.equal(result.activated, true);
    assert.equal(result.report.settings.comparisons.every((item) => item.equal), true);
    assert.equal(result.report.secrets.items.every((item) => item.equal), true);
    const settingsText = fs.readFileSync(service.settingsFile, "utf8");
    const reportText = fs.readFileSync(service.migrationReportFile, "utf8");
    assert.equal(JSON.parse(settingsText).storage.vaultPath, vault);
    assert.doesNotMatch(settingsText, /synthetic-migration-value/);
    assert.doesNotMatch(reportText, /synthetic-migration-value/);
    assert.equal(store.get("ai.openai.api_key"), "sk-proj-synthetic-migration-value");
  } finally { f.cleanup(); }
});

test("failed secret migration rolls the secure store back before activation", () => {
  const f = fixture();
  try {
    fs.mkdirSync(path.join(f.projectRoot, "99_Config"), { recursive: true });
    fs.mkdirSync(path.join(f.projectRoot, "tools"), { recursive: true });
    fs.writeFileSync(path.join(f.homeDirectory, ".openclaw", "openai-api-key.txt"), "sk-proj-synthetic-migration-one");
    fs.writeFileSync(path.join(f.homeDirectory, ".openclaw", "anthropic-api-key.txt"), "sk-ant-synthetic-migration-two");
    class FailingStore extends MemorySecretStore {
      constructor() { super({ "github.token": "synthetic-preexisting-secret" }); this.calls = 0; }
      set(id, value) { this.calls += 1; if (this.calls === 2) throw new Error("synthetic secure-store failure"); return super.set(id, value); }
    }
    const store = new FailingStore();
    const service = new ConfigService({ projectRoot: f.projectRoot, homeDirectory: f.homeDirectory, dataDirectory: f.dataDirectory, env: {}, secretStore: store });
    assert.throws(() => service.migrateLegacySync(), /secure-store failure/);
    assert.equal(store.get("github.token"), "synthetic-preexisting-secret");
    assert.equal(store.get("ai.openai.api_key"), null);
    assert.equal(fs.existsSync(service.settingsFile), false);
  } finally { f.cleanup(); }
});

test("invalid configuration is rejected before an atomic save", () => {
  const f = fixture();
  try {
    const service = new ConfigService({ projectRoot: f.projectRoot, homeDirectory: f.homeDirectory, dataDirectory: f.dataDirectory, env: {}, secretStore: new MemorySecretStore() });
    service.loadSync({ autoMigrate: false });
    service.ensureInitialized();
    const before = fs.readFileSync(service.settingsFile, "utf8");
    assert.throws(() => service.update({ server: { port: 99999 } }), /validation/i);
    assert.equal(fs.readFileSync(service.settingsFile, "utf8"), before);
    assert.equal(validateConfig(JSON.parse(before)).ok, true);
  } finally { f.cleanup(); }
});

test("public status and redaction never serialize seeded secret values", () => {
  const f = fixture();
  try {
    const secret = "sk-proj-synthetic-public-status-value";
    const service = new ConfigService({ projectRoot: f.projectRoot, homeDirectory: f.homeDirectory, dataDirectory: f.dataDirectory, env: {}, secretStore: new MemorySecretStore({ "ai.openai.api_key": secret }) });
    service.loadSync({ autoMigrate: false });
    const serialized = JSON.stringify(service.publicConfig());
    assert.doesNotMatch(serialized, /synthetic-public-status-value/);
    assert.match(serialized, /"configured":true/);
    assert.equal(redactText(`Authorization: Bearer ${secret}`), "Authorization: Bearer [REDACTED]");
    assert.deepEqual(redactObject({ clientId: "public-id", apiKey: secret }), { clientId: "public-id", apiKey: "[REDACTED]" });
  } finally { f.cleanup(); }
});

test("clean install loads with setup required instead of throwing", () => {
  const f = fixture();
  try {
    const service = new ConfigService({ projectRoot: f.projectRoot, homeDirectory: f.homeDirectory, dataDirectory: f.dataDirectory, env: {}, secretStore: new MemorySecretStore() });
    service.loadSync({ autoMigrate: true });
    assert.equal(service.setupStatus().required, true);
    assert.equal(fs.existsSync(service.settingsFile), false);
  } finally { f.cleanup(); }
});

test("rollback switch uses the legacy golden settings and credentials", () => {
  const f = fixture();
  try {
    const legacyVault = path.join(f.root, "legacy-vault");
    fs.mkdirSync(path.join(legacyVault, "99_Config"), { recursive: true });
    fs.mkdirSync(path.join(legacyVault, "tools"), { recursive: true });
    fs.writeFileSync(path.join(f.homeDirectory, ".openclaw", "even-knowledge-vault-path.txt"), legacyVault);
    fs.writeFileSync(path.join(f.homeDirectory, ".openclaw", "openai-api-key.txt"), "sk-proj-synthetic-rollback-legacy");
    const stored = defaultConfig();
    stored.storage.vaultPath = "C:/NewPlatformVault";
    atomicWriteJson(path.join(f.dataDirectory, "config", "settings.json"), stored);
    const store = new MemorySecretStore({ "ai.openai.api_key": "sk-proj-synthetic-new-store" });
    const service = new ConfigService({
      projectRoot: f.projectRoot,
      homeDirectory: f.homeDirectory,
      dataDirectory: f.dataDirectory,
      env: { EVEN_BRAIN_DISABLE_NEW_CONFIG: "1" },
      secretStore: store,
    });
    service.loadSync();
    assert.equal(service.get("storage.vaultPath"), legacyVault);
    assert.equal(service.getSecret("ai.openai.api_key"), "sk-proj-synthetic-rollback-legacy");
    assert.equal(service.layers.legacy, true);
  } finally { f.cleanup(); }
});

// 2026-10-06: the user renewed the Anthropic key in ~/.openclaw/anthropic-api-key.txt,
// but the secret store kept serving the old, out-of-credit key forever.
test("a key file newer than the secret store entry replaces it; an older one does not", () => {
  const f = fixture();
  try {
    const store = new MemorySecretStore();
    store.set("ai.anthropic.api_key", "stored-test-value-0000000000");
    const file = path.join(f.homeDirectory, ".openclaw", "anthropic-api-key.txt");
    fs.writeFileSync(file, "renewed-test-value-111111111\n");
    const past = new Date(Date.now() - 3_600_000);
    fs.utimesSync(file, past, past); // older than the store entry
    const env = { EVEN_BRAIN_NO_AUTO_MIGRATE: "1" };
    const service = () => new ConfigService({ projectRoot: f.projectRoot, homeDirectory: f.homeDirectory, dataDirectory: f.dataDirectory, env, secretStore: store });
    assert.equal(service().getSecret("ai.anthropic.api_key"), "stored-test-value-0000000000");
    const future = new Date(Date.now() + 60_000);
    fs.utimesSync(file, future, future); // the user just edited it
    assert.equal(service().getSecret("ai.anthropic.api_key"), "renewed-test-value-111111111");
    assert.equal(store.get("ai.anthropic.api_key"), "renewed-test-value-111111111", "imported, not just read");
    const isolated = new ConfigService({ projectRoot: f.projectRoot, homeDirectory: f.homeDirectory, dataDirectory: f.dataDirectory, env: { EVEN_BRAIN_NO_LEGACY: "1" }, secretStore: new MemorySecretStore() });
    assert.equal(isolated._newerKeyFile("ai.anthropic.api_key", "x"), null, "public installs never read the legacy folder");
  } finally { f.cleanup(); }
});

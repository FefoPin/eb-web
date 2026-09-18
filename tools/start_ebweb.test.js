"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { prepareEnvironment } = require("./start_ebweb");

test("clean EB-Web install initializes a separate vault without importing legacy setup", (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "ebweb-setup-test-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const projectRoot = path.join(root, "code");
  fs.mkdirSync(projectRoot);
  const result = prepareEnvironment({ EVEN_BRAIN_DATA_DIR: path.join(root, "data") }, projectRoot);
  assert.equal(result.env.EVEN_BRAIN_NO_LEGACY, "1");
  assert.equal(result.env.EVEN_BRAIN_NO_AUTO_MIGRATE, "1");
  assert.equal(result.vault, path.join(root, "data", "vault"));
  assert.equal(result.env.MOBILE_MEETING_STORAGE_DIR, path.join(result.vault, "PersonalCommandCenter", "03_MobileMeetings"));
  assert.equal(result.service.get("devices.g2.enabled"), false);
  assert.equal(result.service.get("devices.iphone.enabled"), false);
  assert.ok(fs.existsSync(path.join(result.vault, "20_Trabalho", "Reunioes")));
  assert.deepEqual(fs.readdirSync(projectRoot), []);
});

test("EB-Web refuses a vault inside the publishable checkout", (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "ebweb-boundary-test-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  assert.throws(() => prepareEnvironment({ EVEN_BRAIN_DATA_DIR: path.join(root, "state"), G2_KNOWLEDGE_VAULT: path.join(root, "vault") }, root), /outside the code/);
  assert.equal(fs.existsSync(path.join(root, "vault")), false);
});

test("Mac launcher selects browser capture even when a legacy Windows capture flag was inherited", (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "ebweb-mac-setup-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const projectRoot = path.join(root, "code");
  fs.mkdirSync(projectRoot);
  const result = prepareEnvironment({ EVEN_BRAIN_DATA_DIR: path.join(root, "data"), G2_MEETING_SPAWN_CAPTURE: "1" }, projectRoot, "darwin");
  assert.equal(result.env.G2_MEETING_AUDIO_BACKEND, "browser");
  assert.equal(result.env.G2_MEETING_SPAWN_CAPTURE, "0");
  assert.equal(result.service.get("devices.g2.enabled"), false);
});

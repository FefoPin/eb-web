"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const settings = require("./meeting_mode_settings");

test("meeting assistance mode defaults to normal conversation", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "meeting-mode-default-"));
  assert.equal(settings.readSettings(root).mode, "conversation");
});

test("meeting assistance mode persists each supported strategy", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "meeting-mode-persist-"));
  for (const mode of ["conversation", "interview", "interviewer", "live_product_case"]) {
    settings.writeSettings(root, { mode });
    assert.equal(settings.readSettings(root).mode, mode);
  }
});

test("retired or invalid modes migrate to normal conversation", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "meeting-mode-retired-"));
  fs.mkdirSync(path.join(root, "99_Config"), { recursive: true });
  fs.writeFileSync(settings.settingsFile(root), JSON.stringify({ mode: "study" }));
  assert.equal(settings.readSettings(root).mode, "conversation");
});

test("custom mode ids cannot escape the built-in assistance contract", () => {
  assert.strictEqual(settings.normalizeMode("vendas"), "conversation");
  assert.strictEqual(settings.normalizeMode({ id: "interviewer" }), "conversation");
});

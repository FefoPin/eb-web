"use strict";

const fs = require("node:fs");
const path = require("node:path");
const { listModes } = require("./meeting_modes");

const SETTINGS_VERSION = 1;

function settingsFile(root) {
  return path.join(root, "99_Config", "meeting-assistance-settings.json");
}

function normalizeMode(value) {
  const requested = String(value || "").trim().toLowerCase();
  return listModes().some((mode) => mode.id === requested) ? requested : "conversation";
}

function readSettings(root) {
  try {
    const parsed = JSON.parse(fs.readFileSync(settingsFile(root), "utf8").replace(/^﻿/, ""));
    return {
      version: SETTINGS_VERSION,
      mode: normalizeMode(parsed.mode),
      updatedAt: parsed.updatedAt || null,
    };
  } catch {
    return { version: SETTINGS_VERSION, mode: "conversation", updatedAt: null };
  }
}

function writeSettings(root, patch = {}) {
  const current = readSettings(root);
  const next = {
    version: SETTINGS_VERSION,
    mode: normalizeMode(patch.mode ?? current.mode),
    updatedAt: new Date().toISOString(),
  };
  const file = settingsFile(root);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify(next, null, 2)}\n`, "utf8");
  fs.renameSync(tmp, file);
  return next;
}

module.exports = { SETTINGS_VERSION, settingsFile, normalizeMode, readSettings, writeSettings };

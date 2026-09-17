"use strict";

const fs = require("fs");
const path = require("path");

function ensureDirectory(directory) {
  fs.mkdirSync(directory, { recursive: true });
  try { fs.chmodSync(directory, 0o700); } catch { /* Best effort on Windows. */ }
}

function writeDurableFile(file, content, mode = 0o600) {
  const handle = fs.openSync(file, "w", mode);
  try {
    fs.writeFileSync(handle, content, "utf8");
    fs.fsyncSync(handle);
  } finally {
    fs.closeSync(handle);
  }
  try { fs.chmodSync(file, mode); } catch { /* Best effort on Windows. */ }
}

function atomicWriteJson(file, value, options = {}) {
  const directory = path.dirname(file);
  ensureDirectory(directory);
  const temp = path.join(directory, `.${path.basename(file)}.${process.pid}.${Date.now()}.tmp`);
  const backup = options.backupPath || `${file}.bak`;
  const content = `${JSON.stringify(value, null, 2)}\n`;

  // Refuse to activate content that cannot be parsed back exactly as JSON.
  JSON.parse(content);
  writeDurableFile(temp, content, options.mode || 0o600);

  let displaced = null;
  try {
    if (fs.existsSync(file)) {
      if (process.platform === "win32") {
        displaced = path.join(directory, `.${path.basename(file)}.${process.pid}.previous`);
        if (fs.existsSync(displaced)) fs.unlinkSync(displaced);
        fs.renameSync(file, displaced);
      } else {
        fs.copyFileSync(file, backup);
      }
    }

    fs.renameSync(temp, file);
    if (displaced) {
      fs.copyFileSync(displaced, backup);
      fs.unlinkSync(displaced);
    }
    try { fs.chmodSync(file, options.mode || 0o600); } catch { /* Best effort. */ }
    return { file, backup: fs.existsSync(backup) ? backup : null };
  } catch (error) {
    try { if (fs.existsSync(temp)) fs.unlinkSync(temp); } catch { /* Preserve original error. */ }
    if (displaced && fs.existsSync(displaced) && !fs.existsSync(file)) {
      try { fs.renameSync(displaced, file); } catch { /* Recovery is best effort. */ }
    }
    throw error;
  }
}

function readJsonFile(file, fallback = null) {
  if (!file || !fs.existsSync(file)) return fallback;
  const text = fs.readFileSync(file, "utf8").replace(/^\uFEFF/, "");
  return JSON.parse(text);
}

module.exports = { atomicWriteJson, ensureDirectory, readJsonFile, writeDurableFile };

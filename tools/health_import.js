#!/usr/bin/env node
"use strict";
// Import health data into the Even Brain health store.
//
//   node tools/health_import.js <export.zip|export.xml|auto-export.json> [--store <dir>] [--since YYYY-MM-DD]
//   node tools/health_import.js --summary [--store <dir>]
//
// The provider runs this as a child process: a multi-gigabyte Apple export takes
// minutes of CPU, and doing that on the provider's event loop would freeze every
// other request (transcripts, the glasses) for as long as it ran.
const fs = require("node:fs");
const path = require("node:path");
const health = require("./health_data");

// Health data is special-category personal data. The vault lives in a synced
// (and, here, corporate) OneDrive, so the store does NOT: it stays in the
// user's profile on this machine unless EVEN_BRAIN_HEALTH_DIR says otherwise.
function defaultStoreDir() {
  if (process.env.EVEN_BRAIN_HEALTH_DIR) return process.env.EVEN_BRAIN_HEALTH_DIR;
  const base = process.env.LOCALAPPDATA || path.join(require("node:os").homedir(), ".even-brain");
  return path.join(base, "EvenBrain", "Health");
}

async function importFile(file, { storeDir = defaultStoreDir(), since = "", onProgress } = {}) {
  const storeFile = path.join(storeDir, "health_daily.json");
  let parsed;
  if (/\.json$/i.test(file)) {
    parsed = health.parseHealthAutoExport(JSON.parse(fs.readFileSync(file, "utf8")), { since });
  } else if (/\.(zip|xml)$/i.test(file)) {
    parsed = await health.parseAppleHealthFile(file, { since, onProgress });
  } else {
    throw new Error("unsupported_file_type");
  }
  const days = Object.keys(parsed.days).length;
  if (!days && !parsed.workouts.length) throw new Error("no_health_data_found");
  // Re-read just before writing: a REST ingest may have landed meanwhile.
  const store = health.mergeParsed(health.readStore(storeFile), parsed, { file });
  health.writeStore(storeFile, store);
  return { ok: true, source: parsed.source, days, workouts: parsed.workouts.length, counters: parsed.counters, import: store.imports[store.imports.length - 1] };
}

async function main(argv) {
  const args = argv.slice(2);
  const flag = (name) => { const i = args.indexOf(name); if (i < 0) return ""; const v = args[i + 1] || ""; args.splice(i, 2); return v; };
  const storeDir = flag("--store") || defaultStoreDir();
  const since = flag("--since");
  if (args.includes("--summary")) {
    const summary = health.summarise(health.readStore(path.join(storeDir, "health_daily.json")));
    process.stdout.write(`${JSON.stringify(summary, null, 2)}\n`);
    return;
  }
  const file = args[0];
  if (!file) { process.stderr.write("usage: health_import.js <file> [--store dir] [--since YYYY-MM-DD]\n"); process.exitCode = 2; return; }
  const started = Date.now();
  let lastReport = 0;
  const result = await importFile(path.resolve(file), {
    storeDir, since,
    onProgress: (bytes) => {
      if (Date.now() - lastReport < 5000) return;
      lastReport = Date.now();
      process.stderr.write(`progress ${Math.round(bytes / 1e6)} MB\n`);
    },
  });
  process.stdout.write(`${JSON.stringify({ ...result, seconds: Math.round((Date.now() - started) / 100) / 10 })}\n`);
}

if (require.main === module) {
  main(process.argv).catch((error) => {
    process.stdout.write(`${JSON.stringify({ ok: false, error: String(error && error.message || error) })}\n`);
    process.exitCode = 1;
  });
}

module.exports = { importFile, defaultStoreDir };

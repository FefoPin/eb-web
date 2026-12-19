"use strict";
// The provider's side of Health: an inbox the phone can drop files into, an
// import that runs in a child process, a REST ingest for Health Auto Export,
// and a cached summary for the glasses, the phone and the web cockpit.
//
// Layout of `dir` (local to this PC by default, see health_import.js; never
// the synced vault, never the repository):
//   inbox/            drop export.zip, export.xml or Health Auto Export .json
//   uploads/          chunked uploads from the phone app, until finished
//   imported/         files that imported, timestamped
//   failed/           files that did not, with a .error.txt beside them
//   health_daily.json the store: one compact record per day + workouts
// `extraInboxes` are further drop folders (the OneDrive one, so a file saved
// from the iPhone's Files app arrives); a file is moved OUT of them on import.
const fs = require("node:fs");
const path = require("node:path");
const { execFile } = require("node:child_process");
const health = require("./health_data");

const IMPORT_TIMEOUT_MS = 45 * 60 * 1000;
const MAX_INGEST_BYTES = 8 * 1024 * 1024;
const MAX_UPLOAD_BYTES = 400 * 1024 * 1024;
const UPLOAD_CHUNK_BYTES = 192 * 1024;
const UPLOAD_ID = /^h[a-f0-9]{24}$/;
const ACCEPTED = /\.(zip|xml|json)$/i;

function stamp() { return new Date().toISOString().replace(/[:.]/g, "-"); }

function createHealthService({ dir, extraInboxes = [], nodePath = process.execPath, importScript = path.join(__dirname, "health_import.js"), now = () => new Date() } = {}) {
  if (!dir) throw new Error("health_dir_required");
  const inbox = path.join(dir, "inbox");
  const storeFile = path.join(dir, "health_daily.json");
  const status = { running: false, file: null, started_at: null, progress_mb: 0, last: null };
  let summaryCache = null;
  let summaryMtime = 0;
  let summaryDay = "";

  function ensureDirs() {
    for (const sub of ["inbox", "imported", "failed", "uploads"]) fs.mkdirSync(path.join(dir, sub), { recursive: true });
    for (const extra of extraInboxes) { try { fs.mkdirSync(extra, { recursive: true }); } catch { /* optional */ } }
  }

  function summary() {
    let mtime = 0;
    try { mtime = fs.statSync(storeFile).mtimeMs; } catch { mtime = 0; }
    const today = health.localDateKey(now());
    // Recompute when the store changed or the day rolled over ("today" moves).
    if (!summaryCache || mtime !== summaryMtime || today !== summaryDay) {
      summaryCache = health.summarise(health.readStore(storeFile), { now: now() });
      summaryMtime = mtime;
      summaryDay = today;
    }
    return { ...summaryCache, import: publicStatus(), setup: { inbox: "PersonalCommandCenter/07_Health/inbox", local_store: true } };
  }

  function publicStatus() {
    return { running: status.running, file: status.file, started_at: status.started_at, progress_mb: status.progress_mb, last: status.last };
  }

  function pendingFiles() {
    const list = [];
    for (const folder of [inbox, ...extraInboxes]) {
      try {
        for (const name of fs.readdirSync(folder)) {
          if (!ACCEPTED.test(name) || name.startsWith(".")) continue;
          const full = path.join(folder, name);
          list.push({ name, full, stat: fs.statSync(full) });
        }
      } catch { /* folder absent */ }
    }
    try {
      return list
        // A file still being written by OneDrive/Files changes size between
        // looks; only import one that has been still for 20 seconds.
        .filter((f) => f.stat.isFile() && now().getTime() - f.stat.mtimeMs > 20000)
        .sort((a, b) => a.stat.mtimeMs - b.stat.mtimeMs);
    } catch { return []; }
  }

  function move(file, sub, errorText) {
    const target = path.join(dir, sub, `${stamp()}-${path.basename(file)}`);
    try { fs.renameSync(file, target); } catch {
      // Another volume (EXDEV): copy, then remove the original so a health
      // export never lingers in a synced drop folder.
      try { fs.copyFileSync(file, target); fs.unlinkSync(file); } catch { /* keep in place; next scan retries */ }
    }
    if (errorText) { try { fs.writeFileSync(`${target}.error.txt`, `${errorText}\n`); } catch { /* best effort */ } }
    return target;
  }

  function runImport(file) {
    return new Promise((resolve) => {
      status.running = true; status.file = path.basename(file); status.started_at = now().toISOString(); status.progress_mb = 0;
      const child = execFile(nodePath, ["--max-old-space-size=2048", importScript, file, "--store", dir], { timeout: IMPORT_TIMEOUT_MS, maxBuffer: 4 * 1024 * 1024, windowsHide: true }, (error, stdout) => {
        let result = null;
        try { result = JSON.parse(String(stdout || "").trim().split("\n").pop()); } catch { result = null; }
        if (!result) result = { ok: false, error: error ? (error.killed ? "import_timed_out" : String(error.message || error)) : "no_result" };
        status.running = false;
        status.last = { at: now().toISOString(), file: path.basename(file), ...result };
        move(file, result.ok ? "imported" : "failed", result.ok ? "" : result.error);
        summaryCache = null;
        resolve(status.last);
      });
      child.stderr?.on("data", (chunk) => {
        const match = /progress (\d+) MB/.exec(String(chunk));
        if (match) status.progress_mb = Number(match[1]);
      });
    });
  }

  // Import whatever is waiting, one file at a time. Returns immediately; the
  // work continues in the background.
  let queue = Promise.resolve();
  function scanInbox() {
    ensureDirs();
    if (status.running) return { started: false, running: true, ...publicStatus() };
    const files = pendingFiles();
    if (!files.length) return { started: false, running: false, pending: 0 };
    queue = queue.then(async () => { for (const f of files) await runImport(f.full); });
    return { started: true, pending: files.length, file: files[0].name };
  }

  // Automatic sync from the iPhone, no export needed. Two senders post here:
  // Health Auto Export's REST automation ({ data: { metrics, workouts } }) and
  // an iOS Shortcuts automation with simple daily totals ({ date, steps, ... }).
  // Both are small and already aggregated, so they are merged in-process.
  function ingest(bodyText) {
    if (Buffer.byteLength(bodyText || "") > MAX_INGEST_BYTES) return { ok: false, status: 413, error: "payload_too_large" };
    let json;
    try { json = JSON.parse(bodyText); } catch { return { ok: false, status: 400, error: "invalid_json" }; }
    let parsed = health.parseHealthAutoExport(json);
    let source = "health_auto_export_rest";
    if (!Object.keys(parsed.days).length && !parsed.workouts.length) {
      parsed = health.parseSimpleDaily(json);
      source = "ios_shortcut";
    }
    const days = Object.keys(parsed.days).length;
    if (!days && !parsed.workouts.length) return { ok: false, status: 422, error: "no_health_data_found" };
    // Record the SENDER (REST automation / Shortcuts), not the file format: the
    // phone uses it to tell an automatic sync from a one-off export.
    const store = health.mergeParsed(health.readStore(storeFile), { ...parsed, source }, { source });
    health.writeStore(storeFile, store);
    summaryCache = null;
    return { ok: true, source, days, workouts: parsed.workouts.length };
  }

  function day(date) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(String(date || ""))) return null;
    const store = health.readStore(storeFile);
    return { date, ...(store.days[date] || {}), workouts: (store.workouts || []).filter((w) => w.date === date) };
  }

  // Compact daily arrays for the web charts: one row per day, oldest first.
  function series(days = 730) {
    const store = health.readStore(storeFile);
    const today = health.localDateKey(now());
    const count = Math.max(7, Math.min(3660, Number(days) || 730));
    const rows = [];
    for (let i = count - 1; i >= 0; i -= 1) {
      const date = health.addDays(today, -i);
      const d = store.days[date];
      if (!d) continue;
      rows.push([date, d.sleep ? d.sleep.asleep_min : null, d.sleep ? d.sleep.deep_min : null, d.sleep ? d.sleep.core_min : null, d.sleep ? d.sleep.rem_min : null, d.sleep ? d.sleep.awake_min : null, d.steps ?? null, d.exercise_min ?? null, d.resting_hr ?? null, d.hrv_ms ?? null, d.weight_kg ?? null, d.active_kcal ?? null]);
    }
    const from = health.addDays(today, -(count - 1));
    return {
      ok: true,
      fields: ['date', 'sleep_min', 'deep_min', 'core_min', 'rem_min', 'awake_min', 'steps', 'exercise_min', 'resting_hr', 'hrv_ms', 'weight_kg', 'active_kcal'],
      rows,
      workouts: (store.workouts || []).filter((w) => w.date >= from),
    };
  }

  function waitIdle() { return queue; }

  // Chunked upload from the phone (the relay caps a request at ~10 MB). Chunks
  // must arrive in order; a repeated chunk is acknowledged, not appended, so a
  // retry after a lost response is safe.
  function uploadPath(id) {
    if (!UPLOAD_ID.test(String(id || ""))) throw Object.assign(new Error("invalid_upload_id"), { status: 400 });
    return path.join(dir, "uploads", id);
  }
  function beginUpload({ fileName = "", size = 0 } = {}) {
    ensureDirs();
    const total = Number(size) || 0;
    const name = path.basename(String(fileName || "")).replace(/[^\w.\- ]+/g, "_").slice(0, 120);
    if (!ACCEPTED.test(name)) throw Object.assign(new Error("unsupported_file_type: use export.zip, export.xml or a Health Auto Export .json"), { status: 400 });
    if (total <= 0) throw Object.assign(new Error("empty_file"), { status: 400 });
    if (total > MAX_UPLOAD_BYTES) throw Object.assign(new Error(`file_too_large: max ${MAX_UPLOAD_BYTES / 1024 / 1024} MB`), { status: 413 });
    const id = `h${require("node:crypto").randomBytes(12).toString("hex")}`;
    const target = uploadPath(id);
    fs.mkdirSync(target, { recursive: true });
    fs.writeFileSync(path.join(target, "upload.json"), JSON.stringify({ name, size: total, next: 0, bytes: 0, started_at: now().toISOString() }));
    return { uploadId: id, chunkBytes: UPLOAD_CHUNK_BYTES };
  }
  function appendChunk(uploadId, index, base64) {
    const target = uploadPath(uploadId);
    const metaFile = path.join(target, "upload.json");
    if (!fs.existsSync(metaFile)) throw Object.assign(new Error("upload_not_found"), { status: 404 });
    const meta = JSON.parse(fs.readFileSync(metaFile, "utf8"));
    const at = Number(index);
    if (at < meta.next) return { duplicate: true, next: meta.next };
    if (at !== meta.next) throw Object.assign(new Error(`chunk_out_of_order: expected ${meta.next}`), { status: 409 });
    const data = Buffer.from(String(base64 || ""), "base64");
    if (!data.length || data.length > UPLOAD_CHUNK_BYTES * 2) throw Object.assign(new Error("bad_chunk"), { status: 400 });
    if (meta.bytes + data.length > meta.size) throw Object.assign(new Error("upload_exceeds_declared_size"), { status: 400 });
    fs.appendFileSync(path.join(target, "data"), data);
    meta.next += 1; meta.bytes += data.length;
    fs.writeFileSync(metaFile, JSON.stringify(meta));
    return { next: meta.next, bytes: meta.bytes };
  }
  function finishUpload(uploadId) {
    const target = uploadPath(uploadId);
    const metaFile = path.join(target, "upload.json");
    if (!fs.existsSync(metaFile)) throw Object.assign(new Error("upload_not_found"), { status: 404 });
    const meta = JSON.parse(fs.readFileSync(metaFile, "utf8"));
    if (meta.bytes !== meta.size) throw Object.assign(new Error(`upload_incomplete: ${meta.bytes}/${meta.size}`), { status: 409 });
    ensureDirs();
    const destination = path.join(inbox, `${stamp()}-${meta.name}`);
    fs.renameSync(path.join(target, "data"), destination);
    // Back-date it past the "still being written" guard: it is complete.
    const old = new Date(now().getTime() - 60000);
    fs.utimesSync(destination, old, old);
    fs.rmSync(target, { recursive: true, force: true });
    return scanInbox();
  }

  return { dir, inbox, storeFile, summary, scanInbox, ingest, day, status: publicStatus, series, waitIdle, beginUpload, appendChunk, finishUpload };
}

module.exports = { createHealthService, MAX_INGEST_BYTES, MAX_UPLOAD_BYTES, UPLOAD_CHUNK_BYTES };

/**
 * conversation_capture_server.js
 *
 * Local-first capture API for live ChatGPT / Claude web conversations.
 *
 *   Browser userscript  ->  http://127.0.0.1:<port>/v1/capture  ->  durable queue
 *                       ->  conversation_capture_writer.ingestCapture  ->  Vault
 *                       ->  knowledge_vault index invalidation
 *
 * Design goals:
 *   - Binds to 127.0.0.1 only. Never exposed publicly.
 *   - Bearer shared-secret auth + strict CORS allow-list (chatgpt / claude origins).
 *   - Raw capture is durable and has priority: every accepted payload is appended
 *     to an append-only JSONL queue and ACKed fast (<300ms), BEFORE the note is
 *     written or indexed. If the writer or indexer is down, nothing is lost.
 *   - A background worker drains the queue into the Vault and (debounced) refreshes
 *     the search index. Idempotent, so replaying the queue is safe.
 *
 * The shared secret is resolved by the central SecretStore. Environment and
 * legacy files remain read-only migration inputs; portable config never holds it.
 */

const http = require("http");
const fs = require("fs");
const os = require("os");
const path = require("path");
const crypto = require("crypto");
const { getDefaultConfigService } = require("./config/config_service");

const writer = require("./conversation_capture_writer");
const compiler = require("./conversation_capture_compiler");
const summarizer = require("./conversation_capture_summary");
let knowledgeVault = null;
try {
  knowledgeVault = require("./knowledge_vault");
} catch {
  knowledgeVault = null;
}

const VAULT_ROOT = writer.VAULT_ROOT;
const OPENCLAW_DIR = path.join(os.homedir(), ".openclaw");
const configService = getDefaultConfigService({ projectRoot: VAULT_ROOT });
// Queue/log locations are env-overridable so tests stay hermetic and advanced
// setups can relocate runtime state off the OneDrive-synced tree.
const QUEUE_DIR = process.env.EVEN_CAPTURE_QUEUE_DIR || path.join(VAULT_ROOT, "99_Config", "logs", "capture-queue");
const QUEUE_FILE = path.join(QUEUE_DIR, "capture-queue.jsonl");
const DEADLETTER_FILE = path.join(QUEUE_DIR, "capture-deadletter.jsonl");
const LOG_FILE = process.env.EVEN_CAPTURE_LOG_FILE || path.join(VAULT_ROOT, "99_Config", "logs", "conversation-capture.log");
// Runtime preferences the cockpit can flip (auto-approval, LLM digests). Kept out
// of the checked-in config template so a user toggle never edits a shipped file.
const SETTINGS_FILE = process.env.EVEN_CAPTURE_SETTINGS_FILE || path.join(VAULT_ROOT, "99_Config", "capture-review", "settings.json");
// Last-seen userscript state per provider, so "is Tampermonkey actually working?"
// is answerable from the dashboard instead of guessed from the absence of logs.
const TELEMETRY_FILE = process.env.EVEN_CAPTURE_TELEMETRY_FILE || path.join(VAULT_ROOT, "99_Config", "capture-review", "userscript-telemetry.json");

const ALLOWED_ORIGINS = new Set([
  "https://chatgpt.com",
  "https://chat.openai.com",
  "https://claude.ai",
]);

const MAX_BODY_BYTES = 3_000_000;

// ---------------------------------------------------------------------------
// Config + secret loading.
// ---------------------------------------------------------------------------

function loadConfig() {
  const candidates = [
    path.join(OPENCLAW_DIR, "conversation-ingestion.local.json"),
    path.join(require("./runtime_paths").PROJECT_ROOT, "config", "conversation-ingestion.local.json"),
    path.join(require("./runtime_paths").PROJECT_ROOT, "config", "conversation-ingestion.example.json"),
  ];
  let legacy = { config: {}, source: "defaults" };
  for (const file of candidates) {
    try {
      if (fs.existsSync(file)) {
        legacy = { config: JSON.parse(fs.readFileSync(file, "utf8")), source: file };
        break;
      }
    } catch (error) {
      log("warn", "config_parse_failed", { file, error: error.message });
    }
  }
  try {
    configService.loadSync({ autoMigrate: true });
    const previous = legacy.config.conversation_ingestion || {};
    const capture = configService.get("integrations.capture", {});
    const chatgpt = configService.get("integrations.chatgpt", {});
    const claude = configService.get("integrations.claude", {});
    return {
      source: "config-platform",
      config: {
        ...legacy.config,
        conversation_ingestion: {
          ...previous,
          enabled: configService.get("features.conversationIngestion", false),
          timezone: configService.get("profile.timezone", previous.timezone || "UTC"),
          initial_backfill_from: chatgpt.initialBackfillFrom || claude.initialBackfillFrom || previous.initial_backfill_from || null,
          providers: {
            ...previous.providers,
            chatgpt: { ...(previous.providers?.chatgpt || {}), enabled: chatgpt.enabled === true },
            claude: { ...(previous.providers?.claude || {}), enabled: claude.enabled === true },
          },
          capture: { ...(previous.capture || {}), host: capture.host, port: capture.port },
        },
      },
    };
  } catch {
    return legacy;
  }
}

function loadToken(config) {
  try { return configService.getSecret("capture.shared_token") || ""; } catch {}
  const fromConfig = config.conversation_ingestion?.capture?.token;
  if (fromConfig && fromConfig !== "REPLACE_WITH_LOCAL_SHARED_SECRET") return String(fromConfig).trim();
  return "";
}

function ensureToken() {
  const token = crypto.randomBytes(24).toString("base64url");
  configService.setSecret("capture.shared_token", token);
  return token;
}

// ---------------------------------------------------------------------------
// Runtime settings (cockpit-toggleable).
// ---------------------------------------------------------------------------

const DEFAULT_SETTINGS = Object.freeze({
  // Approve the candidate actions/decisions a sync produces without asking. The
  // user explicitly wants ChatGPT/Claude syncs accepted automatically; the
  // dashboard toggle turns the manual review queue back on.
  auto_approve: true,
  // Use the LLM to write the per-conversation digest (asked / answered /
  // considerations). Off => deterministic extraction only.
  llm_digests: true,
  // Read new conversations with the LLM to suggest actions/reminders and to
  // close the ones the user says are done (tools/suggestion_engine.js).
  suggestions: true,
});

function loadSettings() {
  try {
    const parsed = JSON.parse(fs.readFileSync(SETTINGS_FILE, "utf8").replace(/^﻿/, ""));
    return { ...DEFAULT_SETTINGS, ...(parsed && typeof parsed === "object" ? parsed : {}) };
  } catch {
    return { ...DEFAULT_SETTINGS };
  }
}

function saveSettings(patch) {
  const next = { ...loadSettings() };
  for (const key of Object.keys(DEFAULT_SETTINGS)) {
    if (patch[key] !== undefined) next[key] = patch[key] === true || patch[key] === "true";
  }
  fs.mkdirSync(path.dirname(SETTINGS_FILE), { recursive: true });
  const temp = `${SETTINGS_FILE}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(temp, `${JSON.stringify(next, null, 2)}\n`, "utf8");
  fs.renameSync(temp, SETTINGS_FILE);
  return next;
}

// ---------------------------------------------------------------------------
// Userscript telemetry. The userscript reports what it did (health check, live
// capture, sweep result) so the cockpit can show whether the browser side is
// alive per provider — a silent sweep that finds nothing looks identical to a
// broken userscript in the ingest log, which is exactly the ambiguity this
// removes.
// ---------------------------------------------------------------------------

function loadTelemetry() {
  try {
    const parsed = JSON.parse(fs.readFileSync(TELEMETRY_FILE, "utf8").replace(/^﻿/, ""));
    if (parsed && typeof parsed === "object" && parsed.providers) return parsed;
  } catch {
    /* fresh */
  }
  return { version: 1, providers: {} };
}

function recordTelemetry(report) {
  const provider = String(report.provider || "").toLowerCase();
  if (!writer.PROVIDERS[provider]) return null;
  const state = loadTelemetry();
  const entry = state.providers[provider] || { provider };
  const nowIso = new Date().toISOString();
  const event = String(report.event || "heartbeat").slice(0, 40);

  entry.last_seen_at = nowIso;
  entry.script_version = String(report.script_version || entry.script_version || "").slice(0, 20);
  entry.last_event = event;
  if (report.paused !== undefined) entry.paused = report.paused === true;
  if (event === "sweep_done") {
    entry.last_sweep_at = nowIso;
    entry.last_sweep_mode = String(report.mode || "").slice(0, 20);
    entry.last_sweep_sent = Number(report.sent) || 0;
    entry.last_sweep_scanned = Number(report.scanned) || 0;
    entry.last_sweep_error = null;
    // Counts the userscript saw (orgs, list sizes, window); no titles or text.
    if (report.diag) entry.last_sweep_diag = String(report.diag).slice(0, 300);
  } else if (event === "sweep_error") {
    entry.last_sweep_error = { at: nowIso, mode: String(report.mode || "").slice(0, 20), error: String(report.error || "unknown").slice(0, 200) };
    if (report.error === "policy_gate") entry.last_gate_at = nowIso;
  } else if (event === "capture") {
    entry.last_capture_at = nowIso;
  } else if (event === "gate") {
    // A corporate policy interstitial is standing in front of the site. Recorded
    // separately from a sweep failure: nothing is broken, a human simply has to
    // accept the gate before the catch-up sweep can run.
    entry.last_gate_at = nowIso;
  }
  state.providers[provider] = entry;
  state.updated_at = nowIso;
  try {
    fs.mkdirSync(path.dirname(TELEMETRY_FILE), { recursive: true });
    const temp = `${TELEMETRY_FILE}.${process.pid}.${Date.now()}.tmp`;
    fs.writeFileSync(temp, `${JSON.stringify(state, null, 2)}\n`, "utf8");
    fs.renameSync(temp, TELEMETRY_FILE);
  } catch (error) {
    log("warn", "telemetry_write_failed", { error: error.message });
  }
  return entry;
}

// ---------------------------------------------------------------------------
// Structured logging (secrets never logged; payload text never logged).
// ---------------------------------------------------------------------------

function log(level, event, fields = {}) {
  const redactedFields = {};
  for (const [k, v] of Object.entries(fields)) {
    redactedFields[k] = typeof v === "string" ? writer.redactSecrets(v).text : v;
  }
  const line = JSON.stringify({ ts: new Date().toISOString(), level, event, ...redactedFields });
  try {
    fs.mkdirSync(path.dirname(LOG_FILE), { recursive: true });
    fs.appendFileSync(LOG_FILE, `${line}\n`);
  } catch {
    /* logging must never crash capture */
  }
  if (level === "error") console.error(line);
  else console.log(line);
}

// ---------------------------------------------------------------------------
// Durable queue. Append-only JSONL; the worker rewrites it to drop drained items.
// ---------------------------------------------------------------------------

function enqueue(item) {
  fs.mkdirSync(QUEUE_DIR, { recursive: true });
  fs.appendFileSync(QUEUE_FILE, `${JSON.stringify(item)}\n`, "utf8");
}

function parseJsonl(file) {
  if (!fs.existsSync(file)) return [];
  return fs
    .readFileSync(file, "utf8")
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean)
    .map((line) => {
      try {
        return JSON.parse(line);
      } catch {
        return null;
      }
    })
    .filter(Boolean);
}

function readQueue() {
  return parseJsonl(QUEUE_FILE);
}

// Atomically claim the current queue by renaming it aside. New POSTs append to a
// fresh QUEUE_FILE while we process the claimed batch, so an enqueue that races
// the drain can never be overwritten/lost. Returns the claimed processing path.
const PROCESSING_FILE = `${QUEUE_FILE}.processing`;
function claimQueue() {
  if (!fs.existsSync(QUEUE_FILE)) return null;
  try {
    // If a stale processing file exists (previous crash), fold it back in first.
    if (fs.existsSync(PROCESSING_FILE)) {
      const leftover = parseJsonl(PROCESSING_FILE);
      const current = parseJsonl(QUEUE_FILE);
      const temp = `${QUEUE_FILE}.${process.pid}.${Date.now()}.merge`;
      fs.writeFileSync(temp, [...leftover, ...current].map((i) => JSON.stringify(i)).join("\n") + "\n", "utf8");
      fs.renameSync(temp, QUEUE_FILE);
      fs.unlinkSync(PROCESSING_FILE);
    }
    fs.renameSync(QUEUE_FILE, PROCESSING_FILE);
    return PROCESSING_FILE;
  } catch (error) {
    log("error", "queue_claim_failed", { error: error.message });
    return null;
  }
}

// Re-enqueue items that must be retried (append to the live queue, not the claim).
function requeue(items) {
  if (!items.length) return;
  fs.mkdirSync(QUEUE_DIR, { recursive: true });
  fs.appendFileSync(QUEUE_FILE, items.map((i) => JSON.stringify(i)).join("\n") + "\n", "utf8");
}

function deadLetter(item, reason) {
  fs.mkdirSync(QUEUE_DIR, { recursive: true });
  fs.appendFileSync(DEADLETTER_FILE, `${JSON.stringify({ ...item, dead_reason: reason, dead_at: new Date().toISOString() })}\n`, "utf8");
}

// ---------------------------------------------------------------------------
// Worker: drains the queue into the Vault, then debounces an index refresh.
// ---------------------------------------------------------------------------

let workerRunning = false;
let indexDirty = false;
let indexTimer = null;

const runtime = {
  config: {},
  startedAt: new Date().toISOString(),
  lastResults: [],
  counts: { imported_new: 0, updated_existing: 0, unchanged: 0, skipped_before_cutoff: 0, failed: 0 },
  // Last Antigravity local sync (see syncAntigravity).
  antigravity: { enabled: false, last_run_at: null, scanned: 0, queued: 0, error: null },
  // Last Claude Code local sync (see syncClaudeCode).
  claude_code: { enabled: false, last_run_at: null, scanned: 0, queued: 0, error: null, since_days: 60 },
};

// ---------------------------------------------------------------------------
// Antigravity: no browser to push captures, so poll its local index instead.
// Only conversations whose last-modified time changed since the previous poll
// are queued; the writer is idempotent anyway, so a restart re-queuing all of
// them once only costs a few "unchanged" results.
// ---------------------------------------------------------------------------

const antigravitySeen = new Map();
function syncAntigravity() {
  const state = runtime.antigravity;
  state.last_run_at = new Date().toISOString();
  let out;
  try {
    out = require("./antigravity_capture").collect({});
  } catch (error) {
    out = { ok: false, error: error.message, scanned: 0, payloads: [] };
  }
  state.scanned = out.scanned;
  state.error = out.ok ? null : out.error;
  if (!out.ok) {
    log("warn", "antigravity_sync_failed", { error: out.error });
    return state;
  }
  let queued = 0;
  for (const raw of out.payloads) {
    const { _updated_ms: updatedMs, ...payload } = raw;
    if (antigravitySeen.get(payload.conversation_id) === updatedMs) continue;
    const check = writer.normalizePayload(payload, { maxBytes: MAX_BODY_BYTES });
    if (!check.ok) {
      log("warn", "antigravity_payload_rejected", { conversation_id: payload.conversation_id, error: check.error });
      antigravitySeen.set(payload.conversation_id, updatedMs);
      continue;
    }
    try {
      enqueue({ payload, received_at: state.last_run_at, key: `antigravity:${payload.conversation_id}` });
      antigravitySeen.set(payload.conversation_id, updatedMs);
      queued += 1;
    } catch (error) {
      log("error", "enqueue_failed", { error: error.message, provider: "antigravity" });
    }
  }
  state.queued = queued;
  if (queued) {
    log("info", "antigravity_sync", { scanned: out.scanned, queued });
    setImmediate(drainQueue);
  }
  return state;
}

// ---------------------------------------------------------------------------
// Claude Code: same idea, from its local session transcripts. A file is only
// read when its size/mtime changed since the last poll, and only once it has
// been quiet for a couple of minutes, so a session that is still running is
// captured when it pauses instead of being re-imported on every poll.
// ---------------------------------------------------------------------------

const claudeCodeSeen = new Map();
const CLAUDE_CODE_SETTLE_MS = 2 * 60000;
function syncClaudeCode(options = {}) {
  const state = runtime.claude_code;
  state.last_run_at = new Date().toISOString();
  const now = Date.now();
  let out;
  try {
    out = require("./claude_code_capture").collect({
      sinceMs: now - (Number(options.sinceDays || state.since_days) || 60) * 86400000,
      skip: (f) => claudeCodeSeen.get(f.file) === `${f.size}:${f.mtimeMs}` || now - f.mtimeMs < CLAUDE_CODE_SETTLE_MS,
    });
  } catch (error) {
    out = { ok: false, error: error.message, scanned: 0, payloads: [] };
  }
  state.scanned = out.scanned;
  state.error = out.ok ? null : out.error;
  if (!out.ok) {
    log("warn", "claude_code_sync_failed", { error: out.error });
    return state;
  }
  let queued = 0;
  for (const raw of out.payloads) {
    const { _file: file, _fingerprint: fingerprint, _updated_ms: _ignored, ...payload } = raw;
    const check = writer.normalizePayload(payload, { maxBytes: MAX_BODY_BYTES });
    if (!check.ok) {
      log("warn", "claude_code_payload_rejected", { conversation_id: payload.conversation_id, error: check.error });
      claudeCodeSeen.set(file, fingerprint);
      continue;
    }
    try {
      enqueue({ payload, received_at: state.last_run_at, key: `claude_code:${payload.conversation_id}` });
      claudeCodeSeen.set(file, fingerprint);
      queued += 1;
    } catch (error) {
      log("error", "enqueue_failed", { error: error.message, provider: "claude_code" });
    }
  }
  state.queued = queued;
  if (queued) {
    log("info", "claude_code_sync", { scanned: out.scanned, queued });
    setImmediate(drainQueue);
  }
  return state;
}

function scheduleIndexRefresh() {
  indexDirty = true;
  if (indexTimer) return;
  indexTimer = setTimeout(() => {
    indexTimer = null;
    if (!indexDirty) return;
    indexDirty = false;
    try {
      if (knowledgeVault && typeof knowledgeVault.invalidateIndexCache === "function") {
        knowledgeVault.invalidateIndexCache();
      }
      if (knowledgeVault && typeof knowledgeVault.indexVault === "function") {
        const result = knowledgeVault.indexVault();
        log("info", "index_refreshed", { notes: result && result.count ? result.count : undefined });
      }
    } catch (error) {
      log("error", "index_refresh_failed", { error: error.message });
    }
  }, Number(runtime.config?.conversation_ingestion?.indexing?.debounce_ms) || 8000);
  if (indexTimer.unref) indexTimer.unref();
}

// ---------------------------------------------------------------------------
// Background digest upgrade. Building an LLM digest for a conversation takes
// seconds, so the summary request never waits for it: it returns the cached /
// extractive version immediately and this job fills in the real digests, then
// rewrites the note and the archived JSON so the next read is instant.
// ---------------------------------------------------------------------------

const digestJobs = Object.create(null);

function digestJobKey(period, date) {
  return `${period}:${date}`;
}

function scheduleDigestUpgrade(period, date, windowHours) {
  const key = digestJobKey(period, date);
  if (digestJobs[key]) return digestJobs[key];
  const job = (async () => {
    const startedAt = Date.now();
    try {
      const notes = summarizer.loadCaptureNotes();
      const summary = period === "week"
        ? summarizer.summarizeWeek(date, notes, { windowHours })
        : summarizer.summarizeDay(date, notes, { windowHours });
      await summarizer.attachDigests(summary, { useLlm: true, budgetMs: period === "week" ? 240000 : 120000 });
      const note = summarizer.writeSummaryNote(summary);
      summarizer.archiveSummary(summary, { note });
      scheduleIndexRefresh();
      log("info", "digests_upgraded", { period, date, total: summary.total, modes: summary.digest_modes, ms: Date.now() - startedAt });
    } catch (error) {
      log("error", "digest_upgrade_failed", { period, date, error: error.message });
    } finally {
      delete digestJobs[key];
    }
  })();
  digestJobs[key] = job;
  return job;
}

// Approve every still-pending candidate. Only the zero-input ops are ever
// generated (create_action / create_decision), so approval is a pure append of a
// candidate note into 80_Acoes / 00_Inbox — no canonical note is touched, and the
// user can still reject the resulting note by deleting it.
function autoApprovePending(reason) {
  const pending = compiler.loadPending().filter((r) => r.status === "pending" && r.op !== "link_source");
  if (!pending.length) return 0;
  let done = 0;
  const errors = [];
  for (const record of pending) {
    const out = compiler.approveCandidate(record.id);
    if (out.ok) done += 1;
    else errors.push(out.error);
  }
  if (done) {
    log("info", "auto_approved", { reason, approved: done, failed: errors.length });
    scheduleIndexRefresh();
  } else if (errors.length) {
    log("warn", "auto_approve_failed", { reason, failed: errors.length, first_error: errors[0] });
  }
  return done;
}

// Suggestions run in their own process: reading every note and waiting for the
// LLM must not hold up captures. The engine remembers how far it read each
// chat, so a run with nothing new costs one pass over the notes and no LLM call.
const SUGGESTION_INTERVAL_MS = 2 * 60 * 60000;
let suggestionRun = null;
function runSuggestionEngine() {
  if (suggestionRun || loadSettings().suggestions === false) return;
  let output = "";
  suggestionRun = require("child_process").spawn(process.execPath, [path.join(__dirname, "suggestion_engine.js"), "run"], {
    windowsHide: true, env: process.env, stdio: ["ignore", "pipe", "pipe"],
  });
  const child = suggestionRun;
  const limit = setTimeout(() => child.kill(), 15 * 60000);
  child.stdout.on("data", (chunk) => { output = (output + chunk).slice(-2000); });
  let errors = "";
  child.stderr.on("data", (chunk) => { errors = (errors + chunk).slice(-500); });
  child.on("error", (error) => { clearTimeout(limit); suggestionRun = null; log("error", "suggestions_failed", { error: error.message }); });
  child.on("close", (code) => {
    clearTimeout(limit);
    suggestionRun = null;
    let stats = null;
    try { stats = JSON.parse(output); } catch { /* it never finished */ }
    if (!stats || code) log("error", "suggestions_failed", { code, ...(stats || {}), error: errors.trim() || undefined });
    else if (stats.conversations) log("info", "suggestions_run", stats);
  });
}

// Review compilation. Off unless config.conversation_ingestion.compiler enables
// it. Candidates are appended to the review queue and — when auto_approve is on
// (the default) — accepted straight away, so a ChatGPT/Claude sync lands in the
// Vault without a manual click.
function maybeCompile(rawPayload, result) {
  const compilerCfg = runtime.config?.conversation_ingestion?.compiler || {};
  if (!(compilerCfg.enabled || compilerCfg.mode === "review")) return;
  try {
    const norm = writer.normalizePayload(rawPayload, { maxBytes: MAX_BODY_BYTES });
    if (!norm.ok) return;
    const topic = writer.inferTopic({ title: norm.payload.title, messages: norm.payload.messages });
    const records = compiler.compileCapture({
      payload: norm.payload,
      topic,
      sourceNoteRel: result.output_file,
      config: runtime.config,
    });
    const added = compiler.appendPending(records);
    if (added) log("info", "compiled_candidates", { conversation_id: result.conversation_id, candidates: added });
    if (added && loadSettings().auto_approve) autoApprovePending(`capture:${result.conversation_id}`);
  } catch (error) {
    log("error", "compile_failed", { error: error.message });
  }
}

async function drainQueue() {
  if (workerRunning) return;
  workerRunning = true;
  try {
    const claimPath = claimQueue();
    if (!claimPath) return;
    const queue = parseJsonl(claimPath);
    if (!queue.length) {
      try { fs.unlinkSync(claimPath); } catch { /* ignore */ }
      return;
    }
    const remaining = [];
    let wroteSomething = false;
    for (const item of queue) {
      try {
        const result = writer.ingestCapture(item.payload, { config: runtime.config, maxBytes: MAX_BODY_BYTES });
        runtime.counts[result.status] = (runtime.counts[result.status] || 0) + 1;
        runtime.lastResults.unshift({
          at: new Date().toISOString(),
          provider: result.provider,
          conversation_id: result.conversation_id,
          status: result.status,
          output_file: result.output_file,
          reason: result.reason,
        });
        runtime.lastResults = runtime.lastResults.slice(0, 30);
        log("info", "ingest_result", {
          provider: result.provider,
          conversation_id: result.conversation_id,
          status: result.status,
          output_file: result.output_file,
          redactions: result.redactions,
          reason: result.reason,
        });
        if (result.status === "imported_new" || result.status === "updated_existing") {
          wroteSomething = true;
          maybeCompile(item.payload, result);
        }
        if (result.status === "failed") {
          // Malformed payloads go to dead-letter rather than blocking the queue.
          deadLetter(item, result.reason);
        }
      } catch (error) {
        // Transient failure (e.g. Vault file locked by OneDrive/Obsidian): retry.
        const attempts = (item.attempts || 0) + 1;
        log("error", "ingest_exception", { error: error.message, attempts });
        if (attempts >= 5) {
          deadLetter(item, `exception_after_retries:${error.message}`);
        } else {
          remaining.push({ ...item, attempts });
        }
      }
    }
    // Items that need another attempt go back onto the live queue; the claimed
    // batch is then discarded. A crash before this point leaves PROCESSING_FILE,
    // which the next claimQueue() folds back in — nothing is lost.
    requeue(remaining);
    try { fs.unlinkSync(claimPath); } catch { /* ignore */ }
    if (wroteSomething) scheduleIndexRefresh();
    // If new items arrived while draining, process them too.
    if (readQueue().length) setImmediate(drainQueue);
  } finally {
    workerRunning = false;
  }
}

// ---------------------------------------------------------------------------
// HTTP helpers.
// ---------------------------------------------------------------------------

function setCors(req, res) {
  const origin = req.headers.origin;
  if (origin && ALLOWED_ORIGINS.has(origin)) {
    res.setHeader("Access-Control-Allow-Origin", origin);
    res.setHeader("Vary", "Origin");
    res.setHeader("Access-Control-Allow-Methods", "POST, GET, OPTIONS");
    res.setHeader("Access-Control-Allow-Headers", "Content-Type, Authorization, X-Even-Capture-Token");
    res.setHeader("Access-Control-Max-Age", "600");
    return true;
  }
  return false;
}

function sendJson(res, status, body) {
  const text = JSON.stringify(body);
  res.writeHead(status, { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(text) });
  res.end(text);
}

function readBody(req, limit = MAX_BODY_BYTES) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on("data", (chunk) => {
      size += chunk.length;
      if (size > limit) {
        reject(new Error("payload_too_large"));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    req.on("error", reject);
  });
}

function timingSafeEqual(a, b) {
  const bufA = Buffer.from(String(a || ""));
  const bufB = Buffer.from(String(b || ""));
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

// ---------------------------------------------------------------------------
// Request handler.
// ---------------------------------------------------------------------------

function createHandler(token) {
  return async function handler(req, res) {
    const corsOk = setCors(req, res);
    const url = new URL(req.url, "http://127.0.0.1");

    if (req.method === "OPTIONS") {
      res.writeHead(corsOk ? 204 : 403).end();
      return;
    }

    // Health check is open (localhost only) so the userscript can detect the server.
    if (req.method === "GET" && url.pathname === "/v1/capture/health") {
      sendJson(res, 200, { ok: true, service: "conversation-capture", startedAt: runtime.startedAt, auto_pair: autoPairEnabled() });
      return;
    }

    // Zero-touch pairing: hand the shared token to the userscript automatically,
    // but ONLY to a browser request from an allowed origin (chatgpt/claude). This
    // removes the manual copy-paste step on a personal machine. Disable with
    // config capture.auto_pair:false. The token only authorizes writing capture
    // drafts into the local Vault — no external/sensitive scope.
    if (req.method === "GET" && url.pathname === "/v1/capture/pair") {
      if (!autoPairEnabled()) return sendJson(res, 403, { ok: false, error: "pairing_disabled" });
      // The userscript pairs via GM_xmlhttpRequest, which is privileged and sends
      // NO Origin header — so only reject an Origin that is present AND not allowed
      // (that would be another website's page JS trying to steal the token).
      const origin = req.headers.origin;
      if (origin && !ALLOWED_ORIGINS.has(origin)) {
        log("warn", "pair_rejected_origin", { origin });
        return sendJson(res, 403, { ok: false, error: "forbidden_origin" });
      }
      return sendJson(res, 200, { ok: true, token });
    }

    if (req.method === "GET" && url.pathname === "/v1/capture/status") {
      if (!authOk(req, token)) return sendJson(res, 401, { ok: false, error: "unauthorized" });
      sendJson(res, 200, {
        ok: true,
        startedAt: runtime.startedAt,
        counts: runtime.counts,
        queue_depth: readQueue().length,
        recent: runtime.lastResults.slice(0, 15),
        conversations: readAllCaptureStates(), // persisted, survives restarts
        settings: loadSettings(),
        userscript: loadTelemetry().providers,
        digest_jobs: Object.keys(digestJobs),
        antigravity: runtime.antigravity,
        claude_code: runtime.claude_code,
        alerts: captureAlerts(url.searchParams.get("lang") || "pt"),
      });
      return;
    }

    // What stopped working in capture (also persisted for the cockpit health).
    if (req.method === "GET" && url.pathname === "/v1/capture/alerts") {
      if (!authOk(req, token)) return sendJson(res, 401, { ok: false, error: "unauthorized" });
      return sendJson(res, 200, { ok: true, alerts: captureAlerts(url.searchParams.get("lang") || "pt") });
    }

    // "Where did I already talk about X?" across every captured/imported chat.
    if (req.method === "GET" && url.pathname === "/v1/capture/search") {
      if (!authOk(req, token)) return sendJson(res, 401, { ok: false, error: "unauthorized" });
      const q = String(url.searchParams.get("q") || "").slice(0, 200);
      try {
        const out = await require("./conversation_search").search(q, { limit: 40 });
        return sendJson(res, out.ok ? 200 : 422, out);
      } catch (error) {
        log("error", "search_failed", { error: error.message });
        return sendJson(res, 500, { ok: false, error: error.message });
      }
    }

    // Compact answer for the userscript's status light: when this site last
    // synced / captured, and whether the open conversation is in the Vault.
    // Polled every minute per tab, so it must stay cheap (see readCaptureState).
    if (req.method === "GET" && url.pathname === "/v1/capture/pill") {
      if (!authOk(req, token)) return sendJson(res, 401, { ok: false, error: "unauthorized" });
      const provider = String(url.searchParams.get("provider") || "").toLowerCase();
      if (!writer.PROVIDERS[provider]) return sendJson(res, 422, { ok: false, error: "unknown_provider" });
      const conversationId = String(url.searchParams.get("conversation_id") || "");
      let conversation = null;
      if (conversationId) {
        const v = (readCaptureState(provider).conversations || {})[`${provider}:${conversationId}`];
        if (v) conversation = { title: v.title, message_count: v.message_count, last_synced_at: v.last_synced_at };
      }
      const t = loadTelemetry().providers[provider] || {};
      return sendJson(res, 200, {
        ok: true,
        queue_depth: readQueue().length,
        conversation,
        provider: {
          last_sweep_at: t.last_sweep_at || null,
          last_sweep_scanned: t.last_sweep_scanned ?? null,
          last_sweep_sent: t.last_sweep_sent ?? null,
          last_sweep_error: t.last_sweep_error || null,
          last_capture_at: t.last_capture_at || null,
        },
      });
    }

    // Serve the userscript at a *.user.js URL so Tampermonkey/Violentmonkey
    // auto-intercept it and show their install page — no Web Store step needed.
    if (req.method === "GET" && url.pathname === "/even-capture.user.js") {
      const file = path.join(__dirname, "conversation-capture", "even-capture.user.js");
      if (fs.existsSync(file)) {
        res.writeHead(200, { "content-type": "text/plain; charset=utf-8" });
        // The file says 127.0.0.1:4025; an install configured for another port
        // gets a script (endpoint + update URL) that points at this server.
        res.end(fs.readFileSync(file, "utf8").split(DEFAULT_SCRIPT_BASE).join(runtime.scriptBase || DEFAULT_SCRIPT_BASE));
      } else {
        res.writeHead(404).end("userscript not found");
      }
      return;
    }

    // Self-contained cockpit panel (served locally; the page then calls the JSON
    // routes below with the token the user pastes once).
    if (req.method === "GET" && url.pathname === "/v1/capture/dashboard") {
      const file = path.join(__dirname, "capture_dashboard.html");
      if (fs.existsSync(file)) {
        // Inject the token server-side so the local dashboard authenticates itself
        // without a manual paste (it can't auto-pair from its own 127.0.0.1 origin).
        let html = fs.readFileSync(file, "utf8").replace("__CAPTURE_TOKEN__", token || "");
        res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
        res.end(html);
      } else {
        res.writeHead(404).end("<h1>capture_dashboard.html not found</h1>");
      }
      return;
    }

    // Review queue: list pending candidate patches.
    if (req.method === "GET" && url.pathname === "/v1/capture/review") {
      if (!authOk(req, token)) return sendJson(res, 401, { ok: false, error: "unauthorized" });
      const all = compiler.loadPending().filter((r) => r.op !== "link_source"); // deprecated op
      const status = url.searchParams.get("status");
      const items = status ? all.filter((r) => r.status === status) : all;
      return sendJson(res, 200, { ok: true, count: items.length, items: items.slice(0, 200) });
    }

    // Review actions: approve (applies a safe op) or reject a candidate.
    if (req.method === "POST" && url.pathname === "/v1/capture/review") {
      if (!authOk(req, token)) return sendJson(res, 401, { ok: false, error: "unauthorized" });
      let body;
      try {
        body = JSON.parse(await readBody(req));
      } catch {
        return sendJson(res, 400, { ok: false, error: "invalid_json" });
      }
      const id = String(body.id || "");
      if (!id) return sendJson(res, 422, { ok: false, error: "missing_id" });
      let out;
      if (body.action === "approve") out = compiler.approveCandidate(id, { targetNote: body.target_note });
      else if (body.action === "reject") out = compiler.rejectCandidate(id);
      else return sendJson(res, 422, { ok: false, error: "unknown_action" });
      log("info", "review_action", { id, action: body.action, ok: out.ok, error: out.error });
      if (out.ok && body.action === "approve") scheduleIndexRefresh();
      return sendJson(res, out.ok ? 200 : 409, out);
    }

    // Approve (or reject) every pending candidate in one shot.
    if (req.method === "POST" && url.pathname === "/v1/capture/review/all") {
      if (!authOk(req, token)) return sendJson(res, 401, { ok: false, error: "unauthorized" });
      let body = {};
      try {
        body = JSON.parse(await readBody(req));
      } catch {
        /* empty body = approve all */
      }
      const action = body.action === "reject" ? "reject" : "approve";
      // Skip deprecated link_source candidates (they required a manual target and
      // are no longer generated); they must never make "approve all" half-fail.
      const pending = compiler.loadPending().filter((r) => r.status === "pending" && r.op !== "link_source");
      let done = 0;
      const errors = [];
      for (const r of pending) {
        const out = action === "approve" ? compiler.approveCandidate(r.id) : compiler.rejectCandidate(r.id);
        if (out.ok) done += 1;
        else errors.push({ id: r.id, error: out.error });
      }
      log("info", "review_action_all", { action, done, failed: errors.length });
      if (action === "approve" && done) scheduleIndexRefresh();
      return sendJson(res, 200, { ok: true, action, processed: done, failed: errors.length, errors: errors.slice(0, 10) });
    }

    // Daily / weekly digest by project -> topic. Generates the note and returns it.
    //
    // The response is always fast: the summary is built from the digest cache
    // (extractive for anything not yet summarized by the LLM) and returned right
    // away, while a background job upgrades the missing digests and rewrites the
    // note + archive. `pending_digests` tells the UI whether to poll again.
    if (req.method === "GET" && url.pathname === "/v1/capture/summary") {
      if (!authOk(req, token)) return sendJson(res, 401, { ok: false, error: "unauthorized" });
      const period = url.searchParams.get("period") === "week" ? "week" : "day";
      const date = url.searchParams.get("date") || summarizer.todayParis();
      // The date becomes part of the summary/archive filenames — reject anything
      // that is not a plain calendar day before it reaches the filesystem.
      if (!summarizer.isValidDate(date)) return sendJson(res, 422, { ok: false, error: "invalid_date" });
      const refresh = url.searchParams.get("refresh") === "1";
      const windowHours = Number(url.searchParams.get("window_hours")) || undefined;
      try {
        // A past day that was already archived is served exactly as it was
        // summarized — that is what makes the calendar a real history.
        if (!refresh && date !== summarizer.todayParis()) {
          const archived = summarizer.readArchive(date, period);
          if (archived) {
            return sendJson(res, 200, { ok: true, note: archived.note, summary: archived, source: "archive", pending_digests: 0 });
          }
        }
        const notes = summarizer.loadCaptureNotes();
        const summary = period === "week"
          ? summarizer.summarizeWeek(date, notes, { windowHours })
          : summarizer.summarizeDay(date, notes, { windowHours });
        // Cache-only pass: instant, never blocks the request on the network.
        await summarizer.attachDigests(summary, { useLlm: false });
        const note = summarizer.writeSummaryNote(summary);
        summarizer.archiveSummary(summary, { note });
        scheduleIndexRefresh();
        const settings = loadSettings();
        const pending = settings.llm_digests ? summarizer.pendingLlmDigests(summary) : 0;
        if (pending) scheduleDigestUpgrade(period, date, windowHours);
        return sendJson(res, 200, {
          ok: true,
          note,
          summary,
          source: "fresh",
          pending_digests: pending,
          digest_job: digestJobKey(period, date) in digestJobs,
        });
      } catch (error) {
        log("error", "summary_failed", { period, date, error: error.message });
        return sendJson(res, 500, { ok: false, error: error.message });
      }
    }

    // Calendar month view: per-day conversation counts + which days are archived.
    if (req.method === "GET" && url.pathname === "/v1/capture/calendar") {
      if (!authOk(req, token)) return sendJson(res, 401, { ok: false, error: "unauthorized" });
      const month = /^\d{4}-\d{2}$/.test(url.searchParams.get("month") || "")
        ? url.searchParams.get("month")
        : summarizer.todayParis().slice(0, 7);
      try {
        return sendJson(res, 200, { ok: true, ...summarizer.calendarMonth(month) });
      } catch (error) {
        log("error", "calendar_failed", { month, error: error.message });
        return sendJson(res, 500, { ok: false, error: error.message });
      }
    }

    // Cockpit settings: auto-approval of sync candidates + LLM digests.
    if (url.pathname === "/v1/capture/settings" && (req.method === "GET" || req.method === "POST")) {
      if (!authOk(req, token)) return sendJson(res, 401, { ok: false, error: "unauthorized" });
      if (req.method === "GET") return sendJson(res, 200, { ok: true, settings: loadSettings() });
      let body = {};
      try {
        body = JSON.parse(await readBody(req));
      } catch {
        return sendJson(res, 400, { ok: false, error: "invalid_json" });
      }
      const settings = saveSettings(body);
      log("info", "settings_updated", { auto_approve: settings.auto_approve, llm_digests: settings.llm_digests });
      // Turning auto-approval on clears whatever is already waiting.
      const approved = settings.auto_approve ? autoApprovePending("settings_toggle") : 0;
      return sendJson(res, 200, { ok: true, settings, approved });
    }

    // Userscript heartbeat / sweep report (Tampermonkey health).
    if (req.method === "POST" && url.pathname === "/v1/capture/telemetry") {
      if (!corsOk && req.headers.origin) return sendJson(res, 403, { ok: false, error: "forbidden_origin" });
      if (!authOk(req, token)) return sendJson(res, 401, { ok: false, error: "unauthorized" });
      let body = {};
      try {
        body = JSON.parse(await readBody(req, 20000));
      } catch {
        return sendJson(res, 400, { ok: false, error: "invalid_json" });
      }
      const entry = recordTelemetry(body);
      if (!entry) return sendJson(res, 422, { ok: false, error: "unknown_provider" });
      if (body.event === "sweep_error") log("warn", "userscript_sweep_error", { provider: body.provider, mode: body.mode, error: String(body.error || "").slice(0, 200) });
      return sendJson(res, 200, { ok: true });
    }

    if (req.method === "POST" && url.pathname === "/v1/capture") {
      if (!corsOk && req.headers.origin) {
        log("warn", "rejected_origin", { origin: req.headers.origin });
        return sendJson(res, 403, { ok: false, error: "forbidden_origin" });
      }
      if (!authOk(req, token)) {
        return sendJson(res, 401, { ok: false, error: "unauthorized" });
      }
      let bodyText;
      try {
        bodyText = await readBody(req);
      } catch (error) {
        return sendJson(res, 413, { ok: false, error: error.message });
      }
      let body;
      try {
        body = JSON.parse(bodyText);
      } catch {
        return sendJson(res, 400, { ok: false, error: "invalid_json" });
      }

      // Validate cheaply here so obviously-bad payloads never hit the queue,
      // but do NOT write the note synchronously — durability first, then ACK.
      const check = writer.normalizePayload(body, { maxBytes: MAX_BODY_BYTES });
      if (!check.ok) {
        log("warn", "rejected_payload", { error: check.error, provider: body && body.provider });
        return sendJson(res, 422, { ok: false, error: check.error });
      }
      const idempotencyKey = `${check.payload.provider}:${check.payload.conversation_id}`;
      try {
        enqueue({ payload: body, received_at: new Date().toISOString(), key: idempotencyKey });
      } catch (error) {
        log("error", "enqueue_failed", { error: error.message });
        return sendJson(res, 500, { ok: false, error: "enqueue_failed" });
      }
      // Fast ACK, then drain asynchronously.
      sendJson(res, 202, { ok: true, status: "queued", key: idempotencyKey, messages: check.payload.messages.length });
      setImmediate(drainQueue);
      return;
    }

    sendJson(res, 404, { ok: false, error: "not_found" });
  };
}

// Read every captured conversation from the on-disk per-provider state files so
// the dashboard reflects what is actually in the Vault, not just this process's
// in-memory session. Newest last-synced first.
// The ChatGPT state file is ~600 KB; re-parse it only when it actually changed.
const captureStateCache = {};
function readCaptureState(provider) {
  const file = writer.PROVIDERS[provider].state_file;
  try {
    const mtime = fs.statSync(file).mtimeMs;
    const hit = captureStateCache[provider];
    if (hit && hit.mtime === mtime) return hit.state;
    const state = JSON.parse(fs.readFileSync(file, "utf8"));
    captureStateCache[provider] = { mtime, state };
    return state;
  } catch {
    return {};
  }
}

const DEFAULT_SCRIPT_BASE = "http://127.0.0.1:4025";

function readAllCaptureStates() {
  const out = [];
  for (const [provider, cfg] of Object.entries(writer.PROVIDERS)) {
    try {
      if (!fs.existsSync(cfg.state_file)) continue;
      const state = JSON.parse(fs.readFileSync(cfg.state_file, "utf8"));
      for (const v of Object.values(state.conversations || {})) {
        out.push({
          provider,
          conversation_id: v.conversation_id,
          title: v.title,
          topic_project: v.topic_project,
          output_file: v.output_file,
          message_count: v.message_count,
          last_synced_at: v.last_synced_at,
          source_url: v.source_url,
        });
      }
    } catch {
      /* ignore a partially-written state file */
    }
  }
  return out.sort((a, b) => String(b.last_synced_at || "").localeCompare(String(a.last_synced_at || ""))).slice(0, 200);
}

// ---------------------------------------------------------------------------
// Capture alerts (capture_alerts.js decides; this gathers the inputs).
// ---------------------------------------------------------------------------

const ALERTS_FILE = process.env.EVEN_CAPTURE_ALERTS_FILE || path.join(VAULT_ROOT, "99_Config", "capture-review", "capture-alerts.json");
const USERSCRIPT_FILE = path.join(__dirname, "conversation-capture", "even-capture.user.js");
let servedScriptCache = { mtime: 0, version: null };

function servedScript() {
  try {
    const mtime = fs.statSync(USERSCRIPT_FILE).mtimeMs;
    if (mtime !== servedScriptCache.mtime) {
      const head = fs.readFileSync(USERSCRIPT_FILE, "utf8").slice(0, 4000);
      servedScriptCache = { mtime, version: (head.match(/@version\s+(\S+)/) || [])[1] || null };
    }
  } catch {
    /* no userscript: no version alert */
  }
  return servedScriptCache;
}

function newestSyncByProvider() {
  const out = {};
  for (const provider of Object.keys(writer.PROVIDERS)) {
    let newest = null;
    for (const v of Object.values(readCaptureState(provider).conversations || {})) {
      if (v && v.last_synced_at && (!newest || String(v.last_synced_at) > newest)) newest = String(v.last_synced_at);
    }
    out[provider] = newest;
  }
  return out;
}

function captureAlerts(lang = "pt") {
  const alertsLib = require("./capture_alerts");
  const integrations = runtime.config?.integrations || {};
  const script = servedScript();
  const raw = alertsLib.computeCaptureAlerts({
    telemetry: loadTelemetry().providers || {},
    newestSync: newestSyncByProvider(),
    pollers: runtime.config ? { antigravity: runtime.antigravity, claude_code: runtime.claude_code } : {},
    queueDepth: readQueue().length,
    servedVersion: script.version,
    servedSinceMs: script.mtime,
    userscriptProviders: ["chatgpt", "claude"].filter((p) => integrations[p]?.enabled !== false),
    startedAtMs: Date.parse(runtime.startedAt) || 0,
  });
  return raw.map((a) => alertsLib.describe(a, lang));
}

// The cockpit (provider :4011) has no capture token; it reads this file.
function writeAlertsFile() {
  try {
    const alerts = captureAlerts("en");
    fs.mkdirSync(path.dirname(ALERTS_FILE), { recursive: true });
    const tmp = `${ALERTS_FILE}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify({ generated_at: new Date().toISOString(), alerts, alerts_pt: captureAlerts("pt") }, null, 2));
    fs.renameSync(tmp, ALERTS_FILE);
  } catch (error) {
    log("warn", "alerts_write_failed", { error: error.message });
  }
}

function autoPairEnabled() {
  const v = runtime.config?.conversation_ingestion?.capture?.auto_pair;
  return v !== false; // default on
}

function authOk(req, token) {
  if (!token) return false;
  const header = req.headers.authorization || "";
  const bearer = header.startsWith("Bearer ") ? header.slice(7).trim() : "";
  const custom = (req.headers["x-even-capture-token"] || "").trim();
  return timingSafeEqual(bearer, token) || timingSafeEqual(custom, token);
}

// ---------------------------------------------------------------------------
// Bootstrap.
// ---------------------------------------------------------------------------

function start() {
  const { config, source } = loadConfig();
  runtime.config = config;
  const ingestion = config.conversation_ingestion || {};
  if (ingestion.enabled === false) {
    log("warn", "capture_disabled_by_config", { source });
  }
  const host = ingestion.capture?.host || "127.0.0.1";
  const port = Number(ingestion.capture?.port) || 4025;
  runtime.scriptBase = `http://${host === "localhost" ? "localhost" : "127.0.0.1"}:${port}`;

  let token = loadToken(config);
  if (!token) {
    token = ensureToken();
    log("info", "generated_capture_token", { note: "saved to the Even Brain SecretStore" });
  }

  const server = http.createServer(createHandler(token));
  server.listen(port, host, () => {
    log("info", "capture_server_listening", { host, port, config_source: source, providers: Object.keys(writer.PROVIDERS) });
    console.log(`\nEven Brain conversation capture listening on http://${host}:${port}`);
    console.log(`  health : GET  http://${host}:${port}/v1/capture/health`);
    console.log(`  capture: POST http://${host}:${port}/v1/capture  (Bearer token required)`);
    console.log("  token  : Even Brain SecretStore (value not printed)\n");
  });
  server.on("error", (error) => {
    log("error", "server_error", { error: error.message });
    if (error.code === "EADDRINUSE") {
      console.error(`Port ${port} already in use. Is the capture server already running?`);
      process.exit(1);
    }
  });

  // Materialize the settings file so the current values are visible on disk
  // instead of living only as in-code defaults.
  let settings;
  try {
    settings = fs.existsSync(SETTINGS_FILE) ? loadSettings() : saveSettings({});
  } catch (error) {
    settings = loadSettings();
    log("warn", "settings_write_failed", { error: error.message });
  }
  log("info", "capture_settings", { auto_approve: settings.auto_approve, llm_digests: settings.llm_digests });

  // Recover any queued-but-undrained items from a previous run on startup.
  setImmediate(drainQueue);
  // Clear whatever piled up in the review queue while the server was down.
  if (settings.auto_approve) setImmediate(() => autoApprovePending("startup"));
  // Safety net: periodically drain in case a payload was enqueued during a crash.
  const sweep = setInterval(drainQueue, 15000);
  if (sweep.unref) sweep.unref();

  const firstSuggestions = setTimeout(runSuggestionEngine, 2 * 60000);
  if (firstSuggestions.unref) firstSuggestions.unref();
  const suggestionTimer = setInterval(runSuggestionEngine, SUGGESTION_INTERVAL_MS);
  if (suggestionTimer.unref) suggestionTimer.unref();

  // Antigravity local sync: on unless conversation_ingestion.antigravity.enabled
  // is false; idles quietly when Antigravity is not installed.
  const agyCfg = ingestion.antigravity || {};
  if (agyCfg.enabled !== false && fs.existsSync(require("./antigravity_capture").antigravityDir())) {
    runtime.antigravity.enabled = true;
    const everyMs = Math.max(1, Number(agyCfg.interval_minutes) || 5) * 60000;
    const first = setTimeout(syncAntigravity, 20000);
    if (first.unref) first.unref();
    const agyTimer = setInterval(syncAntigravity, everyMs);
    if (agyTimer.unref) agyTimer.unref();
  }

  // Claude Code local sync: on unless conversation_ingestion.claude_code.enabled
  // is false; idles when there is no ~/.claude/projects. The first run imports
  // the last `since_days` (default 60) of sessions.
  const ccCfg = ingestion.claude_code || {};
  if (ccCfg.enabled !== false && fs.existsSync(require("./claude_code_capture").projectsDir())) {
    runtime.claude_code.enabled = true;
    if (Number(ccCfg.since_days) > 0) runtime.claude_code.since_days = Number(ccCfg.since_days);
    const everyMs = Math.max(1, Number(ccCfg.interval_minutes) || 5) * 60000;
    const first = setTimeout(syncClaudeCode, 30000);
    if (first.unref) first.unref();
    const ccTimer = setInterval(syncClaudeCode, everyMs);
    if (ccTimer.unref) ccTimer.unref();
  }
  runtime.antigravity.interval_ms = Math.max(1, Number(agyCfg.interval_minutes) || 5) * 60000;
  runtime.claude_code.interval_ms = Math.max(1, Number(ccCfg.interval_minutes) || 5) * 60000;

  // Alerts for the cockpit, refreshed every 2 minutes.
  const firstAlerts = setTimeout(writeAlertsFile, 45000);
  if (firstAlerts.unref) firstAlerts.unref();
  const alertsTimer = setInterval(writeAlertsFile, 2 * 60000);
  if (alertsTimer.unref) alertsTimer.unref();

  return server;
}

if (require.main === module) {
  // It has died twice leaving nothing in this log: write the reason before
  // exiting. Started from a Startup-folder window whose output went to nul, a
  // closed stdout must not be what kills it either.
  for (const stream of [process.stdout, process.stderr]) stream.on("error", () => {});
  process.on("uncaughtException", (error) => {
    log("error", "capture_server_crashed", { error: error.message, stack: String(error.stack || "").slice(0, 2000) });
    process.exit(1);
  });
  process.on("unhandledRejection", (reason) => {
    log("error", "capture_unhandled_rejection", { error: reason instanceof Error ? reason.message : String(reason) });
  });
  for (const signal of ["SIGINT", "SIGTERM", "SIGBREAK", "SIGHUP"]) {
    process.on(signal, () => {
      log("warn", "capture_server_stopping", { signal });
      process.exit(0);
    });
  }
  start();
}

module.exports = {
  start,
  createHandler,
  loadConfig,
  loadToken,
  drainQueue,
  readQueue,
  loadSettings,
  saveSettings,
  loadTelemetry,
  recordTelemetry,
  autoApprovePending,
  syncAntigravity,
  syncClaudeCode,
  captureAlerts,
  writeAlertsFile,
  ALLOWED_ORIGINS,
  DEFAULT_SETTINGS,
  runtime,
};

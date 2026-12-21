/**
 * conversation_capture_compiler.js
 *
 * REVIEW-ONLY knowledge compiler for captured conversations.
 *
 * It turns the auto-extracted candidates in a raw capture note into reviewable
 * "patch" records. It NEVER writes to canonical or manual notes on its own. The
 * only mutations it performs are on EXPLICIT user approval, and even then only
 * safe, reversible operations:
 *
 *   - create_action  -> a new candidate note in 80_Acoes (existing Actions model,
 *                        no Todoist/Jira sync — that stays manual per the SOP)
 *   - create_decision-> a new decision-candidate note in 00_Inbox
 *   - link_source    -> a backlink to the capture note appended INSIDE a bounded
 *                        managed section of a target note (content outside it is
 *                        never touched)
 *
 * Everything else (LLM classification, conflict/supersession into canonical notes)
 * is intentionally out of scope here — surfaced for a human, never auto-applied.
 */

const fs = require("fs");
const path = require("path");
const crypto = require("crypto");

const VAULT_ROOT = require("./runtime_paths").vaultRoot();
const REVIEW_DIR = path.join(VAULT_ROOT, "99_Config", "capture-review");
// Env-overridable, like the server's queue and log, so a test run never approves
// candidates into (or reads a backlog from) the real Vault.
const PENDING_FILE = process.env.EVEN_CAPTURE_PENDING_FILE || path.join(REVIEW_DIR, "pending.jsonl");
const ACTIONS_DIR = process.env.EVEN_CAPTURE_ACTIONS_DIR || path.join(VAULT_ROOT, "80_Acoes");
const INBOX_DIR = process.env.EVEN_CAPTURE_INBOX_DIR || path.join(VAULT_ROOT, "00_Inbox");

const MANAGED_START = "<!-- EVEN_BRAIN_AUTO_START:capturas -->";
const MANAGED_END = "<!-- EVEN_BRAIN_AUTO_END:capturas -->";

function sha256(text) {
  return crypto.createHash("sha256").update(text).digest("hex");
}

function atomicWrite(file, text) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const temp = `${file}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(temp, text, "utf8");
  fs.renameSync(temp, file);
}

function slugify(value, max = 72) {
  return (
    String(value || "item")
      .normalize("NFKD")
      .replace(/[̀-ͯ]/g, "")
      .replace(/[^A-Za-z0-9._-]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, max) || "item"
  );
}

function yamlString(value) {
  return `"${String(value == null ? "" : value).replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;
}

// ---------------------------------------------------------------------------
// Extraction -> candidate patch records (pure).
// ---------------------------------------------------------------------------

// Reuse the same regex families the writer/importer use, but only surface items
// that look genuinely actionable/committed — casual "maybe" phrasing is dropped.
const ACTION_RE = /\b(todo|acao|ação|proximo passo|próximo passo|follow[- ]?up|preciso|precisamos|tenho que|temos que|vou enviar|vou marcar|implementar|resolver|comprar|agendar)\b/i;
const DECISION_RE = /\b(decidi|decidimos|decidido|ficou definido|vamos usar|escolhi|escolhemos|optamos por|decision|decided|we will use)\b/i;
const HEDGE_RE = /\b(talvez|maybe|acho que|poderia|might|perhaps|se der|quem sabe)\b/i;

function sentences(text) {
  return String(text || "").replace(/\s+/g, " ").split(/(?<=[.!?])\s+/);
}

/**
 * @returns {Array} candidate patch records (status: pending)
 */
function compileCapture({ payload, topic, sourceNoteRel, config, now }) {
  const nowIso = new Date(now || Date.now()).toISOString();
  const compilerCfg = (config && config.conversation_ingestion && config.conversation_ingestion.compiler) || {};
  const records = [];
  const seen = new Set();

  const push = (op, text, extra = {}) => {
    const norm = text.replace(/\s+/g, " ").trim();
    if (norm.length < 16) return;
    const dedupeKey = `${op}:${norm.toLowerCase().slice(0, 120)}`;
    if (seen.has(dedupeKey)) return;
    seen.add(dedupeKey);
    records.push({
      id: `cap-${sha256(`${payload.provider}:${payload.conversation_id}:${dedupeKey}`).slice(0, 16)}`,
      op,
      provider: payload.provider,
      conversation_id: payload.conversation_id,
      source_note: sourceNoteRel,
      topic_project: topic.topic_project,
      text: norm.slice(0, 400),
      confidence: extra.confidence != null ? extra.confidence : 0.5,
      reason: extra.reason || "",
      status: "pending",
      created_at: nowIso,
      resolved_at: null,
      result: null,
    });
  };

  // Only mine USER messages for actions/decisions — an assistant *suggestion* is
  // not the user's commitment (source-reliability rule). Users can still approve.
  const userMessages = payload.messages.filter((m) => m.role === "user");
  for (const m of userMessages) {
    for (const s of sentences(m.text)) {
      if (HEDGE_RE.test(s)) continue;
      // Off by default since 2026-12-19: a keyword match ("preciso", "resolver")
      // filled the action list with sentences nobody meant as tasks. What to do
      // next is now proposed by suggestion_engine.js and decided by the user.
      if (ACTION_RE.test(s)) {
        if (compilerCfg.extract_actions === true) push("create_action", s, { confidence: 0.6, reason: "user action phrasing" });
      } else if (DECISION_RE.test(s)) push("create_decision", s, { confidence: 0.6, reason: "user decision phrasing" });
    }
  }

  // NOTE: we intentionally do NOT auto-propose a "link_source" candidate. It was
  // the only op that required the user to type a target note on approval, which
  // defeats the one-click approve/reject flow. The raw note already carries full
  // provenance (source_url + [[backlink]] from any approved action/decision), so
  // a manual backlink target is unnecessary here. Only zero-input candidates
  // (create_action, create_decision) are surfaced.

  const limit = Number(compilerCfg.max_candidates_per_conversation) || 20;
  return records.slice(0, limit);
}

// ---------------------------------------------------------------------------
// Pending review queue (append-only JSONL, deduped by record id).
// ---------------------------------------------------------------------------

function loadPending(file = PENDING_FILE) {
  if (!fs.existsSync(file)) return [];
  return fs
    .readFileSync(file, "utf8")
    .split("\n")
    .map((l) => l.trim())
    .filter(Boolean)
    .map((l) => {
      try {
        return JSON.parse(l);
      } catch {
        return null;
      }
    })
    .filter(Boolean);
}

function savePending(records, file = PENDING_FILE) {
  atomicWrite(file, records.map((r) => JSON.stringify(r)).join("\n") + (records.length ? "\n" : ""));
}

function appendPending(newRecords, file = PENDING_FILE) {
  const existing = loadPending(file);
  const byId = new Map(existing.map((r) => [r.id, r]));
  let added = 0;
  for (const r of newRecords) {
    if (!byId.has(r.id)) {
      byId.set(r.id, r);
      added += 1;
    }
  }
  savePending([...byId.values()], file);
  return added;
}

function updatePending(id, patch, file = PENDING_FILE) {
  const records = loadPending(file);
  const idx = records.findIndex((r) => r.id === id);
  if (idx < 0) return null;
  records[idx] = { ...records[idx], ...patch };
  savePending(records, file);
  return records[idx];
}

// ---------------------------------------------------------------------------
// Safe apply operations (only on explicit approval).
// ---------------------------------------------------------------------------

function createActionNote(record, opts = {}) {
  const actionsDir = opts.actionsDir || ACTIONS_DIR;
  const date = new Date(opts.now || Date.now());
  const dateStr = date.toISOString().slice(0, 10);
  const name = `${dateStr}-cap-${slugify(record.text, 48).toLowerCase()}.md`;
  const abs = path.join(actionsDir, name);
  const rel = path.relative(VAULT_ROOT, abs).replace(/\\/g, "/");
  const body = [
    "---",
    `id: cap-act-${sha256(record.id).slice(0, 12)}`,
    `title: ${yamlString(record.text.slice(0, 120))}`,
    `description: ${yamlString(`Origem: [[${path.basename(record.source_note, ".md")}]]`)}`,
    "type: action",
    "status: open",
    `project: ${yamlString(record.topic_project)}`,
    "priority: P3",
    'due: ""',
    "source: capture",
    `source_conversation: ${yamlString(record.source_note)}`,
    `provider: ${record.provider}`,
    `conversation_id: ${yamlString(record.conversation_id)}`,
    `confidence: ${record.confidence}`,
    "reviewed: false",
    "status_note: candidate",
    `created_at: ${yamlString(date.toISOString())}`,
    "---",
    "",
    `# ${record.text.slice(0, 120)}`,
    "",
    `> Ação candidata extraída de uma conversa capturada. Revisar antes de sincronizar com Todoist/Jira.`,
    "",
    `- Fonte: [[${path.basename(record.source_note, ".md")}]]`,
    `- Provider: ${record.provider}`,
    "",
  ].join("\n");
  atomicWrite(abs, body);
  return { created: rel };
}

function createDecisionNote(record, opts = {}) {
  const inboxDir = opts.inboxDir || INBOX_DIR;
  const date = new Date(opts.now || Date.now());
  const dateStr = date.toISOString().slice(0, 10);
  const name = `${dateStr}-decisao-candidata-${slugify(record.text, 40).toLowerCase()}.md`;
  const abs = path.join(inboxDir, name);
  const rel = path.relative(VAULT_ROOT, abs).replace(/\\/g, "/");
  const body = [
    "---",
    `title: ${yamlString(record.text.slice(0, 120))}`,
    "type: decision-candidate",
    `project: ${yamlString(record.topic_project)}`,
    `source: capture`,
    `source_conversation: ${yamlString(record.source_note)}`,
    `provider: ${record.provider}`,
    `conversation_id: ${yamlString(record.conversation_id)}`,
    `confidence: ${record.confidence}`,
    "reviewed: false",
    "status: rascunho",
    `created_at: ${yamlString(date.toISOString())}`,
    "---",
    "",
    `# Decisão candidata`,
    "",
    `> Extraída de uma conversa capturada. Confirmar e promover para a Decision Memory se for uma decisão real.`,
    "",
    `- Enunciado: ${record.text}`,
    `- Fonte: [[${path.basename(record.source_note, ".md")}]]`,
    "",
  ].join("\n");
  atomicWrite(abs, body);
  return { created: rel };
}

/**
 * Append a backlink to the capture note INSIDE a bounded managed section of an
 * existing target note. Content outside the managed markers is never touched. If
 * the section does not exist it is created at end-of-file.
 */
function linkSourceIntoNote(record, opts = {}) {
  const targetRel = opts.targetNote || record.target_note;
  if (!targetRel) throw new Error("link_source requires a target_note");
  const targetAbs = path.join(VAULT_ROOT, targetRel);
  // Guard: target must be an existing markdown file inside the vault.
  const resolved = path.resolve(targetAbs);
  if (!resolved.startsWith(path.resolve(VAULT_ROOT) + path.sep) || !resolved.endsWith(".md")) {
    throw new Error("invalid target_note");
  }
  if (!fs.existsSync(targetAbs)) throw new Error("target_note not found");

  const sourceBase = path.basename(record.source_note, ".md");
  const dateStr = new Date(opts.now || Date.now()).toISOString().slice(0, 10);
  const bullet = `- ${dateStr} — [[${sourceBase}]] (${record.provider})`;

  let content = fs.readFileSync(targetAbs, "utf8");
  const startIdx = content.indexOf(MANAGED_START);
  const endIdx = content.indexOf(MANAGED_END);
  if (startIdx >= 0 && endIdx > startIdx) {
    const inner = content.slice(startIdx + MANAGED_START.length, endIdx);
    if (inner.includes(`[[${sourceBase}]]`)) return { linked: targetRel, already: true }; // idempotent
    const updatedInner = `${inner.replace(/\s+$/, "")}\n${bullet}\n`;
    content = content.slice(0, startIdx + MANAGED_START.length) + updatedInner + content.slice(endIdx);
  } else {
    if (content.includes(`[[${sourceBase}]]`)) return { linked: targetRel, already: true };
    const block = `\n\n## Conversas capturadas\n\n${MANAGED_START}\n${bullet}\n${MANAGED_END}\n`;
    content = content.replace(/\s+$/, "") + block;
  }
  atomicWrite(targetAbs, content);
  return { linked: targetRel };
}

function approveCandidate(id, opts = {}) {
  const file = opts.pendingFile || PENDING_FILE;
  const records = loadPending(file);
  const record = records.find((r) => r.id === id);
  if (!record) return { ok: false, error: "not_found" };
  if (record.status !== "pending") return { ok: false, error: `already_${record.status}` };

  let result;
  try {
    if (record.op === "create_action") result = createActionNote(record, opts);
    else if (record.op === "create_decision") result = createDecisionNote(record, opts);
    else if (record.op === "link_source") result = linkSourceIntoNote(record, opts);
    else return { ok: false, error: "unsupported_op" };
  } catch (error) {
    return { ok: false, error: error.message };
  }
  const updated = updatePending(id, { status: "approved", resolved_at: new Date(opts.now || Date.now()).toISOString(), result }, file);
  return { ok: true, record: updated, result };
}

function rejectCandidate(id, opts = {}) {
  const file = opts.pendingFile || PENDING_FILE;
  const updated = updatePending(id, { status: "rejected", resolved_at: new Date(opts.now || Date.now()).toISOString() }, file);
  return updated ? { ok: true, record: updated } : { ok: false, error: "not_found" };
}

module.exports = {
  VAULT_ROOT,
  REVIEW_DIR,
  PENDING_FILE,
  compileCapture,
  loadPending,
  appendPending,
  updatePending,
  approveCandidate,
  rejectCandidate,
  createActionNote,
  linkSourceIntoNote,
};

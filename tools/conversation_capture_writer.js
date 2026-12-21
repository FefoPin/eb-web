/**
 * conversation_capture_writer.js
 *
 * Pure, testable core of the live ChatGPT/Claude capture pipeline.
 *
 * It turns a normalized capture payload (from the browser userscript, relayed by
 * conversation_capture_server.js) into a raw "conversa_processada" staging note
 * inside the EXISTING Vault structure, reusing the exact frontmatter and section
 * conventions produced by tools/import_chatgpt_export.js. It is deliberately
 * conservative:
 *
 *   - Identity is provider + conversation_id (never the title).
 *   - Notes are staging drafts (reviewed:false, status:rascunho, knowledge_status:raw,
 *     management_mode:source_only). It never touches canonical or manual notes.
 *   - Writes are idempotent and incremental: an unchanged conversation is a no-op,
 *     a grown conversation only rewrites the same note, a duplicate never forks.
 *   - A configurable date cutoff skips conversations that predate the initial scope.
 *   - High-confidence secrets are redacted before anything is persisted.
 *
 * No network, no LLM, no side effects beyond the Vault files it is asked to write.
 * The server layer adds transport, auth, queueing and index invalidation.
 */

const fs = require("fs");
const os = require("os");
const path = require("path");
const crypto = require("crypto");
const { buildTranscript: budgetedTranscript } = require("./transcript_budget");

const VAULT_ROOT = require("./runtime_paths").vaultRoot();

// Per-provider storage that reuses the folders the export importer already created.
// ChatGPT uses `.../processed`, Claude uses `.../Processados` (existing conventions).
// Since 2026-10-03 a capture that carries the site's own project is filed under
// `<base_dir>/<project name>/` — the same names the user sees in ChatGPT's and
// Claude's sidebars ("Primary 2026", "FEFO"…) — and `<base_dir>/Sem projeto/`
// outside a project. `out_dir` stays the home of notes captured before that.
const NO_PROJECT_FOLDER = "Sem projeto";
const PROVIDERS = {
  chatgpt: {
    label: "ChatGPT",
    source_label: "ChatGPT capture",
    base_dir: path.join(VAULT_ROOT, "90_Imports", "ChatGPT"),
    out_dir: path.join(VAULT_ROOT, "90_Imports", "ChatGPT", "processed"),
    state_file: path.join(VAULT_ROOT, "90_Imports", "ChatGPT", "chatgpt-capture-state.json"),
    tag: "chatgpt",
  },
  claude: {
    label: "Claude",
    source_label: "Claude capture",
    base_dir: path.join(VAULT_ROOT, "90_Imports", "Claude"),
    out_dir: path.join(VAULT_ROOT, "90_Imports", "Claude", "Processados"),
    state_file: path.join(VAULT_ROOT, "90_Imports", "Claude", "claude-capture-state.json"),
    tag: "claude",
  },
  // Google Antigravity (desktop agent). Not a browser capture: the capture
  // server reads Antigravity's local index (tools/antigravity_capture.js) and
  // files each conversation under its workspace folder name.
  antigravity: {
    label: "Antigravity",
    source_label: "Antigravity local capture",
    base_dir: path.join(VAULT_ROOT, "90_Imports", "Antigravity"),
    out_dir: path.join(VAULT_ROOT, "90_Imports", "Antigravity", NO_PROJECT_FOLDER),
    state_file: path.join(VAULT_ROOT, "90_Imports", "Antigravity", "antigravity-capture-state.json"),
    tag: "antigravity",
  },
  // Claude Code sessions (CLI, desktop app Code tab, IDE). Read from the local
  // session transcripts by tools/claude_code_capture.js, filed by the folder the
  // session worked in.
  claude_code: {
    label: "Claude Code",
    source_label: "Claude Code local capture",
    base_dir: path.join(VAULT_ROOT, "90_Imports", "ClaudeCode"),
    out_dir: path.join(VAULT_ROOT, "90_Imports", "ClaudeCode", NO_PROJECT_FOLDER),
    state_file: path.join(VAULT_ROOT, "90_Imports", "ClaudeCode", "claude-code-capture-state.json"),
    tag: "claude-code",
  },
};

// The note IS the record the sumexamples are built from. 12 000 characters cut
// long conversations off in the note itself, so later questions and answers
// never reached a digest. The browser payload is capped at 3 MB anyway.
const MAX_TRANSCRIPT_CHARS = 400000;

// A sidebar project name as a Windows/macOS-safe folder name. Never empty.
function projectFolderName(name) {
  const clean = String(name || "")
    .replace(/[<>:"/\\|?*\u0000-\u001f]+/g, "-")
    .replace(/\s+/g, " ")
    .trim()
    .replace(/[. ]+$/g, "")
    .slice(0, 80)
    .trim();
  if (!clean) return NO_PROJECT_FOLDER;
  // Windows also refuses "CON.txt", "aux.md"…: the part before the first dot counts.
  if (/^(con|prn|aux|nul|com\d|lpt\d)$/i.test(clean.split(".")[0])) return `${clean}-`;
  return clean;
}

/**
 * Every capture note of a provider, wherever it is filed (legacy `processed/`
 * or `Processados/`, or a project folder): Map basename -> vault-relative path.
 * File names carry the conversation id, so the basename is unique.
 */
const NON_NOTE_DIRS = new Set(["Raw", "notebooklm_packs", "Archive"]);
function captureNoteIndex(provider) {
  const cfg = PROVIDERS[provider];
  const out = new Map();
  if (!cfg || !fs.existsSync(cfg.base_dir)) return out;
  const walk = (dir, depth) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (depth < 2 && !NON_NOTE_DIRS.has(entry.name)) walk(full, depth + 1);
      } else if (depth > 0 && entry.isFile() && entry.name.endsWith(".md") && entry.name !== "README.md") {
        out.set(entry.name, path.relative(VAULT_ROOT, full).replace(/\\/g, "/"));
      }
    }
  };
  walk(cfg.base_dir, 0);
  return out;
}

// Windows and macOS folders are case-insensitive: "Alpha/x.md" and "ALPHA/x.md"
// are ONE file, and unlinking the "old" one would delete the note just written.
function sameFile(a, b) {
  const ra = path.resolve(a);
  const rb = path.resolve(b);
  if (ra === rb) return true;
  if ((process.platform === "win32" || process.platform === "darwin") && ra.toLowerCase() === rb.toLowerCase()) return true;
  try {
    const sa = fs.statSync(ra);
    const sb = fs.statSync(rb);
    return sa.ino !== 0 && sa.ino === sb.ino && sa.dev === sb.dev;
  } catch {
    return false;
  }
}

function isInside(parent, child) {
  const rel = path.relative(path.resolve(parent), path.resolve(child));
  // A ".." SEGMENT escapes; a folder merely named "..-x" does not.
  return rel === "" || (rel !== ".." && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel));
}

// ---------------------------------------------------------------------------
// Small helpers (kept local so the working export importer is never modified).
// ---------------------------------------------------------------------------

function slugify(value, max = 92) {
  return (
    String(value || "conversation")
      .normalize("NFKD")
      .replace(/[̀-ͯ]/g, "")
      .replace(/[^A-Za-z0-9._-]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, max) || "conversation"
  );
}

function yamlString(value) {
  return `"${String(value == null ? "" : value).replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;
}

function sha256(text) {
  return crypto.createHash("sha256").update(text).digest("hex");
}

function atomicWrite(file, text) {
  // tmp + rename in the same directory is atomic on NTFS and survives OneDrive
  // sync races far better than an in-place rewrite.
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const temp = `${file}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(temp, text, "utf8");
  fs.renameSync(temp, file);
}

// ---------------------------------------------------------------------------
// Secret redaction. The raw note is a faithful archive, but committing a live
// API key or private-key block into an OneDrive-synced Vault is unacceptable, so
// only very high-confidence credential shapes are masked. Logs use the same pass.
// ---------------------------------------------------------------------------

const SECRET_PATTERNS = [
  /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g,
  /\bsk-[A-Za-z0-9_-]{20,}\b/g, // OpenAI-style
  /\bsk-ant-[A-Za-z0-9_-]{20,}\b/g, // Anthropic-style
  /\bAKIA[0-9A-Z]{16}\b/g, // AWS access key id
  /\bghp_[A-Za-z0-9]{36}\b/g, // GitHub PAT
  /\bxox[baprs]-[A-Za-z0-9-]{10,}\b/g, // Slack token
  /\bAIza[0-9A-Za-z_-]{35}\b/g, // Google API key
  /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/g, // JWT
  /\bBearer\s+[A-Za-z0-9._~+/=-]{20,}\b/gi,
];

function redactSecrets(text) {
  if (!text) return { text: text || "", redacted: 0 };
  let redacted = 0;
  let out = String(text);
  for (const pattern of SECRET_PATTERNS) {
    out = out.replace(pattern, () => {
      redacted += 1;
      return "[REDACTED_SECRET]";
    });
  }
  return { text: out, redacted };
}

// ---------------------------------------------------------------------------
// Topic / language inference. Reuse the export importer's classifier so captured
// notes land in the same topic_project buckets. Fall back to a local copy if the
// importer's shape ever changes, so capture never hard-depends on it.
// ---------------------------------------------------------------------------

let importer = {};
try {
  importer = require("./import_chatgpt_export");
} catch {
  importer = {};
}

const LOCAL_TOPIC_RULES = [
  ["Checkout", "trabalho", ["checkout", "3ds", "payment", "pay by link", "wallet", "pci", "cybersource", "examplerisk", "voucher"]],
  ["Atlas", "trabalho", ["atlas", "fx box", "atlas", "forex", "dcc", "merchant rate"]],
  ["Even G2", "projetos", ["even g2", "hey even", "notebooklm", "obsidian", "vault", "segundo cerebro", "knowledge vault", "even brain"]],
  ["Carreira", "pessoal", ["cv", "resume", "linkedin", "vaga", "entrevista", "job", "career", "business analyst"]],
  ["Treinos", "pessoal", ["treino", "workout", "academia", "musculacao", "nutricao"]],
  ["Administrativo", "pessoal", ["urssaf", "impot", "imposto", "caf", "klanik", "siret", "aluguel", "loyer", "creche"]],
  ["Familia", "pessoal", ["primary", "primary user", "secondary", "family", "familia", "bebe"]],
];

function normalizeForMatch(text) {
  return String(text || "")
    .normalize("NFD")
    .replace(/[̀-ͯ]/g, "")
    .toLowerCase();
}

function inferTopic(convoLike) {
  if (typeof importer.inferTopic === "function") {
    try {
      return importer.inferTopic(convoLike);
    } catch {
      /* fall through to local */
    }
  }
  const sample = normalizeForMatch(
    [convoLike.title, ...convoLike.messages.slice(0, 8).map((m) => (m.text || "").slice(0, 1200))].join("\n")
  );
  for (const [topic, domain, terms] of LOCAL_TOPIC_RULES) {
    if (terms.some((term) => sample.includes(normalizeForMatch(term)))) {
      return { topic_project: topic, domain };
    }
  }
  return { topic_project: "ChatGPT Import", domain: "pessoal" };
}

function guessLanguage(convoLike) {
  if (typeof importer.guessLanguage === "function") {
    try {
      return importer.guessLanguage(convoLike);
    } catch {
      /* fall through */
    }
  }
  const text = [convoLike.title, ...convoLike.messages.slice(0, 4).map((m) => (m.text || "").slice(0, 800))].join(" ");
  if (/[ãõçéáíóúâêôà]/i.test(text)) return "pt";
  if (/\b(the|and|with|from|for|meeting|job|payment|please)\b/i.test(text)) return "en";
  if (/\b(le|la|les|avec|pour|bonjour|merci|france)\b/i.test(text)) return "fr";
  return "unknown";
}

// ---------------------------------------------------------------------------
// Candidate knowledge extraction (regex, no LLM) — same categories the export
// importer surfaces. This is the "candidate" layer; promotion stays manual.
// ---------------------------------------------------------------------------

function candidateLines(messages, expression, max = 8) {
  const found = [];
  for (let i = 0; i < messages.length; i += 1) {
    const sentences = (messages[i].text || "").replace(/\s+/g, " ").split(/(?<=[.!?])\s+/);
    for (const sentence of sentences) {
      expression.lastIndex = 0;
      if (expression.test(sentence) && sentence.length >= 16) {
        found.push(`[msg ${i + 1}] ${sentence.slice(0, 500)}`);
        if (found.length >= max) return found;
      }
    }
  }
  return found;
}

// When each message was written, as an ISO string or "" (ChatGPT sends seconds,
// Claude milliseconds).
function messageIso(ts) {
  const n = Number(ts) || 0;
  if (n <= 0) return "";
  const d = new Date(n < 1e12 ? n * 1000 : n);
  return Number.isNaN(d.getTime()) ? "" : d.toISOString().replace(/\.\d{3}Z$/, "Z");
}

// Note format 2 (2026-10-06): every turn starts with a hidden `<!--t:ISO-->`
// marker (invisible in Obsidian's reading view) so the daily/weekly sumexamples
// can keep only what was said inside their window. A note written in an older
// format is rewritten on its next capture even when the chat did not change.
const NOTE_FORMAT = 2;
const TIME_MARKER = (iso) => (iso ? `<!--t:${iso}--> ` : "");

function buildTranscript(rawMessages, providerLabel, limit = MAX_TRANSCRIPT_CHARS) {
  const messages = rawMessages.map((m) => ({ ...m, text: `${TIME_MARKER(messageIso(m.ts))}${m.text}` }));
  if (typeof importer.buildTranscript === "function") {
    try {
      return importer.buildTranscript(messages, limit);
    } catch {
      /* fall through */
    }
  }
  const roleLabel = { user: "Usuario", assistant: providerLabel, system: "Sistema", tool: "Tool" };
  // Budget shared across the messages rather than spent first-come. Walking them
  // in order against one pool and breaking at the first overflow meant a single
  // pasted page in the question consumed everything and the answer never
  // reached the file — see tools/transcript_budget.js.
  const { lines, truncated } = budgetedTranscript(messages, {
    limit,
    label: (role) => roleLabel[role] || role,
  });
  if (truncated) {
    lines.push("> _Transcricao encurtada. A captura completa permanece no historico local._");
  }
  return lines.join("\n").trim();
}

// ---------------------------------------------------------------------------
// Payload normalization + validation.
// ---------------------------------------------------------------------------

const ROLE_ALIASES = {
  user: "user",
  human: "user",
  you: "user",
  assistant: "assistant",
  ai: "assistant",
  chatgpt: "assistant",
  claude: "assistant",
  model: "assistant",
  system: "system",
  tool: "tool",
};

function normalizeMessages(rawMessages) {
  if (!Array.isArray(rawMessages)) return [];
  return rawMessages
    .map((m, index) => {
      const role = ROLE_ALIASES[String(m && m.role).toLowerCase()] || "assistant";
      const redaction = redactSecrets(String((m && m.text) || "").trim());
      return {
        id: (m && m.id) || "",
        role,
        text: redaction.text,
        ts: Number((m && m.ts) || 0) || 0,
        sequence: index,
        redacted: redaction.redacted,
      };
    })
    .filter((m) => m.text);
}

function messageHash(message) {
  return sha256(`${message.role}\u0000${message.text}`);
}

/**
 * Validate and normalize a raw capture payload from the browser.
 * Returns { ok, error, payload } — never throws on bad input.
 */
function normalizePayload(raw, options = {}) {
  const maxBytes = options.maxBytes || 3_000_000;
  if (!raw || typeof raw !== "object") return { ok: false, error: "payload_not_object" };

  const provider = String(raw.provider || "").toLowerCase();
  if (!PROVIDERS[provider]) return { ok: false, error: "unknown_provider" };

  const conversationId = String(raw.conversation_id || "").trim();
  if (!conversationId || conversationId.length > 200) return { ok: false, error: "invalid_conversation_id" };

  const messages = normalizeMessages(raw.messages);
  if (!messages.length) return { ok: false, error: "no_messages" };

  const serializedSize = Buffer.byteLength(JSON.stringify(raw), "utf8");
  if (serializedSize > maxBytes) return { ok: false, error: "payload_too_large" };

  const title = String(raw.title || "").trim().slice(0, 300) || `${PROVIDERS[provider].label} conversation`;
  const sourceUrl = typeof raw.source_url === "string" && /^https:\/\//i.test(raw.source_url) ? raw.source_url.slice(0, 500) : "";
  const totalRedactions = messages.reduce((sum, m) => sum + m.redacted, 0);

  return {
    ok: true,
    payload: {
      provider,
      conversation_id: conversationId,
      title,
      project: String(raw.project || "").trim().slice(0, 120),
      // The site's own project. `ai_project_known` distinguishes "this chat is
      // in no project" (null sent) from an older userscript that does not send
      // the field at all — only the first may move a note.
      ai_project_known: Object.prototype.hasOwnProperty.call(raw, "project_name"),
      ai_project: raw.project_name ? String(raw.project_name).replace(/\s+/g, " ").trim().slice(0, 120) : "",
      ai_project_id: raw.project_id ? String(raw.project_id).trim().slice(0, 120) : "",
      source_url: sourceUrl,
      created_at: raw.created_at ? String(raw.created_at) : "",
      updated_at: raw.updated_at ? String(raw.updated_at) : "",
      model: String(raw.model || "").trim().slice(0, 80),
      messages,
      redactions: totalRedactions,
    },
  };
}

// ---------------------------------------------------------------------------
// State (per-provider, separate from the export importer's own state file).
// ---------------------------------------------------------------------------

function loadState(stateFile) {
  if (!fs.existsSync(stateFile)) {
    return { version: 1, generated_at: null, conversations: {} };
  }
  try {
    const parsed = JSON.parse(fs.readFileSync(stateFile, "utf8").replace(/^﻿/, ""));
    if (!parsed.conversations) parsed.conversations = {};
    return parsed;
  } catch {
    return { version: 1, generated_at: null, conversations: {} };
  }
}

function saveState(stateFile, state) {
  state.generated_at = new Date().toISOString();
  atomicWrite(stateFile, `${JSON.stringify(state, null, 2)}\n`);
}

// ---------------------------------------------------------------------------
// Cutoff logic. A conversation is in-scope when its effective "last activity"
// time is at or after initial_backfill_from. When the browser cannot read a
// timestamp (common for live DOM captures), we treat it as live => in-scope,
// because continuous capture of current activity is the whole point. Already
// tracked conversations always stay in-scope.
// ---------------------------------------------------------------------------

function effectiveActivityMs(payload, nowMs) {
  const tsCandidates = payload.messages.map((m) => m.ts).filter((t) => t > 0);
  if (tsCandidates.length) {
    const maxTs = Math.max(...tsCandidates);
    // ChatGPT/Claude timestamps may arrive as seconds; normalize to ms.
    return maxTs < 1e12 ? maxTs * 1000 : maxTs;
  }
  if (payload.updated_at) {
    const parsed = Date.parse(payload.updated_at);
    if (!Number.isNaN(parsed)) return parsed;
    const numeric = Number(payload.updated_at);
    if (numeric > 0) return numeric < 1e12 ? numeric * 1000 : numeric;
  }
  return nowMs; // live capture, no readable timestamp => now
}

// ---------------------------------------------------------------------------
// Note rendering (mirrors the export importer's note shape + capture provenance).
// ---------------------------------------------------------------------------

function renderNote({ provider, payload, topic, language, model, contentHash, existing, nowIso, cutoffIso, timezone }) {
  const cfg = PROVIDERS[provider];
  const messages = payload.messages;
  const decisions = candidateLines(messages, /\b(decidi|decidido|decisao|decisão|ficou definido|vamos usar|escolh|decision|decided)\b/i);
  const actions = candidateLines(messages, /\b(todo|acao|ação|proximo|próximo|follow[- ]?up|fazer|implementar|enviar|marcar|comprar|resolver)\b/i);
  const commitments = candidateLines(messages, /\b(prometi|compromisso|vou|preciso|devo|by tomorrow|ate amanha|até amanhã|deadline)\b/i);
  const preferences = candidateLines(messages, /\b(prefiro|preferencia|preferência|gosto|nao gosto|não gosto|quero que|estilo|tom|formato)\b/i);

  const section = (title, values) => [
    `## ${title}`,
    "",
    ...(values.length ? values.map((value) => `- ${value}`) : ["- Nenhum candidato detectado automaticamente."]),
    "",
  ];

  const firstCaptured = existing?.first_captured_at || nowIso;
  const sourceNote = existing?.source_url || payload.source_url;

  return [
    "---",
    `title: ${yamlString(payload.title)}`,
    `original_title: ${yamlString(payload.title)}`,
    `domain: ${topic.domain}`,
    "type: conversa_processada",
    `project: "${cfg.label}_Capture"`,
    `topic_project: ${yamlString(topic.topic_project)}`,
    payload.ai_project_known ? `ai_project: ${yamlString(payload.ai_project || NO_PROJECT_FOLDER)}` : null,
    payload.ai_project_id ? `ai_project_id: ${yamlString(payload.ai_project_id)}` : null,
    `provider: ${provider}`,
    `source: ${yamlString(cfg.source_label)}`,
    `source_id: ${yamlString(payload.conversation_id)}`,
    `conversation_id: ${yamlString(payload.conversation_id)}`,
    `source_hash: ${yamlString(contentHash)}`,
    `content_hash: ${yamlString(contentHash)}`,
    `source_url: ${yamlString(sourceNote)}`,
    `created_at: ${yamlString(payload.created_at)}`,
    `updated_at: ${yamlString(payload.updated_at)}`,
    `imported_at: ${yamlString(firstCaptured)}`,
    `captured_at: ${yamlString(firstCaptured)}`,
    `last_synced_at: ${yamlString(nowIso)}`,
    `language: ${language}`,
    `model: ${yamlString(model)}`,
    `message_count: ${messages.length}`,
    "reviewed: false",
    "status: rascunho",
    "knowledge_status: raw",
    "management_mode: source_only",
    `initial_scope_from: ${yamlString(cutoffIso)}`,
    `timezone: ${timezone}`,
    "capture_status: synced",
    `tags: [import, capture, ${cfg.tag}, auto-import, ${slugify(topic.topic_project, 32).toLowerCase()}]`,
    "related: []",
    "---",
    "",
    `# ${payload.title}`,
    "",
    `> Conversa capturada ao vivo do ${cfg.label} (web). Material de staging: preservar, revisar e promover apenas o que for confiavel.`,
    "",
    "## Contexto de captura",
    "",
    `- Provider: ${cfg.label}`,
    `- Conversation ID: ${payload.conversation_id}`,
    payload.ai_project_known ? `- Projeto no ${cfg.label}: ${payload.ai_project || NO_PROJECT_FOLDER}` : `- Topico inferido: ${topic.topic_project}`,
    sourceNote ? `- Fonte: ${sourceNote}` : "- Fonte: (URL nao capturada)",
    `- Mensagens com texto: ${messages.length}`,
    `- Idioma detectado: ${language}`,
    `- Primeira captura: ${firstCaptured}`,
    `- Ultima sincronizacao: ${nowIso}`,
    payload.redactions ? `- Segredos redigidos: ${payload.redactions}` : null,
    "",
    ...section("Decisoes candidatas", decisions),
    ...section("Compromissos candidatos", commitments),
    ...section("Preferencias candidatas", preferences),
    ...section("Acoes candidatas", actions),
    "## Transcricao normalizada",
    "",
    buildTranscript(messages, cfg.label) || "_Conversa sem texto utilizavel._",
    "",
    "## Revisao",
    "",
    "- [ ] Confirmar se ha conhecimento reutilizavel.",
    "- [ ] Extrair fatos atomicos para a pasta correta.",
    "- [ ] Remover/ignorar ficcao, teste, ruido ou conteudo sensivel.",
    "- [ ] Promover apenas depois de revisar fonte e contexto.",
    "",
  ]
    .filter((line) => line !== null)
    .join("\n");
}

// ---------------------------------------------------------------------------
// Main entry point: ingest one normalized payload into the Vault.
// ---------------------------------------------------------------------------

/**
 * @param {object} rawPayload  raw capture from the browser
 * @param {object} options     { config, now (Date ms), vaultRoot override for tests }
 * @returns {object} result    { status, provider, conversation_id, output_file?, reason?, redactions }
 *   status ∈ imported_new | updated_existing | unchanged | skipped_before_cutoff | failed
 */
function ingestCapture(rawPayload, options = {}) {
  const config = options.config || {};
  const ingestionCfg = config.conversation_ingestion || {};
  const timezone = ingestionCfg.timezone || require("./user_timezone").userTimezone();
  const cutoffIso = ingestionCfg.initial_backfill_from || "2026-05-23T00:00:00+02:00";
  const cutoffMs = Date.parse(cutoffIso);
  const nowMs = options.now || Date.now();
  const nowIso = new Date(nowMs).toISOString();
  const redactSensitive = ingestionCfg.exclusions ? ingestionCfg.exclusions.sensitive_content !== false : true;

  const normalized = normalizePayload(rawPayload, { maxBytes: options.maxBytes });
  if (!normalized.ok) {
    return { status: "failed", reason: normalized.error };
  }
  const payload = normalized.payload;
  const provider = payload.provider;
  const cfg = PROVIDERS[provider];

  // Per-provider enable flag.
  const providerCfg = (ingestionCfg.providers && ingestionCfg.providers[provider]) || {};
  if (providerCfg.enabled === false) {
    return { status: "failed", provider, conversation_id: payload.conversation_id, reason: "provider_disabled" };
  }

  // If redaction is disabled by config, restore original text (still logged).
  if (!redactSensitive) {
    payload.messages.forEach((m) => {
      m.redacted = 0;
    });
  }

  const stateFile = options.stateFile || cfg.state_file;
  const outDir = options.outDir || cfg.out_dir;
  const state = loadState(stateFile);
  const key = `${provider}:${payload.conversation_id}`;
  const existing = state.conversations[key];

  // Cutoff only gates NEW conversations. Already tracked ones always update so a
  // long-running thread that started pre-cutoff but is active today keeps syncing.
  if (!existing) {
    const activityMs = effectiveActivityMs(payload, nowMs);
    if (!Number.isNaN(cutoffMs) && activityMs < cutoffMs) {
      return {
        status: "skipped_before_cutoff",
        provider,
        conversation_id: payload.conversation_id,
        reason: `activity ${new Date(activityMs).toISOString()} < cutoff ${cutoffIso}`,
      };
    }
  }

  const topic = inferTopic({ title: payload.title, messages: payload.messages });
  if (payload.project) topic.topic_project = payload.project; // explicit override wins
  // The site's own project beats any guess: it is what the user filed it under.
  if (payload.ai_project_known) topic.topic_project = payload.ai_project || NO_PROJECT_FOLDER;
  // Normalize the unclassified bucket so it reads clearly everywhere ("Sem projeto").
  if (!topic.topic_project || topic.topic_project === "ChatGPT Import") topic.topic_project = NO_PROJECT_FOLDER;
  const language = guessLanguage({ title: payload.title, messages: payload.messages });
  const model = payload.model || payload.messages.map((m) => m.model).find(Boolean) || "";

  const messageHashes = payload.messages.map(messageHash);
  // When each message was written. The API sweep sends it; a live page capture
  // does not. Remember it per message so a live capture never erases a known
  // time, and stamp "now" on a turn that is genuinely new in an already
  // tracked chat (it is being written right now). A first capture without
  // times stays untimed rather than pretending its history happened today.
  const knownTimes = (existing && existing.message_times) || {};
  const knownHashes = new Set((existing && existing.message_hashes) || []);
  const messageTimes = {};
  payload.messages.forEach((m, i) => {
    const hash = messageHashes[i];
    let iso = messageIso(m.ts) || knownTimes[hash] || "";
    if (!iso && existing && !knownHashes.has(hash)) iso = messageIso(Date.parse(nowIso));
    if (iso) {
      m.ts = Date.parse(iso);
      messageTimes[hash] = iso;
    }
  });
  const contentHash = sha256(messageHashes.join("|"));

  // Where this conversation belongs. With the site's project known, that is
  // `<base_dir>/<project>/`; otherwise the note stays where it already is.
  const baseDir = options.outDir ? path.dirname(options.outDir) : (cfg.base_dir || path.dirname(outDir));
  const projectDir = payload.ai_project_known ? path.join(baseDir, projectFolderName(payload.ai_project)) : null;
  const existingAbs = existing && existing.output_file ? path.join(VAULT_ROOT, existing.output_file) : null;
  const misfiled = Boolean(projectDir && existingAbs && path.resolve(path.dirname(existingAbs)) !== path.resolve(projectDir));
  const projectChanged = Boolean(payload.ai_project_known && existing && (existing.ai_project || null) !== (payload.ai_project || NO_PROJECT_FOLDER));

  // Idempotency: identical content AND already filed in the right project => no write.
  const oldFormat = Boolean(existing && Number(existing.note_format || 1) < NOTE_FORMAT)
    // Times learnt since the note was written (live capture first, API sweep later).
    || Boolean(existing && Object.keys(messageTimes).some((hash) => knownTimes[hash] !== messageTimes[hash]));
  if (existing && existing.content_hash === contentHash && existingAbs && fs.existsSync(existingAbs) && !misfiled && !projectChanged && !oldFormat) {
    existing.last_synced_at = nowIso;
    saveState(stateFile, state);
    return { status: "unchanged", provider, conversation_id: payload.conversation_id, output_file: existing.output_file, redactions: payload.redactions };
  }

  // Stable filename: derived once, then reused even if the title later changes.
  // A note moving into its project folder keeps its file name.
  let outputRelative = existing && existing.output_file;
  if (!outputRelative || misfiled) {
    const fileName = outputRelative
      ? path.basename(outputRelative)
      : projectDir
        ? `${slugify(payload.title, 64)}-${slugify(payload.conversation_id.slice(0, 8), 8)}.md`
        : `${slugify(topic.topic_project, 24)}-${slugify(payload.title, 64)}-${slugify(payload.conversation_id.slice(0, 8), 8)}.md`;
    outputRelative = path.relative(VAULT_ROOT, path.join(projectDir || outDir, fileName)).replace(/\\/g, "/");
  }
  const outputAbs = path.join(VAULT_ROOT, outputRelative);

  // Path-traversal guard: the note must stay inside this provider's folder.
  const allowedDir = projectDir || (existing && existing.output_file ? path.dirname(existingAbs) : outDir);
  const resolvedDir = path.resolve(path.dirname(outputAbs));
  if (resolvedDir !== path.resolve(allowedDir) || !isInside(baseDir, outputAbs)) {
    return { status: "failed", provider, conversation_id: payload.conversation_id, reason: "path_escape" };
  }

  const isNew = !existing;
  const note = renderNote({ provider, payload, topic, language, model, contentHash, existing, nowIso, cutoffIso, timezone });
  fs.mkdirSync(path.dirname(outputAbs), { recursive: true });
  atomicWrite(outputAbs, note);
  // Moved into its project folder: the old copy must not linger as a duplicate.
  let movedFrom = null;
  if (existingAbs && !sameFile(existingAbs, outputAbs) && fs.existsSync(existingAbs) && isInside(baseDir, existingAbs)) {
    try { fs.unlinkSync(existingAbs); movedFrom = existing.output_file; } catch { /* the new copy is written; a stale old file is harmless */ }
  }

  state.conversations[key] = {
    provider,
    conversation_id: payload.conversation_id,
    title: payload.title,
    topic_project: topic.topic_project,
    ai_project: payload.ai_project_known ? (payload.ai_project || NO_PROJECT_FOLDER) : ((existing && existing.ai_project) || null),
    ai_project_id: payload.ai_project_id || (existing && existing.ai_project_id) || null,
    language,
    output_file: outputRelative,
    source_url: payload.source_url || (existing && existing.source_url) || "",
    content_hash: contentHash,
    message_count: payload.messages.length,
    message_hashes: messageHashes,
    note_format: NOTE_FORMAT,
    message_times: messageTimes,
    first_captured_at: (existing && existing.first_captured_at) || nowIso,
    last_synced_at: nowIso,
  };
  saveState(stateFile, state);

  return {
    status: isNew ? "imported_new" : "updated_existing",
    provider,
    conversation_id: payload.conversation_id,
    output_file: outputRelative,
    ...(movedFrom ? { moved_from: movedFrom } : {}),
    message_count: payload.messages.length,
    redactions: payload.redactions,
  };
}

module.exports = {
  PROVIDERS,
  VAULT_ROOT,
  NO_PROJECT_FOLDER,
  NOTE_FORMAT,
  messageIso,
  projectFolderName,
  captureNoteIndex,
  ingestCapture,
  normalizePayload,
  redactSecrets,
  inferTopic,
  guessLanguage,
  effectiveActivityMs,
  loadState,
  slugify,
  sha256,
};

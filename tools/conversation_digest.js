/**
 * conversation_digest.js
 *
 * Per-conversation digest: "o que perguntei / o que foi respondido / o que
 * considerar". Turns one captured ChatGPT/Claude note into a short, readable
 * summary of the WHOLE exchange instead of only the first question.
 *
 * Two tiers, in this order:
 *   1. LLM  — knowledge_vault.generateText (GLM first, then Claude/OpenAI/Gemini,
 *             exactly the fallback chain the rest of Even Brain uses). Produces a
 *             real summary with considerations.
 *   2. Extractive — pure, offline, deterministic. Always available, so a missing
 *             key, an offline machine or a TLS-inspecting proxy degrades the
 *             quality of the digest and never breaks the summary pipeline.
 *
 * Every digest is cached on disk keyed by provider:conversation_id + the note's
 * content_hash, so a conversation is summarized once and stays stable (and cheap)
 * forever after. That cache is also what makes the historical/calendar view
 * possible: past days keep the digest they were generated with.
 *
 * No side effects beyond the cache file. Never mutates capture notes.
 */

const fs = require("fs");
const path = require("path");

const VAULT_ROOT = require("./runtime_paths").vaultRoot();
const DIGEST_DIR = path.join(VAULT_ROOT, "99_Config", "capture-digests");
const DIGEST_STORE_FILE = path.join(DIGEST_DIR, "digests.json");

// Keep prompts (and cost) bounded — the tail of a long conversation carries the
// conclusions, the head carries the question, so we keep both ends.
const LLM_TRANSCRIPT_CHARS = 7000;
const MAX_ASKED = 400;
const MAX_ANSWERED = 700;
const MAX_CONSIDERATION = 240;

let knowledgeVault = null;
function llmModule() {
  if (knowledgeVault !== null) return knowledgeVault;
  try {
    knowledgeVault = require("./knowledge_vault");
  } catch {
    knowledgeVault = false;
  }
  return knowledgeVault;
}

// ---------------------------------------------------------------------------
// Text cleanup. Capture notes keep the assistant's raw markdown, which includes
// UI artifacts (citation tokens, canvas fences) that read as noise in a digest.
// ---------------------------------------------------------------------------

function cleanText(value) {
  return String(value == null ? "" : value)
    .replace(/cite[a-z]*turn\d+\w*/gi, " ") // ChatGPT inline citation tokens
    .replace(/\bmemcite\b/gi, " ")
    .replace(/:::[a-z]*\{[^}]*\}/gi, " ") // ::: writing/canvas fences
    .replace(/:::/g, " ")
    .replace(/!\[[^\]]*\]\([^)]*\)/g, " ") // images
    .replace(/```[\s\S]*?```/g, " [código] ")
    .replace(/^#{1,6}\s*/gm, "")
    .replace(/\*\*(.+?)\*\*/g, "$1")
    .replace(/[*_`>]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function sentences(text) {
  return cleanText(text)
    .split(/(?<=[.!?])\s+/)
    .map((s) => s.trim())
    .filter(Boolean);
}

function clip(text, max) {
  const value = cleanText(text);
  if (value.length <= max) return value;
  const cut = value.slice(0, max);
  const lastStop = Math.max(cut.lastIndexOf(". "), cut.lastIndexOf("! "), cut.lastIndexOf("? "));
  return (lastStop > max * 0.5 ? cut.slice(0, lastStop + 1) : `${cut.trimEnd()}…`).trim();
}

function firstSentences(text, count, max) {
  const parts = sentences(text).slice(0, count);
  return clip(parts.join(" "), max);
}

// ---------------------------------------------------------------------------
// Transcript parsing. The writer renders "**Usuario:** …" / "**ChatGPT:** …" /
// "**Claude:** …" blocks under "## Transcricao normalizada".
// ---------------------------------------------------------------------------

const USER_LABELS = new Set(["usuario", "usuário", "user", "you", "voce", "você", "human"]);

function parseTranscript(noteBody) {
  const body = String(noteBody || "");
  const start = body.indexOf("## Transcricao normalizada");
  const region = start >= 0 ? body.slice(start + "## Transcricao normalizada".length) : body;
  const end = region.indexOf("\n## ");
  const transcript = end >= 0 ? region.slice(0, end) : region;

  // Split on the "**Label:**" turn markers, keeping the label. The result is
  // [preamble, label1, text1, label2, text2, …] — no lookbehind/\Z tricks needed.
  const parts = transcript.split(/^\*\*([^:*\n]{1,40}):\*\*[ \t]*/m);
  const messages = [];
  for (let i = 1; i + 1 < parts.length; i += 2) {
    const label = parts[i].trim();
    const text = parts[i + 1].trim();
    if (!text) continue;
    messages.push({ role: USER_LABELS.has(label.toLowerCase()) ? "user" : "assistant", label, text });
  }
  return messages;
}

// Section bullets ("## Decisoes candidatas" etc.), minus the "[msg N]" prefix.
function sectionBullets(noteBody, heading) {
  const re = new RegExp(`##\\s*${heading}\\s*\\n([\\s\\S]*?)(?:\\n##\\s|$)`, "i");
  const match = String(noteBody || "").match(re);
  if (!match) return [];
  return match[1]
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line.startsWith("- "))
    .map((line) => line.slice(2).replace(/^\[msg \d+\]\s*/i, "").trim())
    .filter((line) => line && !/^Nenhum candidato/i.test(line));
}

// ---------------------------------------------------------------------------
// Tier 2: extractive digest (offline, deterministic).
// ---------------------------------------------------------------------------

function extractiveDigest(input) {
  const messages = input.messages || [];
  const userMessages = messages.filter((m) => m.role === "user");
  const assistantMessages = messages.filter((m) => m.role === "assistant");

  const askedParts = [];
  if (userMessages.length) askedParts.push(firstSentences(userMessages[0].text, 3, MAX_ASKED));
  if (userMessages.length > 1) {
    const followUp = firstSentences(userMessages[userMessages.length - 1].text, 1, 160);
    if (followUp && !askedParts[0].includes(followUp.slice(0, 40))) {
      askedParts.push(`Depois: ${followUp}`);
    }
  }
  const asked = clip(askedParts.filter(Boolean).join(" "), MAX_ASKED) || clip(input.title || "", MAX_ASKED);

  // The most substantial assistant turn usually carries the answer; the last one
  // carries the conclusion. Prefer the longest, then top it up with the last.
  const longest = assistantMessages.slice().sort((a, b) => b.text.length - a.text.length)[0];
  const last = assistantMessages[assistantMessages.length - 1];
  const answerParts = [];
  if (longest) answerParts.push(firstSentences(longest.text, 3, MAX_ANSWERED - 160));
  if (last && last !== longest) {
    const tail = firstSentences(last.text, 1, 160);
    if (tail && !answerParts[0].includes(tail.slice(0, 40))) answerParts.push(`No fim: ${tail}`);
  }
  const answered = clip(answerParts.filter(Boolean).join(" "), MAX_ANSWERED);

  const considerations = [];
  const seen = new Set();
  const pushConsideration = (prefix, value) => {
    const text = clip(value, MAX_CONSIDERATION);
    if (!text) return;
    const key = text.toLowerCase().slice(0, 60);
    if (seen.has(key)) return;
    seen.add(key);
    considerations.push(prefix ? `${prefix}: ${text}` : text);
  };
  for (const d of (input.decisions || []).slice(0, 2)) pushConsideration("Decisão", d);
  for (const c of (input.commitments || []).slice(0, 2)) pushConsideration("Compromisso", c);
  for (const a of (input.actions || []).slice(0, 2)) pushConsideration("Ação", a);

  return {
    asked,
    answered,
    considerations: considerations.slice(0, 4),
    mode: "extractive",
    model: "",
  };
}

// ---------------------------------------------------------------------------
// Tier 1: LLM digest.
// ---------------------------------------------------------------------------

const LANGUAGE_NAMES = { pt: "português", en: "English", fr: "français" };

function transcriptForLlm(messages, limit = LLM_TRANSCRIPT_CHARS) {
  const lines = messages.map((m) => `${m.role === "user" ? "PERGUNTA" : "RESPOSTA"}: ${cleanText(m.text)}`);
  const joined = lines.join("\n\n");
  if (joined.length <= limit) return joined;
  // Keep the head (the question + first answer) and the tail (the conclusion).
  const head = joined.slice(0, Math.floor(limit * 0.55));
  const tail = joined.slice(-Math.floor(limit * 0.4));
  return `${head}\n\n[… trecho intermediário omitido …]\n\n${tail}`;
}

function parseLlmJson(raw) {
  if (!raw) return null;
  let text = String(raw).trim();
  const fence = text.match(/```(?:json)?\s*([\s\S]*?)```/i);
  if (fence) text = fence[1].trim();
  const start = text.indexOf("{");
  const end = text.lastIndexOf("}");
  if (start < 0 || end <= start) return null;
  try {
    return JSON.parse(text.slice(start, end + 1));
  } catch {
    return null;
  }
}

async function llmDigest(input, options = {}) {
  const vault = llmModule();
  if (!vault || typeof vault.generateText !== "function") return null;

  const language = LANGUAGE_NAMES[input.language] || LANGUAGE_NAMES.pt;
  const systemPrompt =
    `Você resume conversas de IA (ChatGPT/Claude) para um segundo cérebro pessoal. ` +
    `Responda SOMENTE com um objeto JSON válido, sem markdown, no formato: ` +
    `{"asked":"...","answered":"...","considerations":["...","..."]}. ` +
    `"asked" = o que a pessoa pediu/queria, 1-2 frases. ` +
    `"answered" = o que a IA respondeu de fato, 2-4 frases, com os números, nomes e conclusões concretas. ` +
    `"considerations" = 2 a 4 itens curtos: ressalvas, riscos, decisões tomadas, próximos passos ou o que ficou em aberto. ` +
    `Escreva em ${language}. Seja específico e factual: nada de "a IA explicou o assunto". ` +
    `Não invente nada que não esteja na conversa.`;
  const userPrompt = `Título: ${input.title || "(sem título)"}\nFonte: ${input.provider || ""}\n\nConversa:\n${transcriptForLlm(input.messages || [])}`;

  let raw;
  try {
    raw = await vault.generateText(systemPrompt, userPrompt, {
      maxTokens: options.maxTokens || 500,
      temperature: 0.2,
      timeoutMs: options.timeoutMs || 25000,
      retries: options.retries != null ? options.retries : 1,
    });
  } catch {
    return null;
  }
  const parsed = parseLlmJson(raw);
  if (!parsed) return null;

  const considerations = Array.isArray(parsed.considerations)
    ? parsed.considerations.map((c) => clip(c, MAX_CONSIDERATION)).filter(Boolean).slice(0, 4)
    : [];
  const asked = clip(parsed.asked, MAX_ASKED);
  const answered = clip(parsed.answered, MAX_ANSWERED);
  if (!asked && !answered) return null;

  return { asked, answered, considerations, mode: "llm", model: "" };
}

// ---------------------------------------------------------------------------
// Cache store.
// ---------------------------------------------------------------------------

function loadStore(file = DIGEST_STORE_FILE) {
  try {
    const parsed = JSON.parse(fs.readFileSync(file, "utf8").replace(/^﻿/, ""));
    if (parsed && typeof parsed === "object" && parsed.digests) return parsed;
  } catch {
    /* missing or corrupt store starts empty */
  }
  return { version: 1, generated_at: null, digests: {} };
}

/**
 * Write the store back, MERGING whatever landed on disk while we were awaiting
 * the LLM. Two overlapping runs (e.g. the day summary's background job and a
 * weekly rebuild) each hold their own in-memory copy; a plain overwrite would
 * silently drop the other run's freshly computed digests and pay for them twice.
 */
function saveStore(store, file = DIGEST_STORE_FILE) {
  const onDisk = loadStore(file);
  const merged = { ...onDisk, ...store, digests: { ...onDisk.digests, ...store.digests } };
  merged.generated_at = new Date().toISOString();
  // Keep the caller's object in sync so it doesn't re-drop entries on a later save.
  store.digests = merged.digests;
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const temp = `${file}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(temp, `${JSON.stringify(merged, null, 2)}\n`, "utf8");
  fs.renameSync(temp, file);
}

function cacheKey(note) {
  return `${note.provider}:${note.conversation_id}`;
}

function cachedDigest(store, note) {
  const entry = store.digests[cacheKey(note)];
  if (!entry) return null;
  // A conversation that grew gets a new content_hash => the digest is stale.
  if (note.content_hash && entry.content_hash && entry.content_hash !== note.content_hash) return null;
  return entry;
}

// ---------------------------------------------------------------------------
// Public entry points.
// ---------------------------------------------------------------------------

function readNoteBody(note) {
  if (note.body) return note.body;
  try {
    return fs.readFileSync(path.join(VAULT_ROOT, note.output_file), "utf8");
  } catch {
    return "";
  }
}

function digestInputFromNote(note) {
  const body = readNoteBody(note);
  return {
    title: note.title,
    provider: note.provider,
    language: note.language || "pt",
    messages: parseTranscript(body),
    decisions: note.decisions && note.decisions.length ? note.decisions : sectionBullets(body, "Decisoes candidatas"),
    commitments: sectionBullets(body, "Compromissos candidatos"),
    actions: note.actions && note.actions.length ? note.actions : sectionBullets(body, "Acoes candidatas"),
  };
}

/**
 * Digest one note. Uses the cache, then the LLM (when allowed), then extraction.
 * Never throws.
 */
async function buildDigest(note, options = {}) {
  const store = options.store || loadStore(options.storeFile);
  const cached = options.refresh ? null : cachedDigest(store, note);
  // A cached extractive digest is upgraded once the LLM becomes reachable again.
  if (cached && (cached.mode === "llm" || options.useLlm === false)) return cached;

  const input = digestInputFromNote(note);
  let digest = null;
  if (options.useLlm !== false && input.messages.length) {
    digest = await llmDigest(input, options);
  }
  if (!digest) digest = extractiveDigest(input);
  if (!digest.asked && !digest.answered && cached) return cached;

  const entry = {
    ...digest,
    provider: note.provider,
    conversation_id: note.conversation_id,
    title: note.title,
    topic_project: note.topic_project,
    content_hash: note.content_hash || "",
    output_file: note.output_file,
    generated_at: new Date().toISOString(),
  };
  store.digests[cacheKey(note)] = entry;
  if (!options.deferSave) {
    try {
      saveStore(store, options.storeFile);
    } catch {
      /* a failed cache write must never break a summary */
    }
  }
  return entry;
}

/**
 * Digest many notes with bounded concurrency and an overall time budget. Notes
 * that don't fit the budget still get an extractive digest, so every conversation
 * in a summary always has something to show.
 *
 * @returns {Map} cacheKey -> digest
 */
async function buildDigests(notes, options = {}) {
  const store = options.store || loadStore(options.storeFile);
  const concurrency = Math.max(1, Number(options.concurrency) || 3);
  const deadline = Date.now() + (Number(options.budgetMs) || 90000);
  const out = new Map();
  const queue = notes.slice();
  let wrote = false;

  async function worker() {
    for (;;) {
      const note = queue.shift();
      if (!note) return;
      const overBudget = Date.now() > deadline;
      const digest = await buildDigest(note, {
        ...options,
        store,
        deferSave: true,
        useLlm: options.useLlm === false ? false : !overBudget,
      });
      out.set(cacheKey(note), digest);
      wrote = true;
    }
  }

  await Promise.all(Array.from({ length: Math.min(concurrency, queue.length) }, worker));
  if (wrote && !options.deferSave) {
    try {
      saveStore(store, options.storeFile);
    } catch {
      /* ignore */
    }
  }
  return out;
}

module.exports = {
  DIGEST_DIR,
  DIGEST_STORE_FILE,
  buildDigest,
  buildDigests,
  cacheKey,
  cleanText,
  clip,
  extractiveDigest,
  digestInputFromNote,
  loadStore,
  parseLlmJson,
  parseTranscript,
  saveStore,
  sectionBullets,
};

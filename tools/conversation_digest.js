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

// Digest v2 (2026-10-03). v1 summarised a whole conversation as ONE "asked /
// answered" pair clipped to 400 / 700 characters, and showed the model only the
// first 55% and last 40% of 7 000 characters — so a chat with six questions
// lost five answers, and anything asked in the middle was never even read.
// v2 keeps one entry per real question, reads the WHOLE conversation (split
// into parts when it is very long, never cut in the middle) and does not clip
// what the model writes. The guards below only stop a runaway output.
const DIGEST_VERSION = 2;
const LLM_PART_CHARS = 60000;
// 2026-10-14: 6 000 still cut the longest answers ("os resumos estão
// cortados"); the user asked for no limit. These only stop a runaway output.
const MAX_FIELD_CHARS = 30000;
const MAX_EXCHANGES = 120;
const MAX_ASKED = MAX_FIELD_CHARS;
const MAX_ANSWERED = MAX_FIELD_CHARS;
const MAX_CONSIDERATION = 6000;
// A digest written under the old 6 000 / 1 200 caps that actually hit one is
// rebuilt once; every other cached digest stays valid.
const OLD_FIELD_CAP = 6000;
const OLD_CONSIDERATION_CAP = 1200;
function hitOldCaps(entry) {
  const near = (text, cap) => String(text || "").length >= cap - 20;
  return (entry.exchanges || []).some((e) => near(e && e.answer, OLD_FIELD_CAP) || near(e && e.question, OLD_FIELD_CAP))
    || (entry.considerations || []).some((c) => near(c, OLD_CONSIDERATION_CAP))
    || near(entry.summary, OLD_FIELD_CAP);
}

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
    let text = parts[i + 1].trim();
    // Note format 2: "<!--t:ISO-->" says when this turn was written.
    let ts = 0;
    const marker = text.match(/^<!--t:([^>]+?)-->\s*/);
    if (marker) {
      ts = Date.parse(marker[1]) || 0;
      text = text.slice(marker[0].length).trim();
    }
    if (!text) continue;
    messages.push({ role: USER_LABELS.has(label.toLowerCase()) ? "user" : "assistant", label, text, ts });
  }
  return messages;
}

/**
 * Only the part of a conversation that happened inside a summary's window.
 * The daily summary is about the last 36 h and the weekly about the last 7
 * days. A chat started months ago and continued yesterday must contribute
 * yesterday's discussion only, never its whole history (2026-10-06).
 *
 * - Turns with a time: kept when from <= ts <= to. If the window opens on an
 *   answer, the question it answers is kept with it.
 * - A note without times (written before format 2): its last two exchanges,
 *   the closest honest approximation of "recent", flagged `approximate`.
 */
const UNTIMED_TAIL = 4;
function windowMessages(messages, window) {
  const all = Array.isArray(messages) ? messages : [];
  if (!window || !Number.isFinite(window.from)) return { messages: all, approximate: false, total: all.length };
  const to = Number.isFinite(window.to) ? window.to : Infinity;
  if (!all.some((m) => m.ts > 0)) {
    return { messages: all.slice(-UNTIMED_TAIL), approximate: all.length > UNTIMED_TAIL, total: all.length, before: all.slice(0, Math.max(0, all.length - UNTIMED_TAIL)) };
  }
  const keep = new Set();
  all.forEach((m, i) => {
    if (m.ts > 0 && m.ts >= window.from && m.ts <= to) keep.add(i);
  });
  // An untimed turn between two kept ones belongs to the same stretch.
  all.forEach((m, i) => {
    if (!(m.ts > 0) && keep.has(i - 1)) keep.add(i);
  });
  const first = Math.min(...keep);
  if (keep.size && all[first].role !== "user" && first > 0 && all[first - 1].role === "user") keep.add(first - 1);
  const kept = all.filter((_, i) => keep.has(i));
  const start = keep.size ? Math.min(...keep) : all.length;
  return { messages: kept, approximate: false, total: all.length, before: all.slice(0, start) };
}

/**
 * What the chat was about before the window, as background for the model
 * (2026-10-29): "only the last 24/36 h or week, but with the whole context from
 * before". A window that opens mid-chat ("and the second option?") cannot be
 * summarised honestly without it. The opening question says what the chat is
 * for; the turns right before the window say where it had got to. Bounded, so
 * a 400-message chat does not cost a 400-message prompt.
 */
const CONTEXT_HEAD_CHARS = 800;
const CONTEXT_TAIL_CHARS = 5000;
function earlierContext(before) {
  const turns = (Array.isArray(before) ? before : []).filter((m) => cleanText(m.text));
  if (!turns.length) return "";
  const line = (m, max) => `${m.role === "user" ? "PERGUNTA" : "RESPOSTA"}: ${clip(cleanText(m.text), max)}`;
  const head = turns[0].role === "user" ? line(turns[0], CONTEXT_HEAD_CHARS) : "";
  const tail = [];
  let used = 0;
  for (let i = turns.length - 1; i >= (head ? 1 : 0); i -= 1) {
    const text = line(turns[i], 1500);
    if (used + text.length > CONTEXT_TAIL_CHARS) break;
    tail.unshift(text);
    used += text.length;
  }
  const skipped = turns.length - tail.length - (head ? 1 : 0);
  return [head, skipped > 0 ? `[… ${skipped} mensagens anteriores omitidas …]` : "", ...tail].filter(Boolean).join("\n\n");
}

// A stable signature of exactly which turns a window kept, so a digest is
// cached per (conversation, stretch) and reused while the stretch is unchanged.
function windowSignature(messages) {
  const crypto = require("crypto");
  return crypto.createHash("sha256").update(messages.map((m) => `${m.ts || 0}\u0000${m.role}\u0000${m.text}`).join("\u0001")).digest("hex").slice(0, 16);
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
    summary: answered,
    exchanges: extractiveExchanges(messages),
    considerations: considerations.slice(0, 6),
    mode: "extractive",
    model: "",
  };
}

// Small follow-ups ("ok", "obrigado", "e agora?") are not questions of their
// own: they belong to the exchange before them.
const TRIVIAL_TURN = /^(ok(ay)?|obrigad[oa]|valeu|thanks?( you)?|merci|perfeito|ótimo|otimo|top|show|beleza|certo|sim|não|nao|yes|no|continue|continua|go on|e agora\??)[.!? ]*$/i;

/**
 * Every real question with the answer that followed it, in order. Offline and
 * deterministic: the fallback when no model is reachable, and never clipped
 * beyond the runaway guard.
 */
function extractiveExchanges(messages) {
  const exchanges = [];
  let current = null;
  for (const m of messages || []) {
    const text = cleanText(m.text);
    if (!text) continue;
    if (m.role === "user") {
      if (current && TRIVIAL_TURN.test(text)) continue;
      current = { question: clip(text, MAX_FIELD_CHARS), answer: "" };
      exchanges.push(current);
    } else if (current) {
      current.answer = clip(current.answer ? `${current.answer} ${text}` : text, MAX_FIELD_CHARS);
    }
  }
  return exchanges.filter((e) => e.question).slice(0, MAX_EXCHANGES);
}

// ---------------------------------------------------------------------------
// Tier 1: LLM digest.
// ---------------------------------------------------------------------------

const LANGUAGE_NAMES = { pt: "português", en: "English", fr: "français" };

/**
 * The conversation as model input, in parts of at most `partChars`, each part
 * starting at a question. Nothing is dropped: a very long conversation simply
 * becomes several parts, digested one after the other.
 */
function transcriptParts(messages, partChars = LLM_PART_CHARS) {
  const parts = [];
  let current = "";
  for (const m of messages || []) {
    const line = `${m.role === "user" ? "PERGUNTA" : "RESPOSTA"}: ${cleanText(m.text)}`;
    const startsQuestion = m.role === "user";
    if (current && current.length + line.length + 2 > partChars && startsQuestion) {
      parts.push(current);
      current = "";
    }
    // A single turn larger than a part is split on its own.
    if (line.length > partChars) {
      if (current) { parts.push(current); current = ""; }
      for (let i = 0; i < line.length; i += partChars) parts.push(line.slice(i, i + partChars));
      continue;
    }
    current = current ? `${current}\n\n${line}` : line;
  }
  if (current) parts.push(current);
  return parts;
}

// Kept for callers that want one string (tests, diagnostics).
function transcriptForLlm(messages) {
  return transcriptParts(messages, Number.MAX_SAFE_INTEGER).join("\n\n");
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

function digestSystemPrompt(language, part, totalParts, period, hasContext = false) {
  return [
    "Você resume conversas de IA (ChatGPT/Claude) para o segundo cérebro pessoal de quem as teve.",
    period ? `Você recebe as mensagens de ${period}. A conversa pode ter começado antes: resuma apenas o que aconteceu neste período.` : "",
    // The earlier turns explain the period; they are not part of it.
    hasContext ? "- Antes do período vem um CONTEXTO ANTERIOR da mesma conversa. Use-o só para entender do que se trata e a que as perguntas se referem. Não crie exchanges nem considerations a partir dele. A primeira frase do summary situa a pessoa em poucas palavras (ex.: \"Continuando o plano da impressora, você…\")." : "",
    "Responda SOMENTE com um objeto JSON válido, sem markdown, no formato:",
    '{"summary":"...","exchanges":[{"question":"...","answer":"..."}],"considerations":["..."]}',
    "- exchanges: UM item para CADA pergunta ou pedido real da pessoa, na ordem em que aconteceram. Junte ao item anterior os acompanhamentos triviais (\"ok\", \"obrigado\", \"continue\").",
    "- question: o que a pessoa perguntou ou pediu, reescrito de forma clara e completa (sem perder detalhes importantes do pedido).",
    "- answer: o que a IA respondeu DE FATO para essa pergunta, completo e concreto: números, nomes, passos, código explicado em palavras, recomendações e conclusões. Não resuma a ponto de perder a resposta; não escreva \"a IA explicou\".",
    "- summary: 2 a 5 frases sobre o que foi discutido NESTES trechos (o período do resumo), não sobre a conversa inteira.",
    "- considerations: ressalvas, riscos, decisões tomadas, próximos passos e o que ficou em aberto (pode ser vazio).",
    // Read on the glasses by the person who had the conversation: "The user
    // sought help drafting…" is a report about a stranger.
    "- Fale com a pessoa na segunda pessoa (\"você pediu…\", em inglês \"you asked…\"), nunca \"o usuário\" / \"the user\". Frases curtas e diretas.",
    `- Escreva em ${language}. Não invente nada que não esteja na conversa.`,
    totalParts > 1 ? `- Esta é a parte ${part} de ${totalParts} de uma conversa longa: inclua só as perguntas desta parte.` : "",
  ].filter(Boolean).join("\n");
}

function cleanExchanges(list) {
  return (Array.isArray(list) ? list : [])
    .map((e) => ({ question: clip(e && (e.question || e.asked), MAX_FIELD_CHARS), answer: clip(e && (e.answer || e.answered), MAX_FIELD_CHARS) }))
    .filter((e) => e.question || e.answer);
}

async function llmDigest(input, options = {}) {
  const vault = llmModule();
  if (!vault || typeof vault.generateText !== "function") return null;

  const language = LANGUAGE_NAMES[input.language] || LANGUAGE_NAMES.pt;
  const parts = transcriptParts(input.messages || [], options.partChars || LLM_PART_CHARS);
  if (!parts.length) return null;
  const exchanges = [];
  const sumexamples = [];
  const considerations = [];
  for (let i = 0; i < parts.length; i += 1) {
    const questions = (parts[i].match(/^PERGUNTA:/gm) || []).length;
    const context = input.earlier ? `CONTEXTO ANTERIOR (não resuma):\n${input.earlier}\n\n` : "";
    const userPrompt = `Título: ${input.title || "(sem título)"}\nFonte: ${input.provider || ""}\n\n${context}${context ? "Conversa no período:" : "Conversa:"}\n${parts[i]}`;
    let raw;
    try {
      raw = await vault.generateText(digestSystemPrompt(language, i + 1, parts.length, input.period, Boolean(input.earlier)), userPrompt, {
        // Enough room for every question to get a real answer.
        maxTokens: options.maxTokens || Math.min(8000, 600 + 600 * Math.max(1, questions)),
        temperature: 0.2,
        timeoutMs: options.timeoutMs || 60000,
        retries: options.retries != null ? options.retries : 1,
        cheapFirst: true,
      });
    } catch {
      raw = null;
    }
    const parsed = parseLlmJson(raw);
    // One unreadable part must not throw away the others; it falls back to
    // the deterministic exchanges of that part.
    if (!parsed) {
      if (parts.length === 1) return null;
      exchanges.push(...extractiveExchanges(parseTranscript(`## Transcricao normalizada\n${parts[i].replace(/^PERGUNTA: /gm, "**Usuario:** ").replace(/^RESPOSTA: /gm, "**IA:** ")}`)));
      continue;
    }
    exchanges.push(...cleanExchanges(parsed.exchanges));
    if (parsed.summary || parsed.answered) sumexamples.push(clip(parsed.summary || parsed.answered, MAX_FIELD_CHARS));
    for (const c of Array.isArray(parsed.considerations) ? parsed.considerations : []) {
      const text = clip(c, MAX_CONSIDERATION);
      if (text && !considerations.includes(text)) considerations.push(text);
    }
  }
  if (!exchanges.length && !sumexamples.length) return null;
  const summary = sumexamples.join(" ");
  return {
    // asked/answered stay for every surface that still reads them.
    asked: (exchanges[0] && exchanges[0].question) || clip(input.title || "", MAX_ASKED),
    answered: summary || (exchanges[0] && exchanges[0].answer) || "",
    summary,
    exchanges: exchanges.slice(0, MAX_EXCHANGES),
    considerations: considerations.slice(0, 12),
    mode: "llm",
    model: "",
  };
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
  // Window digests ("key#signature") are only useful while their window is: the
  // weekly one is the longest at 7 days, so 21 days is a generous retention.
  const cutoff = Date.now() - 21 * 86400000;
  for (const [key, entry] of Object.entries(merged.digests)) {
    if (key.includes("#") && (Date.parse(entry && entry.generated_at) || 0) < cutoff) delete merged.digests[key];
  }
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

// The store key: the whole conversation (no window), or one stretch of it.
function storeKey(note, signature) {
  return signature ? `${cacheKey(note)}#${signature}` : cacheKey(note);
}

// A window digest written before the earlier history was given to the model
// (2026-10-29) read a mid-chat stretch blind; it is rebuilt once with context.
function lacksContext(entry, input) {
  return Boolean(input && input.earlier) && entry.mode === "llm" && !entry.with_context;
}

function cachedDigest(store, note, signature = null, input = null) {
  const entry = store.digests[storeKey(note, signature)];
  // A windowed entry is keyed by exactly the turns it covers: always current.
  if (entry && signature) return Number(entry.version || 1) >= DIGEST_VERSION && !(entry.mode === "llm" && !entry.uncapped && hitOldCaps(entry)) && !lacksContext(entry, input) ? entry : null;
  if (!entry) return null;
  // A conversation that grew gets a new content_hash => the digest is stale.
  if (note.content_hash && entry.content_hash && entry.content_hash !== note.content_hash) return null;
  // A v1 digest (one clipped pair per conversation) is rebuilt once.
  if (Number(entry.version || 1) < DIGEST_VERSION) return null;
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

function digestInputFromNote(note, window = null) {
  const body = readNoteBody(note);
  const scoped = windowMessages(parseTranscript(body), window);
  return {
    title: note.title,
    provider: note.provider,
    language: note.language || "pt",
    messages: scoped.messages,
    approximate: scoped.approximate,
    totalMessages: scoped.total,
    period: window && window.label ? window.label : "",
    earlier: earlierContext(scoped.before),
    signature: windowSignature(scoped.messages),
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
  const input = digestInputFromNote(note, options.window || null);
  const signature = options.window ? input.signature : null;
  const cached = options.refresh ? null : cachedDigest(store, note, signature, input);
  // A cached extractive digest is upgraded once the LLM becomes reachable again.
  if (cached && (cached.mode === "llm" || options.useLlm === false)) return cached;
  // Offline, a digest that only lacks the earlier context still beats extraction.
  const previous = signature ? store.digests[storeKey(note, signature)] : null;
  if (options.useLlm === false && previous && lacksContext(previous, input)) return previous;

  let digest = null;
  if (options.useLlm !== false && input.messages.length) {
    digest = await llmDigest(input, options);
  }
  if (!digest) digest = extractiveDigest(input);
  if (!digest.asked && !digest.answered && cached) return cached;
  // The LLM was unreachable: keep the blind LLM digest rather than replace it
  // with extraction; it is retried with context on the next run.
  if (digest.mode !== "llm" && previous && previous.mode === "llm") return previous;

  const entry = {
    ...digest,
    version: DIGEST_VERSION,
    uncapped: true,
    provider: note.provider,
    conversation_id: note.conversation_id,
    title: note.title,
    topic_project: note.topic_project,
    content_hash: note.content_hash || "",
    output_file: note.output_file,
    generated_at: new Date().toISOString(),
    ...(signature ? { window_signature: signature, window_messages: input.messages.length, total_messages: input.totalMessages, approximate: input.approximate, with_context: digest.mode === "llm" && Boolean(input.earlier) } : {}),
  };
  store.digests[storeKey(note, signature)] = entry;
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
  storeKey,
  windowMessages,
  windowSignature,
  earlierContext,
  lacksContext,
  cleanText,
  clip,
  DIGEST_VERSION,
  extractiveDigest,
  extractiveExchanges,
  transcriptParts,
  transcriptForLlm,
  digestInputFromNote,
  loadStore,
  parseLlmJson,
  parseTranscript,
  saveStore,
  sectionBullets,
};

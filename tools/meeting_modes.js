// Meeting assistance modes. Four user-facing choices: normal conversation,
// interview as the candidate, interview as the interviewer, and Live Product
// Case (stateful case practice). `assistanceStrategy` is the dispatch contract used by the
// provider after a transcript final has already been committed.
//
// Cue types match the IRIS taxonomy:
//   answer       — a fact or direct reply to a question heard in the conversation
//   follow_up    — a good question to keep the conversation going
//   explanation  — a plain-language breakdown of something technical/unclear
//   fact_check   — a flag when something said may be wrong
//   advice       — a suggestion based on the situation
//   thought      — an observation or reflection on what's being said
const fs = require("fs");
const path = require("path");
const { vaultPath } = require("./actions_manager");

const CUE_TYPES = ["answer", "follow_up", "explanation", "fact_check", "advice", "thought"];

// Chattiness → minimum gap between proactive cues. Low = only when it really
// matters; High = proactive. (Reactive answers to explicit questions are not
// throttled by this — they use the engine's own rate limit.)
const CHATTINESS_INTERVAL_MS = { low: 45000, medium: 25000, high: 15000 };

const MODES = {
  conversation: {
    id: "conversation",
    label: "Normal Conversation",
    builtin: true,
    chattiness: "medium",
    allowedCues: ["answer", "follow_up", "fact_check", "thought"],
    assistanceStrategy: "general_hints",
    contextPerspective: "meeting",
    persona:
      "O usuário participa de uma conversa normal e quer apoio equilibrado. Ofereça " +
      "respostas, follow-ups, checagens e observações somente quando agregarem valor.",
  },
  interview: {
    id: "interview",
    label: "Interview — Candidate",
    builtin: true,
    chattiness: "low",
    // The dedicated Interview Copilot (tools/interview_copilot.js) generates
    // the actual answer hints; the generic IRIS cue engine stays quiet in this
    // mode so the two never compete for the G2 display.
    allowedCues: ["answer"],
    assistanceStrategy: "candidate_answer",
    contextPerspective: "self",
    persona:
      "O usuário é o candidato numa entrevista. Gere uma sugestão de resposta completa, " +
      "natural e fundamentada nas notas e no CV do próprio usuário.",
  },
  interviewer: {
    id: "interviewer",
    label: "Interview — Interviewer",
    builtin: true,
    chattiness: "low",
    allowedCues: ["follow_up"],
    assistanceStrategy: "interviewer_question",
    contextPerspective: "interview_subject",
    persona:
      "O usuário conduz a entrevista. Use o CV, a vaga e as respostas do candidato " +
      "para sugerir a próxima pergunta ou um follow-up útil, sem inventar fatos.",
  },
  // A stateful product/finance case (tools/live_product_case.js). Unlike the
  // modes above it does not answer the last question from prep notes: it keeps
  // the case facts, corrections and constraints, recomputes the numbers
  // deterministically, and defaults to practice. The generic cue engine stays
  // silent so nothing competes with the case workspace.
  live_product_case: {
    id: "live_product_case",
    label: "Live Product Case",
    builtin: true,
    chattiness: "low",
    allowedCues: ["answer"],
    assistanceStrategy: "live_product_case",
    contextPerspective: "case",
    persona:
      "O usuário pratica ou revisa um caso de produto ao vivo. Mantenha o estado do caso " +
      "(fatos, correções, restrições, cálculos) e não use exemplos de Job Search ou Job Radar.",
  },
};

const DEFAULT_MODE_ID = "conversation";

function slugifyMode(text) {
  return String(text || "")
    .toLowerCase()
    .normalize("NFD").replace(/[̀-ͯ]/g, "")
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/(^-|-$)/g, "")
    .slice(0, 40) || "modo";
}

// Coerce any object into a valid mode shape (used for both custom-file entries
// and AI-generated modes). Returns null if it lacks the essentials.
function sanitizeMode(m) {
  if (!m || !m.persona || !m.label) return null;
  const allowedCues = (Array.isArray(m.allowedCues) ? m.allowedCues : [])
    .filter((c) => CUE_TYPES.includes(c))
    .filter((v, i, a) => a.indexOf(v) === i);
  if (!allowedCues.length) return null;
  // Slug FIRST, then guard against colliding with a builtin id (checking the
  // slug, not the raw m.id — a label "Study" or id "STUDY" both slug to "study"
  // and must not shadow the builtin, which getMode would always win).
  let id = slugifyMode(m.id || m.label);
  if (MODES[id]) id = `${id}-custom`;
  return {
    id,
    label: String(m.label).trim().slice(0, 40),
    builtin: false,
    chattiness: CHATTINESS_INTERVAL_MS[m.chattiness] ? m.chattiness : "medium",
    allowedCues,
    assistanceStrategy: "general_hints",
    contextPerspective: "meeting",
    persona: String(m.persona).trim().slice(0, 1200),
  };
}

function customModesFile(root = vaultPath()) {
  return path.join(root, "99_Config", "iris-custom-modes.json");
}

// Cached to avoid a filesystem read on every getMode() (called per cue). The
// cache is keyed by root and invalidated whenever we save/remove.
let _customCache = null;
let _customCacheRoot = null;

function loadCustomModes(root = vaultPath()) {
  if (_customCache && _customCacheRoot === root) return _customCache;
  let list = [];
  const file = customModesFile(root);
  if (fs.existsSync(file)) {
    try {
      const data = JSON.parse(fs.readFileSync(file, "utf8").replace(/^﻿/, ""));
      if (Array.isArray(data)) list = data.map(sanitizeMode).filter(Boolean);
    } catch { list = []; }
  }
  _customCache = list;
  _customCacheRoot = root;
  return list;
}

function saveCustomMode(mode, root = vaultPath()) {
  const clean = sanitizeMode(mode);
  if (!clean) throw new Error("invalid mode (need label, persona, and at least one valid cue type)");
  const list = loadCustomModes(root);
  // Ensure the id is unique among existing custom modes so a second mode whose
  // label slugifies to the same id doesn't silently overwrite the first.
  let uniqueId = clean.id;
  let n = 2;
  while (list.some((m) => m.id === uniqueId)) uniqueId = `${clean.id}-${n++}`;
  clean.id = uniqueId;
  list.push(clean);
  fs.mkdirSync(path.dirname(customModesFile(root)), { recursive: true });
  fs.writeFileSync(customModesFile(root), `${JSON.stringify(list, null, 2)}\n`, "utf8");
  _customCache = list;
  _customCacheRoot = root;
  return clean;
}

function removeCustomMode(id, root = vaultPath()) {
  const list = loadCustomModes(root);
  const next = list.filter((m) => m.id !== id);
  if (next.length === list.length) return false;
  fs.writeFileSync(customModesFile(root), `${JSON.stringify(next, null, 2)}\n`, "utf8");
  _customCache = next;
  _customCacheRoot = root;
  return true;
}

function getMode(id) {
  if (id && typeof id === "object" && id.id) return MODES[id.id] || sanitizeMode(id) || MODES[DEFAULT_MODE_ID];
  const key = String(id || "").toLowerCase().trim();
  if (MODES[key]) return MODES[key];
  const custom = loadCustomModes().find((m) => m.id === key);
  return custom || MODES[DEFAULT_MODE_ID];
}

function listModes() {
  return Object.values(MODES).map((m) => ({
    id: m.id,
    label: m.label,
    builtin: m.builtin === true,
    persona: m.persona,
    chattiness: m.chattiness,
    allowedCues: m.allowedCues,
    assistanceStrategy: m.assistanceStrategy,
    contextPerspective: m.contextPerspective,
  }));
}

// Prompt asking the model to turn a free-text description of who the user is and
// what they want help with into a mode (persona + chattiness + allowed cues).
function buildModeGenPrompt() {
  return (
    "Você cria \"modos\" para o IRIS, um copiloto de reunião que observa uma conversa ao vivo " +
    "e mostra dicas curtas na lente de óculos inteligentes. Dada uma descrição do usuário " +
    "(quem ele é e com o que quer ajuda), produza UM modo adequado. " +
    "Responda APENAS com JSON válido, sem markdown, no formato: " +
    '{"label":"<nome curto de 1 a 3 palavras>",' +
    '"persona":"<1 a 2 frases descrevendo o foco do assistente nesse contexto, em português>",' +
    '"chattiness":"<low|medium|high>",' +
    `"allowedCues":[<subconjunto de: ${CUE_TYPES.join(", ")}>]}. ` +
    "Escolha 'low' para contextos onde falar demais atrapalha, 'high' para estudo/aprendizado. " +
    "Inclua apenas os tipos de dica que fazem sentido para o contexto."
  );
}

// Parse the model's JSON into a persisted custom mode. Returns null on any
// deviation so the caller can report failure cleanly.
function parseGeneratedMode(raw) {
  if (!raw) return null;
  const stripped = String(raw).replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/i, "").trim();
  try {
    return sanitizeMode(JSON.parse(stripped));
  } catch {
    return null;
  }
}

function cueIntervalMs(mode) {
  return CHATTINESS_INTERVAL_MS[getMode(mode).chattiness] || CHATTINESS_INTERVAL_MS.medium;
}

// Build the system prompt that asks the model for AT MOST ONE proactive cue from
// the recent transcript, restricted to the mode's allowed cue types. Returns a
// strict-JSON contract so the engine can parse it deterministically and fall
// back to "none" on any deviation.
function buildCuePrompt(mode, lang = "pt") {
  const m = getMode(mode);
  const allowed = m.allowedCues.join(", ");
  const langName = { pt: "português do Brasil", en: "English", fr: "français" }[lang] || "português do Brasil";
  return (
    `Você é o IRIS, um copiloto silencioso que observa uma conversa ao vivo e só fala quando agrega valor real. ` +
    `Modo ativo: ${m.label}. ${m.persona}\n\n` +
    `A partir do trecho mais recente da transcrição, decida se há UMA dica curta e útil para mostrar agora. ` +
    `Se não houver nada que realmente valha a pena, responda exatamente {"type":"none"}.\n` +
    `Tipos de dica permitidos neste modo: ${allowed}.\n` +
    `Responda APENAS com um objeto JSON válido, sem markdown, no formato: ` +
    `{"type":"<um dos tipos permitidos ou none>","title":"<rótulo curto, máx 6 palavras>","detail":"<a dica em si, 1 frase, em ${langName}>"}. ` +
    `Não invente fatos; se for uma checagem (fact_check) e você não tiver certeza, não emita. ` +
    `Seja conciso: o texto aparece na lente dos óculos por poucos segundos.`
  );
}

// Map a generated cue type to the priority used by addMeetingCue().
function cuePriority(type) {
  if (type === "answer" || type === "fact_check") return "high";
  if (type === "follow_up" || type === "advice") return "medium";
  return "low";
}

module.exports = {
  CUE_TYPES,
  MODES,
  DEFAULT_MODE_ID,
  getMode,
  listModes,
  cueIntervalMs,
  buildCuePrompt,
  cuePriority,
  sanitizeMode,
  loadCustomModes,
  saveCustomMode,
  removeCustomMode,
  buildModeGenPrompt,
  parseGeneratedMode,
};

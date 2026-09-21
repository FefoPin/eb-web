"use strict";

/**
 * search_history.js
 *
 * Everything asked through Even Brain Search, kept so it can be looked back at
 * and — more usefully — so a question can be connected to the last time the
 * same ground was covered.
 *
 * Two jobs, deliberately separate:
 *
 *   record()  append one answered search. Never throws, never blocks an answer.
 *   related() given a new question, the earlier ones that are about the same
 *             thing, newest first.
 *
 * "Related" is lexical and deliberately conservative. A wrong link is worse
 * than no link: it makes the wearer distrust every link after it. Two entries
 * are related when they share a distinctive term — not a stopword, not a
 * recency word — and the strength of the match is reported so the surfaces can
 * decide how loudly to say it.
 *
 * No LLM, no embeddings, no network: this runs inside the answer path and must
 * cost nothing.
 */

const fs = require("fs");
const path = require("path");

const VAULT_ROOT = require("./runtime_paths").vaultRoot();
const HISTORY_FILE = path.join(VAULT_ROOT, "99_Config", "search-history.json");

// Enough to cover months of use. The file is one small JSON object; trimming
// exists so it cannot grow without bound, not because size is a concern.
const MAX_ENTRIES = 2000;
const MAX_QUESTION = 400;
const MAX_ANSWER = 1200;

// Words that carry no subject. Sharing one proves nothing, so linking on them
// would connect every question to every other question.
const STOPWORDS = new Set([
  // English
  "the", "a", "an", "of", "in", "on", "at", "to", "for", "and", "or", "is", "are", "was", "were",
  "what", "which", "who", "whom", "how", "why", "when", "where", "do", "does", "did", "can", "could",
  "should", "would", "will", "my", "our", "your", "their", "his", "her", "its", "i", "we", "you",
  "they", "it", "that", "this", "these", "those", "about", "with", "from", "by", "as", "be", "been",
  "being", "have", "has", "had", "me", "us", "them", "any", "some", "all", "more", "most", "there",
  "here", "please", "tell", "say", "give", "show", "know", "think", "want", "need", "make", "made",
  // Recency — they say WHEN, never WHAT, so they must not link two questions.
  "current", "currently", "latest", "newest", "recent", "recently", "today", "yesterday", "now",
  "last", "new", "update", "updates", "updated", "change", "changes", "changed",
  // Portuguese
  "o", "os", "as", "de", "do", "da", "dos", "das", "em", "no", "na", "nos", "nas", "um", "uma",
  "que", "qual", "quais", "como", "quando", "onde", "quem", "por", "para", "com", "sem", "sobre",
  "meu", "minha", "meus", "minhas", "nosso", "nossa", "seu", "sua", "eu", "voce", "ele", "ela",
  "foi", "foram", "sao", "era", "tem", "ter", "fazer", "feito", "ultimo", "ultima", "ultimos",
  "ultimas", "atual", "atuais", "atualizacao", "atualizacoes", "mudanca", "mudancas", "novo", "nova",
  // French
  "le", "la", "les", "des", "du", "un", "une", "et", "ou", "est", "sont", "quel", "quelle", "quels",
  "quelles", "comment", "pourquoi", "quand", "ou", "qui", "je", "nous", "vous", "mon", "ma", "mes",
  "notre", "dernier", "derniere", "derniers", "dernieres", "actuel", "actuelle", "nouveau",
]);

function foldAccents(value) {
  return String(value || "").normalize("NFD").replace(/[̀-ͯ]/g, "").toLowerCase();
}

/** The distinctive words of a question: what it is actually about. */
function subjectTerms(value) {
  return [...new Set(
    foldAccents(value)
      .replace(/[^\p{L}\p{N}\s]/gu, " ")
      .split(/\s+/)
      .filter((word) => word.length >= 4 && !STOPWORDS.has(word)),
  )];
}

function clip(value, max) {
  const text = String(value == null ? "" : value).replace(/\s+/g, " ").trim();
  return text.length <= max ? text : `${text.slice(0, Math.max(0, max - 1))}…`;
}

function load(file = HISTORY_FILE) {
  try {
    const parsed = JSON.parse(fs.readFileSync(file, "utf8").replace(/^﻿/, ""));
    if (parsed && Array.isArray(parsed.entries)) return parsed;
  } catch {
    /* missing or corrupt history starts empty — it is a convenience, not a record of truth */
  }
  return { version: 1, updated_at: null, entries: [] };
}

function save(store, file = HISTORY_FILE) {
  const next = {
    version: 1,
    updated_at: new Date().toISOString(),
    entries: (store.entries || []).slice(0, MAX_ENTRIES),
  };
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const temp = `${file}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(temp, `${JSON.stringify(next, null, 2)}\n`, "utf8");
  fs.renameSync(temp, file);
  return next;
}

/**
 * Append one answered search. Returns the stored entry, or null when there was
 * nothing worth storing.
 *
 * A failed or refused search is NOT recorded: "So ouvi «quais sao as»" is not a
 * question the user asked, and offering it back later as a related search would
 * be worse than useless.
 */
function record(input = {}, options = {}) {
  // Sibling of G2_TEST_DISABLE_INTERACTION_LOG in g2_static_provider.js. A test
  // that spawns a real provider has to READ the real vault to get a real answer,
  // so it cannot simply be pointed at an empty one — but its question must not
  // be filed as one the wearer asked. Without this, repeated runs inflated a
  // single entry's askedCount to 39, which is the signal the "you asked this
  // before" link is built from. Only ever set by tests; unset in production.
  if (process.env.G2_TEST_DISABLE_SEARCH_HISTORY === "1" && !options.file) return null;
  const question = clip(input.question, MAX_QUESTION);
  if (!question) return null;
  if (input.ok === false) return null;
  const answer = clip(input.answer || input.response, MAX_ANSWER);
  if (!answer) return null;

  const file = options.file || HISTORY_FILE;
  const store = load(file);
  const at = options.now ? new Date(options.now).toISOString() : new Date().toISOString();
  const terms = subjectTerms(question);

  // Asking the same thing twice in a row is one question, not two. Update the
  // existing entry so the history reads as a list of things you wanted to know
  // rather than a list of times you pressed the button.
  const existing = store.entries.find((entry) => foldAccents(entry.question) === foldAccents(question));
  if (existing) {
    existing.at = at;
    existing.askedCount = Number(existing.askedCount || 1) + 1;
    existing.answer = answer;
    existing.shortAnswer = clip(input.shortAnswer, 400) || existing.shortAnswer || "";
    existing.sourceType = String(input.sourceType || existing.sourceType || "");
    existing.sources = Array.isArray(input.sources) ? input.sources.slice(0, 4).map(sourceRef) : (existing.sources || []);
    store.entries = [existing, ...store.entries.filter((entry) => entry !== existing)];
    save(store, file);
    return existing;
  }

  const entry = {
    id: `q-${Date.parse(at) || Date.now()}-${store.entries.length}`,
    at,
    question,
    answer,
    shortAnswer: clip(input.shortAnswer, 400),
    sourceType: String(input.sourceType || ""),
    sources: Array.isArray(input.sources) ? input.sources.slice(0, 4).map(sourceRef) : [],
    surface: String(input.surface || "display"),
    askedCount: 1,
    terms,
  };
  store.entries = [entry, ...store.entries];
  save(store, file);
  return entry;
}

function sourceRef(source) {
  if (!source || typeof source !== "object") return { title: clip(source, 120) };
  return { title: clip(source.title || source.ref || "", 120), ref: clip(source.ref || "", 240) };
}

/**
 * Earlier questions about the same subject, newest first.
 *
 * `strength` is the number of distinctive terms shared. One shared term is a
 * hint; two or more is a real connection, and the surfaces phrase it
 * differently on that basis.
 */
function related(question, options = {}) {
  const terms = new Set(subjectTerms(question));
  if (!terms.size) return [];
  const file = options.file || HISTORY_FILE;
  const store = options.store || load(file);
  const asked = foldAccents(question);
  const minAgeMs = Number(options.minAgeMs || 0);
  const now = options.now ? new Date(options.now).getTime() : Date.now();

  const matches = [];
  for (const entry of store.entries || []) {
    // The question being asked right now is not related to itself.
    if (foldAccents(entry.question) === asked) continue;
    const at = Date.parse(entry.at);
    if (Number.isFinite(at) && now - at < minAgeMs) continue;
    const entryTerms = Array.isArray(entry.terms) && entry.terms.length ? entry.terms : subjectTerms(entry.question);
    const shared = entryTerms.filter((term) => terms.has(term));
    if (!shared.length) continue;
    matches.push({ ...entry, shared, strength: shared.length });
  }

  // Strongest first, then newest. A question that shares two subjects with the
  // new one is a better link than a more recent one sharing a single word.
  matches.sort((a, b) => b.strength - a.strength || String(b.at).localeCompare(String(a.at)));
  return matches.slice(0, Number(options.limit) || 3);
}

/** Newest first, for a plain history list. */
function list(options = {}) {
  const store = options.store || load(options.file || HISTORY_FILE);
  const query = foldAccents(options.query || "");
  const entries = (store.entries || []).filter((entry) => {
    if (!query) return true;
    return foldAccents(`${entry.question} ${entry.answer}`).includes(query);
  });
  return {
    total: entries.length,
    updated_at: store.updated_at || null,
    entries: entries.slice(0, Number(options.limit) || 50),
  };
}

module.exports = {
  HISTORY_FILE,
  MAX_ENTRIES,
  foldAccents,
  subjectTerms,
  load,
  save,
  record,
  related,
  list,
};

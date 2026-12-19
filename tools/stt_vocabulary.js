/**
 * stt_vocabulary.js — the user's own words, for the speech-to-text model.
 *
 * Soniox transcribed "Atlas" as "if Xbox": nothing told it the vocabulary of
 * the meetings it was hearing. Its `context.terms` biases recognition toward
 * given spellings, so this builds that list from what the user already keeps:
 *
 *   - the profile glossary and names (settings > profile);
 *   - people who own actions in 80_Acoes at least twice.
 *
 * Owners are written by an extractor that also produced fragments like
 * "So we" or "**[02:21]** I", so only a value shaped like a person's name
 * (one or two capitalised words, letters only) and outside a fixed list of
 * non-names counts. The rule is fixed here, never learned from the data.
 */

const MAX_TERMS = 150;
const MAX_TERM_CHARS = 60;
// Soniox refuses a context over ~10,000 characters; stay far below.
const MAX_CONTEXT_CHARS = 4000;
const MIN_OWNER_COUNT = 2;
const NOT_NAMES = new Set([
  "we", "i", "it", "they", "you", "he", "she", "so", "and", "dev", "team", "todos", "eu", "nos", "nós",
  "vazio", "equipe", "participante", "pessoa", "anyone", "everyone", "merchant", "now", "okay", "yeah",
]);
// One or two words, each starting with a capital ("Manoj", "Ana Souza",
// "McDonald", "O'Connor"); no digits, no markup, no lowercase-led fragment.
const NAME_RE = /^\p{Lu}[\p{L}'’-]+(?: \p{Lu}[\p{L}'’-]+)?$/u;

function cleanTerm(value) {
  return String(value || "").replace(/\s+/g, " ").trim().slice(0, MAX_TERM_CHARS);
}

function looksLikeName(value) {
  const text = cleanTerm(value);
  if (!NAME_RE.test(text)) return false;
  return !text.toLowerCase().split(" ").some((word) => NOT_NAMES.has(word));
}

/** Pure: owners seen at least twice that look like a person's name. */
function frequentOwners(owners) {
  const counts = new Map();
  for (const owner of owners) {
    const name = cleanTerm(owner);
    if (looksLikeName(name)) counts.set(name, (counts.get(name) || 0) + 1);
  }
  return [...counts].filter(([, count]) => count >= MIN_OWNER_COUNT).sort((a, b) => b[1] - a[1]).map(([name]) => name);
}

/** Pure: glossary first (the words a model gets wrong), then people; deduplicated. */
function vocabularyTerms({ profile = {}, owners = [] } = {}) {
  const seen = new Set();
  const terms = [];
  for (const value of [...(profile.glossary || []), ...(profile.names || []), ...frequentOwners(owners)]) {
    const term = cleanTerm(value);
    const key = term.toLowerCase();
    if (!term || seen.has(key)) continue;
    seen.add(key);
    terms.push(term);
    if (terms.length >= MAX_TERMS) break;
  }
  return terms;
}

/** Pure: the Soniox `context` object, or null when there is nothing to say. */
function sonioxContext(terms, profile = {}) {
  const context = {};
  const domain = cleanTerm(profile.workContext || profile.role || "");
  if (domain) context.general = [{ key: "domain", value: domain }];
  const kept = [];
  for (const term of terms || []) {
    if (JSON.stringify({ ...context, terms: [...kept, term] }).length > MAX_CONTEXT_CHARS) break;
    kept.push(term);
  }
  if (kept.length) context.terms = kept;
  return Object.keys(context).length ? context : null;
}

// --- Cache (I/O) -------------------------------------------------------------
// Reading every action note takes most of a second, so the provider refreshes
// this off the meeting path; a session start only reads the cache.

let cache = { at: 0, terms: null };

function refreshVocabulary(options = {}) {
  const profile = options.profile || require("./user_persona").readProfile();
  let owners = [];
  try {
    const { listActions } = require("./actions_manager");
    owners = listActions({ includeInlineTasks: false, ...(options.root ? { root: options.root } : {}) })
      .map((action) => action.metadata && action.metadata.owner)
      .filter(Boolean);
  } catch { /* profile terms alone are still worth sending */ }
  cache = { at: Date.now(), terms: vocabularyTerms({ profile, owners }) };
  return cache.terms;
}

/** The context for a new Soniox session: the cached vocabulary, or the profile alone. */
function currentSonioxContext(options = {}) {
  let profile = {};
  try { profile = options.profile || require("./user_persona").readProfile(); } catch { /* none */ }
  const terms = cache.terms || vocabularyTerms({ profile });
  return sonioxContext(terms, profile);
}

module.exports = {
  MAX_CONTEXT_CHARS,
  currentSonioxContext,
  frequentOwners,
  looksLikeName,
  refreshVocabulary,
  sonioxContext,
  vocabularyTerms,
};

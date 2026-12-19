const fs = require("fs");
const os = require("os");
const path = require("path");
const https = require("https");
const http = require("http");
const { answerCatalogQuestion, inferProject } = require("./knowledge_catalog");
const { getDefaultConfigService } = require("./config/config_service");

function vaultPath() {
  return require("./runtime_paths").vaultRoot();
}

function normalize(value) {
  return String(value || "")
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s]/gu, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function parseScalar(value) {
  const trimmed = String(value || "").trim();
  if (trimmed === "true") return true;
  if (trimmed === "false") return false;
  if (trimmed.startsWith("[") && trimmed.endsWith("]")) {
    return trimmed.slice(1, -1).split(",").map((item) => item.trim().replace(/^['"]|['"]$/g, "")).filter(Boolean);
  }
  return trimmed.replace(/^['"]|['"]$/g, "");
}

function parseFrontmatter(text) {
  const match = text.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n/);
  if (!match) return { metadata: {}, body: text };
  const metadata = {};
  for (const line of match[1].split(/\r?\n/)) {
    const parts = line.match(/^([A-Za-z0-9_-]+):\s*(.*)$/);
    if (parts) metadata[parts[1]] = parseScalar(parts[2]);
  }
  return { metadata, body: text.slice(match[0].length) };
}

function walkMarkdown(root) {
  const files = [];
  function walk(current) {
    for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
      const full = path.join(current, entry.name);
      if (entry.isDirectory()) {
        // At vault root, only enter numbered wiki layer folders (10_Pessoal, 20_Trabalho, etc.)
        // to prevent tools/, PersonalCommandCenter/, .claude/, scratch/ etc. leaking into the index.
        if (current === root && !/^\d{2}_/.test(entry.name)) continue;
        if (entry.name === ".obsidian" || entry.name === "node_modules" || entry.name === ".venv") continue;
        walk(full);
      } else if (entry.isFile() && entry.name.toLowerCase().endsWith(".md")) {
        files.push(full);
      }
    }
  }
  walk(root);
  return files;
}

function extractTitle(body, metadata, file) {
  if (metadata.title) return String(metadata.title);
  const heading = body.match(/^#\s+(.+)$/m);
  return heading ? heading[1].trim() : path.basename(file, path.extname(file));
}

function cleanBody(body) {
  return body
    .replace(/```[\s\S]*?```/g, " ")
    .replace(/^#{1,6}\s+/gm, "")
    .replace(/\[([^\]]+)\]\([^\)]+\)/g, "$1")
    .replace(/[*_>`~-]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function atomicWriteJson(file, value) {
  const temp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(temp, `${JSON.stringify(value, null, 2)}\n`, "utf8");
  try {
    fs.renameSync(temp, file);
    return true;
  } catch (error) {
    // OneDrive/antivirus can briefly hold the destination open on Windows and
    // make an otherwise valid atomic replace fail with EPERM/EBUSY. The index
    // is only a cache: a persistence hiccup must not take Pesquisa or meeting
    // QA down after the fresh in-memory index has already been built.
    if (process.platform === "win32" && ["EPERM", "EBUSY", "EACCES"].includes(error.code)) {
      try { fs.unlinkSync(temp); } catch (_) {}
      console.error(`[Vault] cache persistence skipped (${error.code}): ${file}`);
      return false;
    }
    try { fs.unlinkSync(temp); } catch (_) {}
    throw error;
  }
}

// In-memory index cache. indexVault() synchronously walks and re-reads the
// ENTIRE vault (OneDrive-backed on the local PC — every readFileSync can hit
// network hydration). Rebuilding it on every search blocked the Node event
// loop for seconds, which froze WebSocket transcript pushes and HTTP responses
// whenever the meeting QA engine or Pesquisa searched. Searches now reuse the
// cached index for G2_VAULT_INDEX_TTL_MS (default 60s); a stale cache serves
// slightly old results, never a frozen transcript.
let vaultIndexCache = { root: null, index: null, at: 0 };
const ttlFromEnv = Number(process.env.G2_VAULT_INDEX_TTL_MS);
const INDEX_TTL_MS = Number.isFinite(ttlFromEnv) ? Math.max(5000, ttlFromEnv) : 60000;

function getIndexCached(root = vaultPath()) {
  const now = Date.now();
  if (vaultIndexCache.index && vaultIndexCache.root === root && now - vaultIndexCache.at < INDEX_TTL_MS) {
    return vaultIndexCache.index;
  }
  const started = Date.now();
  let index;
  try {
    index = indexVault(root);
  } catch (e) {
    // Stale-if-error: a failed rebuild (OneDrive hiccup, transient EBUSY) must
    // never take search down when we still hold a last-good index.
    if (vaultIndexCache.index && vaultIndexCache.root === root) {
      console.error(`[Vault] index rebuild failed (${e.message}) — serving stale cache`);
      vaultIndexCache.at = Date.now(); // back off before retrying the rebuild
      return vaultIndexCache.index;
    }
    throw e;
  }
  // indexVault only updates the cache on the full-rebuild path; the pre-built
  // index path (VPS: parse search-index.json from disk) must be cached here too.
  vaultIndexCache = { root, index, at: Date.now() };
  const tookMs = Date.now() - started;
  if (tookMs > 1000) {
    console.error(`[Vault] index rebuild took ${tookMs}ms (${index.documents.length} docs) — served from cache for the next ${Math.round(INDEX_TTL_MS / 1000)}s`);
  }
  return index;
}

function invalidateIndexCache() {
  vaultIndexCache = { root: null, index: null, at: 0 };
}

// Install an index that was built somewhere else (see vault_index_warmer, which
// rebuilds in a worker thread). Without this the only way to refresh the cache
// is getIndexCached(), which walks the whole vault synchronously and stalls the
// event loop for seconds on a OneDrive-backed vault.
function primeIndexCache(index, root = vaultPath()) {
  if (!index || !Array.isArray(index.documents)) return false;
  vaultIndexCache = { root, index, at: Date.now() };
  return true;
}

function indexCacheAgeMs() {
  return vaultIndexCache.index ? Date.now() - vaultIndexCache.at : null;
}

/**
 * Extend the cached index's life without rebuilding it.
 *
 * Only for a caller that has just PROVEN the vault is unchanged. The warmer
 * skips its rebuild when the file signature matches, and without this the cache
 * would still expire 60s later and the next search would rebuild it
 * synchronously on the main thread — the multi-second freeze the warmer exists
 * to prevent. Skipping the rebuild without extending the cache would have been
 * worse than never skipping. The cached index is genuinely current in that
 * case, so extending it states a fact rather than hiding staleness.
 *
 * Returns false when nothing is cached, or the cache belongs to another root.
 */
function touchIndexCache(root = vaultPath()) {
  if (!vaultIndexCache.index || vaultIndexCache.root !== root) return false;
  vaultIndexCache.at = Date.now();
  return true;
}

function indexVault(root = vaultPath()) {
  const localIndexFile = path.join(root, "99_Config", "search-index.json");
  const vaultIndexFile = path.join(root, "99_Config", "search-index.json");

  // Determine if the vault has actual markdown documents to index.
  // If not (e.g. on the VPS, which only ships 99_Config/search-index.json and
  // no content folders), we look for a pre-built search-index.json instead.
  // "99_Config" itself matches /^\d{2}_/ (it's two digits + underscore too),
  // so it must be excluded — otherwise a minimal deploy with only 99_Config
  // is misdetected as a full vault, and a near-empty live re-index silently
  // overwrites (or, on a read-only deploy, fails to overwrite with an EROFS
  // error) the rich pre-built index that was actually shipped.
  const hasVaultDocs = fs.existsSync(root)
    && fs.readdirSync(root).some((name) => /^\d{2}_/.test(name) && name !== "99_Config");

  if (!hasVaultDocs) {
    if (fs.existsSync(vaultIndexFile)) {
      try {
        return JSON.parse(fs.readFileSync(vaultIndexFile, "utf8"));
      } catch (e) {
        // Fall through
      }
    }
    if (fs.existsSync(localIndexFile)) {
      try {
        return JSON.parse(fs.readFileSync(localIndexFile, "utf8"));
      } catch (e) {
        // Fall through
      }
    }
  }

  if (!fs.existsSync(root)) throw new Error(`Knowledge vault not found: ${root}`);
  const documents = walkMarkdown(root).map((file) => {
    const raw = fs.readFileSync(file, "utf8").replace(/^\uFEFF/, "");
    const { metadata, body } = parseFrontmatter(raw);
    const stat = fs.statSync(file);
    return {
      path: path.relative(root, file).replace(/\\/g, "/"),
      title: extractTitle(body, metadata, file),
      domain: metadata.domain || null,
      type: metadata.type || null,
      project: metadata.project || null,
      source: metadata.source || null,
      source_id: metadata.source_id || null,
      reviewed: metadata.reviewed === true,
      status: metadata.status || "rascunho",
      visibility: metadata.visibility || null,
      owner: metadata.owner || null,
      tags: Array.isArray(metadata.tags) ? metadata.tags : [],
      modified_at: stat.mtime.toISOString(),
      body: cleanBody(body),
    };
  });
  const index = { version: 1, generated_at: new Date().toISOString(), documents };
  const indexFile = path.join(root, "99_Config", "search-index.json");
  fs.mkdirSync(path.dirname(indexFile), { recursive: true });
  atomicWriteJson(indexFile, index);
  buildManifest(index, root);
  vaultIndexCache = { root, index, at: Date.now() };
  return index;
}

// The manifest is the compact "map of what the vault knows" — projects, topics
// and entities — so the router/LLM can decide whether a question is in-scope and
// disambiguate, instead of guessing from raw chunks on every call. Cheap to load.
function manifestPath(root = vaultPath()) {
  return path.join(root, "99_Config", "knowledge-manifest.json");
}

function buildManifest(index, root = vaultPath()) {
  const projects = new Map();
  const topics = [];
  const tags = new Map();
  let canonical = 0;
  let drafts = 0;
  for (const doc of index.documents) {
    const isCanonical = doc.reviewed === true && doc.status === "canonico";
    if (isCanonical) canonical += 1; else drafts += 1;
    const project = doc.project || (doc.path.startsWith("90_Imports") ? "Imports" : null);
    if (project) projects.set(project, (projects.get(project) || 0) + 1);
    for (const tag of doc.tags || []) {
      if (["import", "raw", "auto-import", "claude"].includes(tag)) continue;
      tags.set(tag, (tags.get(tag) || 0) + 1);
    }
    // Only surface canonical pages as named topics; drafts are staging noise.
    if (isCanonical) topics.push({ title: doc.title, project: doc.project || null, path: doc.path });
  }
  const manifest = {
    version: 1,
    generated_at: new Date().toISOString(),
    counts: { canonical, drafts, total: index.documents.length },
    projects: [...projects.entries()].sort((a, b) => b[1] - a[1]).map(([name, count]) => ({ name, count })),
    top_tags: [...tags.entries()].sort((a, b) => b[1] - a[1]).slice(0, 25).map(([name, count]) => ({ name, count })),
    topics: topics.sort((a, b) => a.title.localeCompare(b.title)),
  };
  try {
    atomicWriteJson(manifestPath(root), manifest);
  } catch (e) {
    // Manifest is an optimization; never block indexing on it.
  }
  return manifest;
}

function loadManifest(root = vaultPath()) {
  const file = manifestPath(root);
  if (!fs.existsSync(file)) return null;
  try {
    return JSON.parse(fs.readFileSync(file, "utf8"));
  } catch (e) {
    return null;
  }
}

// One short line for the LLM system prompt: which projects/topics exist.
function manifestSummary(manifest) {
  if (!manifest) return "";
  const projects = (manifest.projects || []).filter((p) => p.name !== "Imports").map((p) => p.name);
  const topics = (manifest.topics || []).slice(0, 12).map((t) => t.title);
  const parts = [];
  if (projects.length) parts.push(`Projetos/áreas: ${projects.join(", ")}`);
  if (topics.length) parts.push(`Páginas canônicas: ${topics.join("; ")}`);
  return parts.join(". ");
}

// Normalizing 3k+ document bodies costs ~1s per search. Index objects are
// reused across searches (see vaultIndexCache), so memoize per document object.
const docNormCache = new WeakMap();

function normalizedDocFields(document) {
  let cached = docNormCache.get(document);
  if (!cached) {
    cached = {
      title: normalize(document.title),
      project: normalize(document.project),
      tags: normalize((document.tags || []).join(" ")),
      body: normalize(document.body),
    };
    docNormCache.set(document, cached);
  }
  return cached;
}

// --- Freshness -------------------------------------------------------------
//
// The vault has two populations. Curated notes (`canonico`, `candidate`) are
// what `live` mode was built to search. Everything else — meeting notes written
// this morning, a ChatGPT capture from last night — carries no status yet,
// because curation runs behind ingestion.
//
// `live` mode dropped that second population before scoring, so the newest
// material in the vault was structurally unreachable. Measured on 2026-09-04:
// asking "what are the latest changes I made to the Voucher specification"
// returned eight documents, every one of them from June, while the 43 KB note
// written that morning ranked 242nd of 252 and the ChatGPT capture from three
// days earlier did not appear at all.
//
// Two changes, both narrow:
//
//   1. Admission — an uncurated note is searchable in `live` mode while it is
//      still inside the curation lag window, and only if it clears the same
//      safety bar candidates already have to clear. Old uncurated junk and
//      anything archived stay out. On this vault that is +140 documents against
//      the 930 that were already admissible, not the +2723 that dropping the
//      gate outright would have been.
//
//   2. Ranking — a small always-on recency term, so that between two comparable
//      matches the newer one wins; plus, only when the question explicitly asks
//      for the latest/current/newest, a recency-first re-rank of the relevant
//      shortlist. Relevance still decides WHICH documents are candidates; that
//      is what stops "latest" from returning today's unrelated note.
const RECENT_UNCURATED_DAYS = Number(process.env.EVEN_VAULT_RECENT_UNCURATED_DAYS || 30);
// How deep into the relevance ranking a "latest" query is allowed to look, and
// how far below the best match a document may score and still be treated as the
// same subject rather than a different one.
const RECENCY_RERANK_POOL = 25;
const RECENCY_RERANK_FLOOR = 0.45;
// How many of the best-matching documents decide what the question is about.
// Fixed on purpose: see the note at the call site.
const SUBJECT_SAMPLE = 10;
// Deliberately does NOT include a bare "update"/"updated". "How do I update the
// deployment script?" is an instruction request, not a request for recently
// updated material, and matching it would hand the recency re-rank a query it
// has no business reordering. "recently updated" still matches, via "recently".
// Tested against ACCENT-FOLDED text, so only the unaccented forms are listed.
//
// The accented and unaccented spellings of the same question used to behave
// completely differently: "ultimas atualizacoes no voucher" matched and was
// re-ranked by recency, while "últimas atualizações no voucher" did not match
// at all and fell back to plain relevance — same question, different answer,
// depending on whether the accents survived STT and JSON transport. Folding
// first removes the whole class of problem, and matches what `normalize()`
// already does to every document in the index.
const WANTS_LATEST = /\b(latest|newest|most recent|recently|current|currently|new changes|last change[sd]?|up to date|ultim[oa]s?|recente[s]?|atual|atuais|atualizacao|atualizacoes|mudancas|dernier[es]*|recent[es]*|actuel[le]*|derniere[s]?)\b/i;

// Folds accents and case without touching word boundaries. Deliberately not
// `normalize()`: that also strips punctuation, and `\b` needs the words intact.
function foldAccents(value) {
  return String(value || "").normalize("NFD").replace(/[̀-ͯ]/g, "").toLowerCase();
}

/**
 * The one word a "what changed recently about X" question is actually about.
 *
 * Recency words are stripped first — they say WHEN, never WHAT. Among what is
 * left, the subject is the term that EARNED the ranking: the highest total
 * weighted occurrence across the shortlist, using the same weights the scorer
 * uses.
 *
 * Two simpler rules were tried and both failed on real queries:
 *   - longest term picked "specification" over "voucher", letting in documents
 *     that merely use the word "specification";
 *   - rarest term picked "foram" (2 of 25 documents) over "voucher" (5 of 25),
 *     because in a shortlist selected FOR a subject the subject is common, not
 *     rare — and requiring "foram" threw out every Voucher note.
 */
function subjectTerm(terms, pool) {
  const candidates = [...new Set((terms || []).filter((term) => term.length >= 4 && !WANTS_LATEST.test(term)))];
  if (!candidates.length) return "";
  if (!pool || !pool.length) return candidates.slice().sort((a, b) => b.length - a.length)[0];
  let best = "";
  let bestWeight = 0;
  for (const term of candidates) {
    let weight = 0;
    for (const item of pool) {
      const fields = normalizedDocFields(item);
      weight += countOccurrences(fields.title, term) * 8;
      weight += countOccurrences(fields.project, term) * 5;
      weight += countOccurrences(fields.tags, term) * 5;
      weight += Math.min(5, countOccurrences(fields.body, term));
    }
    if (weight > bestWeight || (weight === bestWeight && term.length > best.length)) { best = term; bestWeight = weight; }
  }
  // Nothing scored: the shortlist has no subject worth defending, so the
  // re-rank should not narrow on anything.
  return bestWeight > 0 ? best : "";
}

function ageInDays(document, nowMs) {
  const ms = Date.parse(document.modified_at || "");
  if (!Number.isFinite(ms)) return Number.POSITIVE_INFINITY;
  return Math.max(0, (nowMs - ms) / 86400000);
}

// Same bar `live` mode already applies to `candidate` documents: a real title,
// a domain, enough body to be worth reading, and not a failed import.
function passesLiveSafetyBar(document) {
  const bodyLength = String(document.body || "").trim().length;
  const titleValid = document.title
    && !/^(sem titulo|nota sem titulo|untitled|rascunho)$/i.test(normalize(document.title));
  if (!titleValid) return false;
  if (!document.domain) return false;
  if (bodyLength < 120) return false;
  if (/erro de importacao|importacao falhou/i.test(document.body || "")) return false;
  return true;
}

/**
 * Bounded, monotonically decaying freshness credit. Capped well below the
 * canonical bonus (+50) so it can order comparable matches without ever
 * promoting a weak match over a strong one.
 */
function recencyBonus(document, nowMs, wantsLatest) {
  const age = ageInDays(document, nowMs);
  if (!Number.isFinite(age)) return 0;
  const halfLife = wantsLatest ? 45 : 120;
  const ceiling = wantsLatest ? 40 : 12;
  return Math.round(ceiling * Math.exp(-age / halfLife));
}

function countOccurrences(text, term) {
  if (!term) return 0;
  let count = 0;
  let position = 0;
  while ((position = text.indexOf(term, position)) >= 0) {
    count += 1;
    position += term.length;
  }
  return count;
}

function snippetFor(body, terms, maxLength = 140) {
  const normalizedBody = normalize(body);
  let index = -1;
  for (const term of terms) {
    const found = normalizedBody.indexOf(term);
    if (found >= 0 && (index < 0 || found < index)) index = found;
  }
  const start = Math.max(0, index < 0 ? 0 : index - 35);
  const raw = body.slice(start, start + maxLength).trim();
  return `${start > 0 ? "…" : ""}${raw}${body.length > start + maxLength ? "…" : ""}`;
}

function searchKnowledge(query, options = {}) {
  const root = options.root || vaultPath();
  const index = options.freshIndex ? indexVault(root) : getIndexCached(root);
  const phrase = normalize(query);
  const ignored = new Set([
    "buscar", "procure", "vault", "sobre", "quero", "saber", "qual", "quais", "como", "meu", "minha", "meus", "minhas",
    "nas", "nos", "das", "dos", "para", "pra", "pro", "projeto", "foi", "uma", "o", "a", "os", "as", "de", "do", "da",
    "em", "um", "com", "por", "que", "se", "este", "esta", "estes", "estas", "isso", "isto", "aquilo", "quanto",
    "quanta", "quantos", "quantas", "vez", "vezes", "vou", "vai", "vamos", "vão", "ja", "já", "ainda", "tambem",
    "também", "vou", "vez", "dia", "dias", "semana", "semanas", "mes", "mês", "ano", "anos", "tem", "tenho", "ter",
    "eu", "voce", "você", "ele", "ela", "isso", "essa", "esse", "quem", "eh", "é",
  ]);
  const expansions = new Map([
    ["moro", ["mora", "morar", "resido", "reside", "residencia", "residência", "localização", "localizacao", "endereço", "endereco", "cidade", "pais", "país"]],
    ["mora", ["moro", "morar", "resido", "reside", "residencia", "residência", "localização", "localizacao", "endereço", "endereco", "cidade"]],
    ["morar", ["moro", "mora", "resido", "reside", "residencia", "residência", "localização", "localizacao", "endereço", "endereco"]],
    ["resido", ["moro", "mora", "reside", "residencia", "residência", "localização", "localizacao", "endereço", "endereco"]],
    ["residencia", ["moro", "mora", "resido", "reside", "localização", "localizacao", "endereço", "endereco", "casa", "apartamento"]],
    ["residência", ["moro", "mora", "resido", "reside", "localização", "localizacao", "endereço", "endereco", "casa", "apartamento"]],
    ["endereco", ["moro", "mora", "resido", "reside", "residencia", "residência", "localização", "localizacao"]],
    ["endereço", ["moro", "mora", "resido", "reside", "residencia", "residência", "localização", "localizacao"]],
    ["secondary", ["secondary", "secondary", "secondarynã"]],
    ["secondary", ["secondary", "secondary", "secondarynã"]],
    ["pagamento", ["payment", "paiement", "checkout", "settlement", "refund", "reconciliation"]],
    ["payment", ["pagamento", "paiement", "checkout", "settlement", "refund", "reconciliation"]],
    ["paiement", ["pagamento", "payment", "checkout", "settlement", "refund", "reconciliation"]],
    ["cambio", ["câmbio", "forex", "fx", "atlas", "booking"]],
    ["câmbio", ["cambio", "forex", "fx", "atlas", "booking"]],
    ["atlas", ["fx box", "cambio", "forex", "fx", "booking"]],
    ["fx", ["atlas", "fx box", "cambio", "forex", "booking"]],
    ["checkout", ["check out", "pagamento", "payment", "settlement"]],
    ["reserva", ["booking", "reserva", "settlement"]],
    ["booking", ["reserva", "booking", "settlement"]],
    ["reembolso", ["refund", "reembolso"]],
    ["refund", ["reembolso", "refund"]],
    ["reconciliacao", ["reconciliation", "reconciliação", "settlement"]],
    ["reconciliação", ["reconciliation", "reconciliacao", "settlement"]],
    ["reconciliation", ["reconciliação", "reconciliacao", "settlement"]],
    ["requisito", ["requirement", "requisito", "user story", "acceptance criteria"]],
    ["requirement", ["requisito", "requirement", "user story", "acceptance criteria"]],
    ["homologacao", ["homologação", "homologation", "uat"]],
    ["homologação", ["homologacao", "homologation", "uat"]],
    ["homologation", ["homologação", "homologacao", "uat"]],
    ["uat", ["homologação", "homologacao", "homologation", "uat"]],
    ["incidente", ["incident", "incidente", "bug", "erro", "error"]],
    ["incident", ["incidente", "incident", "bug", "erro", "error"]],
    ["backoffice", ["back-office", "backoffice"]],
    ["back-office", ["backoffice", "back-office"]]
  ]);
  const baseTerms = phrase.split(" ").filter((term) => term.length >= 2 && !ignored.has(term));
  const terms = [];
  for (const term of baseTerms) {
    terms.push(term);
    if (expansions.has(term)) {
      terms.push(...expansions.get(term));
    }
  }

  const mode = options.mode || "live";
  // Not `Number(x) || Date.now()`: zero is a valid instant, and coercing it to
  // "now" would make a note stamped at the epoch look decades old to a test that
  // deliberately pinned the clock there.
  const nowMs = Number.isFinite(Number(options.nowMs)) ? Number(options.nowMs) : Date.now();

  // "What did I change most recently?" is a different question from "what do we
  // know about X", and answering the second when the first was asked is what
  // made Search look like it had not ingested anything since June. When the
  // query says so explicitly, freshness leads; otherwise it only breaks ties.
  const wantsLatest = WANTS_LATEST.test(foldAccents(options.rawQuery || query || ""));

  // Detect explicit requests for Example Person / Secondary / explicit_only content.
  // Used to allow visibility:explicit_only docs to surface when the user asks for them.
  const isExplicitRequest = /\b(example\s*person|projeto\s*secondary|projetos?\s+da\s+secondary|canal\s+da\s+example|exampleperson|explicit_only|projeto-secondary|projetoSecondary)\b/i.test(String(options.rawQuery || phrase || ""));

  const results = [];
  for (const document of index.documents) {
    const canonical = document.reviewed === true && document.status === "canonico";
    const candidate = document.status === "candidate" || document.status === "auto_curated";

    // --- visibility:explicit_only gate ---
    // Documents marked explicit_only are hidden from live/strict mode.
    // They surface only in full mode OR when the user explicitly requests them.
    if (document.visibility === "explicit_only") {
      if (mode === "strict") continue;
      if (mode === "live" && !isExplicitRequest) continue;
      if (mode === "full" && !isExplicitRequest) continue;
      // If it's an explicit request, fall through and allow scoring.
    }

    // Fresh but not yet curated: inside the curation lag window, and only if it
    // clears the same bar candidates clear. Archived material is excluded
    // whatever its date — it was archived on purpose.
    const recentUncurated = !canonical
      && !candidate
      && document.status !== "arquivado"
      && ageInDays(document, nowMs) <= RECENT_UNCURATED_DAYS
      && passesLiveSafetyBar(document);

    if (mode === "strict" && !canonical) continue;
    if (mode === "live" && !canonical && !candidate && !recentUncurated) continue;

    // Safety checks for candidates in live mode
    if (mode === "live" && candidate) {
      const bodyLen = String(document.body || "").trim().length;
      const titleValid = document.title && !/^(sem titulo|nota sem titulo|untitled|rascunho)$/i.test(normalize(document.title));
      const domainValid = !!document.domain;
      const contentValid = bodyLen >= 120;
      const isImportError = /erro de importacao|importacao falhou/i.test(document.body);
      if (!titleValid || !domainValid || !contentValid || isImportError) {
        continue;
      }
    }

    // Skip empty/short stubs in full mode
    if (mode === "full" && !canonical && !candidate && String(document.body || "").trim().length < 40) {
      continue;
    }

    const { title, project, tags, body } = normalizedDocFields(document);
    let termScore = phrase && title.includes(phrase) ? 30 : 0;
    if (phrase && body.includes(phrase)) termScore += 10;
    for (const term of terms) {
      termScore += countOccurrences(title, term) * 8;
      termScore += countOccurrences(project, term) * 5;
      termScore += countOccurrences(tags, term) * 5;
      termScore += Math.min(5, countOccurrences(body, term));
    }
    if (/\bindice\b/.test(title)) termScore *= 0.8;

    if (termScore > 0) {
      let score = termScore;
      if (document.reviewed === true) score += 30;
      if (document.status === "canonico") {
        score += 50;
      } else if (document.status === "candidate" || document.status === "auto_curated") {
        score += 15;
      } else if (document.status === "rascunho" || !document.status) {
        score -= 20;
      }

      const freshness = recencyBonus(document, nowMs, wantsLatest);
      score += freshness;

      if (score > 0) {
        results.push({
          ...document,
          canonical,
          score,
          relevance: termScore,
          freshness,
          ageDays: Math.round(ageInDays(document, nowMs)),
          // Unrounded, because the re-rank sorts on it. Rounding first collapses
          // everything written today to zero, and the tie then breaks on score —
          // handing "what changed most recently" back to the curated older note
          // it was supposed to stop winning.
          ageDaysExact: ageInDays(document, nowMs),
          snippet: snippetFor(document.body, terms),
        });
      }
    }
  }

  const limit = options.limit || 5;
  const ranked = results.sort((a, b) => b.score - a.score || a.title.localeCompare(b.title));

  // A question that asks for the newest wants the newest OF THE RELEVANT ones.
  // Relevance still chooses the shortlist — which is what stops "what changed
  // most recently" from returning this morning's unrelated note — and only the
  // order inside it changes.
  if (wantsLatest && ranked.length > 1) {
    // The shortlist is chosen on LEXICAL relevance, not on total score. Total
    // score carries the +80 curation bonus, and selecting on it is what kept a
    // note written this morning out of the pool it was supposed to win: the
    // question is "which documents are about this subject", and curation status
    // is not evidence about subject.
    const byRelevance = results.slice().sort((a, b) => b.relevance - a.relevance);
    const pool = byRelevance.slice(0, Math.max(limit, RECENCY_RERANK_POOL));
    const best = pool[0].relevance;
    // Documents far below the best match are a different subject, not an older
    // version of the same one, and promoting them on date alone would be the
    // blind newest-first behaviour this must never become.
    //
    // The percentage floor alone was not enough. "quais foram as ultimas
    // atualizacoes no voucher" is mostly stopwords, so every candidate scored
    // about the same low number — and 45% of a low best is lower still, which
    // let everything through and reduced the re-rank to pure newest-first. A
    // workout note from the same week outranked the Voucher specification.
    //
    // So the subject itself has to be present: a contender must contain the
    // query's most distinctive term. That is what "the newest OF THE RELEVANT
    // ones" actually means.
    // The subject is decided on a FIXED head of the shortlist, never on the
    // whole pool. The pool grows with whatever `limit` the caller asked for —
    // 4 from the answer path, 30 from unified search — and a subject computed
    // over a bigger pool drifts to a commoner word, so the same question
    // ranked differently depending on which endpoint asked it.
    const subject = subjectTerm(terms, byRelevance.slice(0, SUBJECT_SAMPLE));
    const contenders = pool.filter((item) => {
      if (item.relevance < best * RECENCY_RERANK_FLOOR) return false;
      if (!subject) return true;
      const fields = normalizedDocFields(item);
      return fields.title.includes(subject) || fields.project.includes(subject)
        || fields.tags.includes(subject) || fields.body.includes(subject);
    });
    // Fewer than two contenders is not a ranking decision worth making.
    if (contenders.length < 2) return ranked.slice(0, limit);
    contenders.sort((a, b) => a.ageDaysExact - b.ageDaysExact || b.score - a.score);
    const chosen = new Set(contenders);
    return [...contenders, ...ranked.filter((item) => !chosen.has(item))].slice(0, limit);
  }

  return ranked.slice(0, limit);
}

// Unified retrieval: merges the Obsidian markdown index and the SQLite catalog
// into one ranked list. Each source scores on its own scale, so we normalize
// each list to 0..1 before merging, then dedupe by title. This is the single
// entry point answers should use instead of querying the two stores separately.
function searchAll(query, options = {}) {
  const limit = options.limit || 5;
  const mode = options.mode || "live";
  const vaultResults = searchKnowledge(query, {
    root: options.root,
    mode,
    rawQuery: options.rawQuery,
    nowMs: options.nowMs,
    limit: limit * 2,
  });
  let catalogResults = [];
  try {
    const { searchCatalog } = require("./knowledge_catalog");
    catalogResults = searchCatalog(query, { limit: limit * 2 });
  } catch (e) {
    // Catalog is optional (e.g. SQLite db absent on some hosts).
  }

  const maxVault = Math.max(1, ...vaultResults.map((r) => r.score));
  const maxCatalog = Math.max(1, ...catalogResults.map((r) => r.relevance || 0));

  const merged = [];
  // searchKnowledge is the authority on vault ORDER — it is the only layer that
  // knows whether the question asked for the newest, and it may deliberately
  // return a lower-scoring newer document first. Re-sorting the merged list on
  // raw score silently undid that: the September note came back from
  // searchKnowledge at rank 1 and was pushed behind the June specification
  // again before it ever reached the model. Forcing the normalized score to be
  // non-increasing keeps the vault list in its chosen order while leaving the
  // vault-versus-catalog scale intact.
  //
  // The anchor is the FIRST result's score rather than the highest, so the head
  // of the vault list still normalizes to 1.0 exactly as it always did. Both
  // lists are scaled to their own head, so re-ranking must not quietly demote
  // the whole vault list against the catalog — which is what happened when the
  // anchor was the maximum: the top vault item fell below 1.0 and four catalog
  // documents took every slot. When no re-rank occurred the first result IS the
  // maximum, so this is identical to the previous behaviour.
  const vaultAnchor = Math.max(1, vaultResults.length ? vaultResults[0].score : maxVault);
  let previousNorm = Number.POSITIVE_INFINITY;
  for (const r of vaultResults) {
    const norm = Math.min(r.score / vaultAnchor, previousNorm, 1);
    previousNorm = norm;
    merged.push({
      origin: "obsidian",
      title: r.title,
      project: r.project || null,
      ref: r.path,
      snippet: r.snippet || String(r.body || "").slice(0, 160),
      body: r.body || "",
      norm,
      canonical: r.canonical === true,
      type: r.type || "nota",
      status: r.status || "rascunho",
      modified_at: r.modified_at || null,
      ageDays: r.ageDays,
    });
  }
  for (const r of catalogResults) {
    merged.push({
      origin: "catalog",
      title: r.title,
      project: r.project || "Work",
      ref: r.source_path + (r.page ? `, p. ${r.page}` : ""),
      snippet: r.snippet || "",
      body: r.snippet || "",
      norm: (r.relevance || 0) / maxCatalog,
      canonical: true,
      type: r.source_type || "documento",
      status: "canonico",
    });
  }

  const seen = new Set();
  const deduped = [];
  for (const item of merged.sort((a, b) => b.norm - a.norm)) {
    const key = normalize(item.title).slice(0, 60);
    if (seen.has(key)) continue;
    seen.add(key);
    deduped.push(item);
    if (deduped.length >= limit) break;
  }
  return deduped;
}

function stripTransportMetadata(value) {
  let text = String(value || "").trim();
  const timestampPrefix = /^\[(?:Mon|Tue|Wed|Thu|Fri|Sat|Sun)\s+\d{4}-\d{2}-\d{2}\s+\d{2}:\d{2}(?::\d{2})?\s+(?:GMT|UTC)[^\]]*\]\s*/i;
  while (timestampPrefix.test(text)) text = text.replace(timestampPrefix, "").trim();
  return text;
}

function actualQuestionFromEnvelope(value) {
  const cleaned = String(value || "").trim();
  if (!cleaned.includes("Nova pergunta:")) return cleaned;
  return cleaned.split("Nova pergunta:").pop().trim();
}

function isKnowledgeQuery(question) {
  const query = normalize(stripTransportMetadata(question));
  return query.includes("buscar no vault")
    || query.includes("procure no vault")
    || query.includes("base de conhecimento")
    || query.includes("minhas notas")
    || query.startsWith("vault ")
    || query.includes("checkout")
    || query.includes("check out")
    || query.includes("atlas")
    || query.includes("fx box")
    || /\bfx\b/.test(query)
    || query.includes("projeto atlas")
    || query.includes("atlas");
}

// Short-lived cache for secure-store and legacy lookups. Env vars are always
// checked live; decrypting the same key for every transcript chunk would add
// avoidable latency.
const apiKeyFileCache = new Map();
const API_KEY_FILE_TTL_MS = 30000;

// Called when a key is saved or removed from the UI, so a key pasted into the
// meeting assistant counts on the very next recording.
function clearApiKeyCache() {
  apiKeyFileCache.clear();
}

function getApiKey(name) {
  const envName = name.toUpperCase() + "_API_KEY";
  let rawKey = null;
  let legacyTypoUsed = false;

  if (process.env[envName]?.trim()) {
    rawKey = process.env[envName].trim();
  } else if (name === "anthropic" && process.env["ANTHROPC_API_KEY"]?.trim()) {
    // Legacy fallback: tolerate the ANTHROPC_API_KEY typo (missing 'I').
    // This covers users who may have configured the wrong var name.
    rawKey = process.env["ANTHROPC_API_KEY"].trim();
    legacyTypoUsed = true;
  } else {
    const cached = apiKeyFileCache.get(name);
    if (cached && Date.now() - cached.at < API_KEY_FILE_TTL_MS) {
      rawKey = cached.rawKey;
    } else {
      const secretId = {
        openai: "ai.openai.api_key",
        anthropic: "ai.anthropic.api_key",
        gemini: "ai.gemini.api_key",
        glm: "ai.glm.api_key",
        groq: "ai.groq.api_key",
        soniox: "transcription.soniox.api_key",
        deepgram: "transcription.deepgram.api_key",
      }[name];
      try { rawKey = secretId ? getDefaultConfigService().getSecret(secretId) : null; } catch { rawKey = null; }
      apiKeyFileCache.set(name, { rawKey, at: Date.now() });
    }
  }

  if (!rawKey) return null;

  // Basic validation: strip all whitespace/newlines
  const cleanKey = rawKey.replace(/[\r\n\s\t]/g, "").trim();
  if (!cleanKey || cleanKey.length < 15) {
    return null;
  }

  // Emit a safe migration warning for the legacy typo var — never print the key.
  if (legacyTypoUsed) {
    console.error("[G2 WARNING] Legacy env var ANTHROPC_API_KEY detected (typo — missing 'I'). " +
      "Please migrate to ANTHROPIC_API_KEY. The system will continue to work.");
  }

  return cleanKey;
}

function postRequest(urlStr, headers, bodyObj) {
  return new Promise((resolve, reject) => {
    const url = new URL(urlStr);
    // Loopback calls (the NotebookLM bridge) use plain http:; every remote LLM
    // provider call uses https: — branch on the URL's own protocol instead of
    // hardcoding the module, so this one function still covers both.
    const transport = url.protocol === "http:" ? http : https;
    const postData = JSON.stringify(bodyObj);
    const options = {
      hostname: url.hostname,
      port: url.port || (url.protocol === "http:" ? 80 : 443),
      path: url.pathname + url.search,
      method: "POST",
      headers: {
        ...headers,
        "Content-Type": "application/json",
        "Content-Length": Buffer.byteLength(postData)
      },
      timeout: 30000
    };
    const req = transport.request(options, (res) => {
      let data = "";
      res.on("data", (chunk) => { data += chunk; });
      res.on("end", () => {
        if (res.statusCode >= 200 && res.statusCode < 300) {
          resolve({ status: res.statusCode, body: data });
        } else {
          reject(new Error(`HTTP ${res.statusCode}: ${data}`));
        }
      });
    });
    req.on("error", reject);
    req.on("timeout", () => {
      req.destroy();
      reject(new Error("Timeout"));
    });
    req.write(postData);
    req.end();
  });
}

// Hard ceiling for any promise: a half-open socket can leave the HTTP-level
// timeout unfired and hang a caller indefinitely. Promise.race guarantees
// progress. Module-scoped (not a generateText()-local closure) so other
// callers, e.g. tryNotebookLmFallback, can reuse it too.
function withTimeout(promise, ms) {
  let timer;
  const guard = new Promise((_, reject) => { timer = setTimeout(() => reject(new Error("Timeout (hard)")), ms); });
  return Promise.race([promise, guard]).finally(() => clearTimeout(timer));
}

// Cheap default model is Claude Haiku (user preference). Confirmed model id for
// this environment: claude-haiku-4-5-20251001. Override with G2_HAIKU_MODEL.
const HAIKU_MODEL = process.env.G2_HAIKU_MODEL?.trim() || "claude-haiku-4-5-20251001";

// --- Even AI personal-first router configuration -----------------------------
// Central config: 99_Config/even-ai-config.json (no secrets — keys stay in
// ~/.openclaw). Budgets keep the glasses answer path fast: local retrieval +
// NotebookLM must fit inside max_pre_llm_ms before the fast LLM is called.
const EVEN_AI_CONFIG_FILE = require("./runtime_paths").vaultPath("99_Config", "even-ai-config.json");
const EVEN_AI_DEFAULTS = Object.freeze({
  enabled: true,
  default_mode: "personal_first",
  max_pre_llm_ms: 3000,
  local_search_timeout_ms: 500,
  notebooklm_timeout_ms: 1500,
  notebooklm_deep_timeout_ms: 28000,
  fast_llm_timeout_ms: 8000,
  complex_llm_timeout_ms: 20000,
  fast_model: { glm: "glm-5.2", anthropic: "claude-haiku-4-5-20251001", openai: "gpt-4o-mini", gemini: "gemini-3.1-flash-lite" },
  complex_model: { anthropic: "claude-sonnet-5", openai: "gpt-4o", gemini: "gemini-3.5-flash" },
  deep_answer_triggers: "\\b(aprofund|analise profunda|análise profunda|resposta detalhada|em detalhes|deep dive|explique detalhadamente|raciocine)\\b",
  complex_question_min_chars: 220,
  allow_even_ai_fallback: true,
  even_ai_fallback_status: "unavailable_from_pc_provider",
});
let evenAiConfigCache = { at: 0, value: null };
function getEvenAiConfig() {
  if (evenAiConfigCache.value && Date.now() - evenAiConfigCache.at < 30000) {
    return evenAiConfigCache.value;
  }
  let fileValue = {};
  try {
    const parsed = JSON.parse(fs.readFileSync(EVEN_AI_CONFIG_FILE, "utf8"));
    fileValue = parsed.even_ai || parsed || {};
  } catch (e) { /* defaults below */ }
  const value = { ...EVEN_AI_DEFAULTS, ...fileValue };
  value.fast_model = { ...EVEN_AI_DEFAULTS.fast_model, ...(fileValue.fast_model || {}) };
  value.complex_model = { ...EVEN_AI_DEFAULTS.complex_model, ...(fileValue.complex_model || {}) };
  evenAiConfigCache = { at: Date.now(), value };
  return value;
}

function isDeepAnswerRequest(question, cfg = getEvenAiConfig()) {
  try {
    return new RegExp(cfg.deep_answer_triggers, "i").test(String(question || ""));
  } catch (e) {
    return false;
  }
}

function isComplexQuestion(question, cfg = getEvenAiConfig()) {
  const text = String(question || "");
  if (text.length >= Number(cfg.complex_question_min_chars || 220)) return true;
  return /\b(compare|comparacao|comparação|trade-?off|prós e contras|pros e contras|arquitetura|estrategia|estratégia|impacto|por que.*e nao|justifique)\b/i.test(text);
}

// GLM (Zhipu AI) is the LAST fallback since 2026-12-15 (it was primary until its
// account ran out of balance); Claude/OpenAI/Gemini answer first. GLM exposes an OpenAI-compatible /chat/completions
// endpoint, so the request/response shape matches the OpenAI branch.
// Override the model with G2_GLM_MODEL and the endpoint with G2_GLM_URL
// (e.g. https://open.bigmodel.cn/api/paas/v4/chat/completions for mainland China).
const GLM_MODEL = process.env.G2_GLM_MODEL?.trim() || "glm-5.2"; // change here or override via G2_GLM_MODEL
const GLM_URL = process.env.G2_GLM_URL?.trim() || "https://api.z.ai/api/paas/v4/chat/completions";
// glm-5.2 is a REASONING model: with a small max_tokens it spends the whole
// budget on hidden reasoning and returns an EMPTY content string. For the
// latency-sensitive meeting/translation/cue paths we disable thinking so it
// emits the answer directly. Override with G2_GLM_THINKING=enabled if needed.
const GLM_THINKING = process.env.G2_GLM_THINKING?.trim() === "enabled" ? { type: "enabled" } : { type: "disabled" };

const isTransient = (msg) => /HTTP (429|5\d\d)|Timeout| ECONN| EAI_AGAIN/i.test(String(msg));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function executeLlmCall(providerName, callFn) {
  for (let attempt = 0; attempt < 3; attempt += 1) {
    try {
      return await withTimeout(callFn(), 15000);
    } catch (e) {
      const msg = e.message;
      let reason = "unknown_error";
      if (/HTTP (401|403)/i.test(msg)) {
        reason = "auth_error";
      } else if (/HTTP 429/i.test(msg)) {
        reason = "rate_limit";
      } else if (/Timeout/i.test(msg)) {
        reason = "timeout";
      } else if (/HTTP 5\d\d/i.test(msg)) {
        reason = "server_error";
      }

      console.error(`provider failed: ${providerName}, reason: ${reason}`);

      if (reason === "auth_error") {
        break; // definite error, do not retry
      }

      if (isTransient(msg) && attempt < 2) {
        await sleep(500 * Math.pow(2, attempt));
        continue;
      }
      break;
    }
  }
  return null;
}

async function callLlm(query, context, manifestText, targetLang = "pt") {
  const glmKey = getApiKey("glm");
  const anthropicKey = getApiKey("anthropic");
  const openaiKey = getApiKey("openai");
  const geminiKey = getApiKey("gemini");

  const catalogLine = manifestText
    ? `\nO que esta base de conhecimento cobre (use para decidir e desambiguar): ${manifestText}\n`
    : "\n";

  let langInstruction = "Responda à pergunta do usuário de forma EXTREMAMENTE concisa (máximo de 1 a 3 linhas), em português brasileiro.";
  if (targetLang === "en") {
    langInstruction = "Respond to the user's question EXTREMELY concisely (maximum of 1 to 3 lines), in English.";
  } else if (targetLang === "fr") {
    langInstruction = "Répondez à la question de l'utilisateur de manière EXTRÊMEMENT concise (maximum de 1 à 3 lignes), en français.";
  }

  const systemPrompt = `Você é o assistente pessoal do Even G2. ${langInstruction}\n` +
    catalogLine +
    "Diretrizes:\n" +
    "1. Se a pergunta for vaga ou ampla (ex: apenas uma palavra como \"orçamento\" ou \"migração\") e houver múltiplos documentos no contexto, faça um resumo rápido das opções ou pergunte de forma interativa para esclarecer (ex: \"Você quer saber sobre o orçamento do projeto A ou o do projeto B?\"). Adicione a tag \"[USE_CONTEXT]\" no final da resposta.\n" +
    "2. Se o contexto contiver a resposta para a pergunta, responda de forma direta e curta baseando-se apenas nele. Adicione a tag \"[USE_CONTEXT]\" no final da resposta.\n" +
    "3. Se o contexto NÃO contiver a resposta ou for irrelevante/vazio: responda à pergunta usando o seu conhecimento geral de IA (como um modelo normal do ChatGPT/Gemini) de forma concisa e direta. NÃO inclua a tag \"[USE_CONTEXT]\" no final da resposta, e NÃO mencione que a informação não foi encontrada no cofre ou que o contexto é vazio.";
  const userPrompt = `Contexto:\n${context}\n\nPergunta: ${query}`;

  // Order: Claude Haiku → OpenAI → Gemini → GLM. GLM was primary until
  // 2026-12-15; it moved last because its account ran out of balance and every
  // G2 answer paid for a refused call first.
  if (anthropicKey) {
    const answer = await executeLlmCall("anthropic", async () => {
      const res = await postRequest("https://api.anthropic.com/v1/messages", {
        "x-api-key": anthropicKey,
        "anthropic-version": "2023-06-01"
      }, {
        model: HAIKU_MODEL,
        max_tokens: 150,
        system: systemPrompt,
        messages: [{ role: "user", content: userPrompt }],
        temperature: 0.3
      });
      return JSON.parse(res.body).content[0].text.trim();
    });
    if (answer) return answer;
  } else {
    console.error("provider failed: anthropic, reason: missing_key");
  }

  if (openaiKey) {
    const answer = await executeLlmCall("openai", async () => {
      const res = await postRequest("https://api.openai.com/v1/chat/completions", {
        "Authorization": `Bearer ${openaiKey}`
      }, {
        model: "gpt-4o-mini",
        messages: [
          { role: "system", content: systemPrompt },
          { role: "user", content: userPrompt }
        ],
        max_tokens: 150,
        temperature: 0.3
      });
      return JSON.parse(res.body).choices[0].message.content.trim();
    });
    if (answer) return answer;
  } else {
    console.error("provider failed: openai, reason: missing_key");
  }

  const geminiModel = process.env.G2_GEMINI_MODEL?.trim() || "gemini-3.1-flash-lite";
  if (geminiKey) {
    const answer = await executeLlmCall("gemini", async () => {
      const res = await postRequest(`https://generativelanguage.googleapis.com/v1beta/models/${geminiModel}:generateContent?key=${geminiKey}`, {}, {
        contents: [
          {
            role: "user",
            parts: [{ text: `${systemPrompt}\n\n${userPrompt}` }]
          }
        ],
        generationConfig: {
          maxOutputTokens: 150,
          temperature: 0.3
        }
      });
      return JSON.parse(res.body).candidates[0].content.parts[0].text.trim();
    });
    if (answer) return answer;
  } else {
    console.error("provider failed: gemini, reason: missing_key");
  }

  // Last resort: GLM (Zhipu). Skipped without a call while it is parked.
  if (glmKey && !providerParked("glm")) {
    const answer = await executeLlmCall("glm", async () => {
      const res = await postRequest(GLM_URL, {
        "Authorization": `Bearer ${glmKey}`
      }, {
        model: GLM_MODEL,
        messages: [
          { role: "system", content: systemPrompt },
          { role: "user", content: userPrompt }
        ],
        max_tokens: 150,
        temperature: 0.3,
        thinking: GLM_THINKING
      });
      // Return null (not throw) on a malformed 200 so the caller sees "no answer"
      // instead of retries being wasted on a bad shape.
      const content = JSON.parse(res.body)?.choices?.[0]?.message?.content;
      return typeof content === "string" ? content.trim() : null;
    });
    if (answer) return answer;
  }

  return null;
}

// Complex-tier LLM call for deep/complex questions only. Same provider wiring
// as callLlm but with the stronger models from even-ai-config and a larger
// answer budget. Returns null on total failure so the caller can fall back to
// the fast tier.
async function callComplexLlm(query, context, manifestText, targetLang = "pt") {
  const cfg = getEvenAiConfig();
  const anthropicKey = getApiKey("anthropic");
  const openaiKey = getApiKey("openai");
  const geminiKey = getApiKey("gemini");
  const catalogLine = manifestText
    ? `\nO que esta base de conhecimento cobre: ${manifestText}\n`
    : "\n";
  let langInstruction = "Responda em português brasileiro, de forma estruturada mas objetiva (máximo ~12 linhas).";
  if (targetLang === "en") langInstruction = "Answer in English, structured but objective (max ~12 lines).";
  else if (targetLang === "fr") langInstruction = "Répondez en français, de manière structurée mais objective (max ~12 lignes).";
  const systemPrompt = `Você é o assistente pessoal do Even G2 em modo de resposta profunda. ${langInstruction}\n` +
    catalogLine +
    "Use o contexto quando ele for relevante e diga claramente quando estiver usando conhecimento geral. " +
    "Adicione a tag \"[USE_CONTEXT]\" no final apenas se o contexto foi usado.";
  const userPrompt = `Contexto:\n${context || "(sem contexto local)"}\n\nPergunta: ${query}`;
  const maxTokens = 700;

  if (anthropicKey) {
    const answer = await executeLlmCall("anthropic-complex", async () => {
      const res = await postRequest("https://api.anthropic.com/v1/messages", {
        "x-api-key": anthropicKey,
        "anthropic-version": "2023-06-01",
      }, {
        model: process.env.G2_COMPLEX_MODEL?.trim() || cfg.complex_model.anthropic,
        max_tokens: maxTokens,
        system: systemPrompt,
        messages: [{ role: "user", content: userPrompt }],
        temperature: 0.3,
      });
      return JSON.parse(res.body).content[0].text.trim();
    });
    if (answer) return answer;
  }
  if (openaiKey) {
    const answer = await executeLlmCall("openai-complex", async () => {
      const res = await postRequest("https://api.openai.com/v1/chat/completions", {
        "Authorization": `Bearer ${openaiKey}`,
      }, {
        model: cfg.complex_model.openai,
        messages: [{ role: "system", content: systemPrompt }, { role: "user", content: userPrompt }],
        max_tokens: maxTokens,
        temperature: 0.3,
      });
      return JSON.parse(res.body).choices[0].message.content.trim();
    });
    if (answer) return answer;
  }
  if (geminiKey) {
    const answer = await executeLlmCall("gemini-complex", async () => {
      const res = await postRequest(`https://generativelanguage.googleapis.com/v1beta/models/${cfg.complex_model.gemini}:generateContent?key=${geminiKey}`, {}, {
        contents: [{ role: "user", parts: [{ text: `${systemPrompt}\n\n${userPrompt}` }] }],
        generationConfig: { maxOutputTokens: maxTokens, temperature: 0.3 },
      });
      return JSON.parse(res.body).candidates[0].content.parts[0].text.trim();
    });
    if (answer) return answer;
  }
  return null;
}

// An account-level failure (no credit, invalid key) cannot fix itself in the
// next second, but it used to be retried on EVERY call. On 2026-09-30 the
// Anthropic account had no credit: the meeting assistant and the interview
// copilot both tried Haiku first on every answer, waited for the refusal, then
// fell back — half of all interview answers went through a fallback. A provider
// that answers with one of these is parked for 30 minutes, app-wide. Transient
// errors (429, 5xx, timeouts, network) never park.
const PROVIDER_PARK_MS = Number(process.env.EVEN_AI_PROVIDER_PARK_MS || 30 * 60_000);
const PERMANENT_PROVIDER_FAILURE = /credit balance is too low|insufficient_quota|insufficient balance|no resource package|"code"\s*:\s*"1113"|exceeded your current quota|no credits remaining|invalid[_ ]api[_ ]key|incorrect api key|api key not valid|authentication_error|HTTP 401\b/i;
const providerParkedUntil = new Map();
function providerParked(name, now = Date.now()) {
  const until = providerParkedUntil.get(name);
  return Boolean(until && until > now);
}
function noteProviderFailure(name, message, now = Date.now()) {
  if (!PERMANENT_PROVIDER_FAILURE.test(String(message || ""))) return false;
  if (!providerParked(name, now)) console.error(`[ai] ${name} parked for ${Math.round(PROVIDER_PARK_MS / 60000)} min: account or key problem (${String(message).replace(/\s+/g, " ").slice(0, 120)})`);
  providerParkedUntil.set(name, now + PROVIDER_PARK_MS);
  return true;
}
function aiProviderParking(now = Date.now()) {
  const out = {};
  for (const [name, until] of providerParkedUntil) if (until > now) out[name] = { parkedForMs: until - now };
  return out;
}
function clearProviderParking() {
  providerParkedUntil.clear();
}

// Generic single-shot text generation reusing the same provider chain
// (Haiku → OpenAI → Gemini, or cheapFirst: Gemini → OpenAI → Haiku).
// Used by ingestion/maintenance tools (retitle, extract, digests).
async function generateText(systemPrompt, userPrompt, options = {}) {
  const maxTokens = options.maxTokens || 300;
  const temperature = options.temperature != null ? options.temperature : 0.2;
  const modelOverrides = options.modelOverrides || {};
  const anthropicModel = modelOverrides.anthropic || HAIKU_MODEL;
  const openaiModel = modelOverrides.openai || "gpt-4o-mini";
  const geminiModel = modelOverrides.gemini || "gemini-3.1-flash-lite";
  const glmModel = modelOverrides.glm || GLM_MODEL;
  const keyLookup = typeof options.getApiKey === "function" ? options.getApiKey : getApiKey;
  const sendPost = typeof options.postRequest === "function" ? options.postRequest : postRequest;
  const glmKey = keyLookup("glm");
  const anthropicKey = keyLookup("anthropic");
  const openaiKey = keyLookup("openai");
  const geminiKey = keyLookup("gemini");
  const groqKey = keyLookup("groq");

  // Retry transient failures (429 rate-limit, 5xx) with exponential backoff so
  // concurrent batch jobs (retitle + extract) don't drop calls.
  const isTransient = (msg) => /HTTP (429|5\d\d)|Timeout| ECONN| EAI_AGAIN/i.test(String(msg));
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const callTimeoutMs = Number(options.timeoutMs || 60000);
  const callAttempts = Math.max(1, Number(options.retries ?? 4));

  const tryGlm = async () => {
    if (!glmKey || options.skipGlm === true || providerParked("glm")) {
      if (options.onlyProvider === "glm") throw new Error(glmKey ? "GLM probe failed" : "GLM key not configured");
      return null;
    }
    let lastGlmError = null;
    for (let attempt = 0; attempt < callAttempts; attempt += 1) {
      try {
        const res = await withTimeout(sendPost(GLM_URL, {
          "Authorization": `Bearer ${glmKey}`
        }, {
          model: glmModel,
          messages: [{ role: "system", content: systemPrompt }, { role: "user", content: userPrompt }],
          max_tokens: maxTokens,
          temperature,
          thinking: GLM_THINKING,
        }), callTimeoutMs);
        return JSON.parse(res.body).choices[0].message.content.trim();
      } catch (e) {
        lastGlmError = e;
        if (noteProviderFailure("glm", e.message)) break;
        if (isTransient(e.message) && attempt < callAttempts - 1) { await sleep(800 * 2 ** attempt); continue; }
        console.error("GLM generateText failed:", e.message);
        break;
      }
    }
    if (options.onlyProvider === "glm") throw lastGlmError || new Error("GLM probe failed");
    return null;
  };

  const tryAnthropic = async () => {
    if (!anthropicKey || options.skipAnthropic === true || providerParked("anthropic")) return null;
    for (let attempt = 0; attempt < callAttempts; attempt += 1) {
      try {
        const payload = {
          model: anthropicModel,
          max_tokens: maxTokens,
          system: systemPrompt,
          messages: [{ role: "user", content: userPrompt }],
        };
        if (!/^claude-(?:sonnet|fable|mythos)-5\b/.test(anthropicModel)) payload.temperature = temperature;
        const res = await withTimeout(sendPost("https://api.anthropic.com/v1/messages", {
          "x-api-key": anthropicKey,
          "anthropic-version": "2023-06-01"
        }, payload), callTimeoutMs);
        return JSON.parse(res.body).content[0].text.trim();
      } catch (e) {
        if (noteProviderFailure("anthropic", e.message)) break;
        if (isTransient(e.message) && attempt < callAttempts - 1) { await sleep(800 * 2 ** attempt); continue; }
        console.error("Anthropic (Haiku) generateText failed:", e.message);
        break;
      }
    }
    return null;
  };

  const tryOpenai = async () => {
    if (!openaiKey || options.skipOpenai === true || providerParked("openai")) return null;
    try {
      if (/^gpt-5\./.test(openaiModel)) {
        const res = await withTimeout(sendPost("https://api.openai.com/v1/responses", {
          "Authorization": `Bearer ${openaiKey}`
        }, {
          model: openaiModel,
          instructions: systemPrompt,
          input: userPrompt,
          max_output_tokens: Math.max(16, maxTokens),
        }), callTimeoutMs);
        const parsed = JSON.parse(res.body);
        const output = parsed.output_text || (parsed.output || []).flatMap((item) => item.content || []).find((item) => item.type === "output_text")?.text;
        if (output) return String(output).trim();
      } else {
        const res = await withTimeout(sendPost("https://api.openai.com/v1/chat/completions", {
          "Authorization": `Bearer ${openaiKey}`
        }, {
          model: openaiModel,
          messages: [{ role: "system", content: systemPrompt }, { role: "user", content: userPrompt }],
          max_tokens: maxTokens,
          temperature,
        }), callTimeoutMs);
        return JSON.parse(res.body).choices[0].message.content.trim();
      }
    } catch (e) {
      noteProviderFailure("openai", e.message);
      console.error("OpenAI generateText failed:", e.message);
    }
    return null;
  };

  const tryGemini = async () => {
    if (!geminiKey || options.skipGemini === true || providerParked("gemini")) return null;
    try {
      const res = await withTimeout(sendPost(`https://generativelanguage.googleapis.com/v1beta/models/${geminiModel}:generateContent?key=${geminiKey}`, {}, {
        contents: [{ role: "user", parts: [{ text: `${systemPrompt}\n\n${userPrompt}` }] }],
        generationConfig: { maxOutputTokens: maxTokens, temperature },
      }), callTimeoutMs);
      return JSON.parse(res.body).candidates[0].content.parts[0].text.trim();
    } catch (e) {
      noteProviderFailure("gemini", e.message);
      console.error("Gemini generateText failed:", e.message);
    }
    return null;
  };

  const tryGroq = async () => {
    if (!groqKey || options.skipGroq === true || providerParked("groq")) return null;
    try {
      const res = await withTimeout(sendPost("https://api.groq.com/openai/v1/chat/completions", {
        "Authorization": `Bearer ${groqKey}`
      }, {
        model: modelOverrides.groq || "llama-3.3-70b-versatile",
        messages: [{ role: "system", content: systemPrompt }, { role: "user", content: userPrompt }],
        max_tokens: maxTokens,
        temperature,
      }), callTimeoutMs);
      return JSON.parse(res.body).choices[0].message.content.trim();
    } catch (e) {
      noteProviderFailure("groq", e.message);
      console.error("Groq generateText failed:", e.message);
    }
    return null;
  };

  const runners = options.onlyProvider === "glm"
    ? [tryGlm]
    : options.cheapFirst === true
      ? [tryGemini, tryOpenai, tryAnthropic, tryGroq]
      : [tryAnthropic, tryOpenai, tryGemini, tryGroq, tryGlm]; // GLM last since 2026-12-15 (no balance)

  for (const run of runners) {
    const out = await run();
    if (out != null) return out;
  }
  return null;
}

// Best-effort fallback to the NotebookLM bridge (tools/notebooklm_bridge.py)
// when the local lexical search came up weak. Never throws, never retries —
// any failure (bridge not running, timeout, no notebook for this project,
// NotebookLM-side error) just returns null so the caller falls through to
// today's existing behavior unchanged. See workflows/notebooklm_sync.md §7.
async function tryNotebookLmFallback(project, question) {
  if (!project) return null;
  if (process.env.G2_NOTEBOOKLM_FALLBACK_ENABLED === "false") return null;
  const bridgeUrl = process.env.G2_NOTEBOOKLM_BRIDGE_URL?.trim()
    || `http://127.0.0.1:${process.env.G2_NOTEBOOKLM_BRIDGE_PORT?.trim() || "4810"}`;
  // Measured empirically across several real questions: chat.ask() round
  // trips through the bridge ranged ~14-22s end to end (browser-session
  // -backed API, not a plain key-auth call) -- the original 5-8s plan
  // estimate was a guess, this is the real, noticeably-wider range. 28s
  // gives margin above the worst measured case without being open-ended.
  // This only runs when the local LLM already decided it didn't know the
  // answer, so the added latency lands on an already-degraded case, not
  // the common path.
  const budgetMs = Number(process.env.G2_NOTEBOOKLM_FALLBACK_TIMEOUT_MS) || 28000;
  // NotebookLM auto-picks the answer language from the signed-in Google account
  // locale, not the source content — an account set to French returns French
  // answers/sumexamples even for English sources. Pin the spoken answer language
  // explicitly so "Hey Even" stays in Portuguese regardless of account locale.
  // Override with G2_NOTEBOOKLM_ANSWER_LANG (e.g. "English") if desired.
  const answerLang = process.env.G2_NOTEBOOKLM_ANSWER_LANG?.trim() || "português do Brasil";
  const askText = `${question}\n\n(Responda em ${answerLang}.)`;
  try {
    const res = await withTimeout(
      postRequest(`${bridgeUrl}/v1/ask`, {}, { project, question: askText }),
      budgetMs
    );
    const parsed = JSON.parse(res.body);
    if (!parsed.ok || !parsed.answer || !String(parsed.answer).trim()) return null;
    return parsed;
  } catch (e) {
    console.error("NotebookLM bridge fallback skipped:", e.message);
    return null;
  }
}

function broadProductAnswer() {
  // Product knowledge belongs to the user vault, never bundled application code.
  return null;
}

// Trim a full answer down to a glasses-friendly short answer: first sentence
// (or first line), hard-capped. Never includes the "Fontes:" tail.
function shortAnswerFor(answer, maxLen = 180) {
  const main = String(answer || "").split(/\n---\n/)[0].trim();
  const firstBlock = main.split(/\n{2,}/)[0].replace(/\s+/g, " ").trim();
  const sentence = firstBlock.match(/^.{20,}?[.!?](\s|$)/);
  const short = (sentence ? sentence[0] : firstBlock).trim();
  return short.length > maxLen ? `${short.slice(0, maxLen - 1)}…` : short;
}

// Structured variant: same pipeline as answerKnowledgeQuestion but returns
// { answer, shortAnswer, sourceType, sources, latencyMs, fallbackUsed } so the
// Pesquisa UIs (web/iPhone/G2) can show source type + latency without parsing
// the answer string. answerKnowledgeQuestion below stays the string API used
// by the meeting QA engine and the CLI.
/**
 * Normalize a caller-supplied answer language to one this module can honour.
 *
 * Returns null for anything unsupported so the caller falls back to the
 * question-language heuristic rather than being silently forced into a
 * language the prompts have no wording for.
 */
function normalizeAnswerLanguage(value) {
  const clean = String(value || "").trim().toLowerCase().split(/[-_]/)[0];
  return ["pt", "en", "fr"].includes(clean) ? clean : null;
}

async function answerKnowledgeQuestionDetailed(question, options = {}) {
  const latencyMs = {};
  const t0 = Date.now();
  const evenAi = getEvenAiConfig();
  const deep = options.deep === true || isDeepAnswerRequest(question, evenAi);
  const complex = deep || isComplexQuestion(question, evenAi);
  const preLlmDeadline = deep ? t0 + 60000 : t0 + Number(evenAi.max_pre_llm_ms || 3000);
  const chain = [];
  let preLlmExceeded = false;
  const queryId = `q_${t0.toString(36)}_${Math.floor(Math.random() * 1e6).toString(36)}`;
  const detailed = (answer, sourceType, sources = [], fallbackUsed = false) => {
    latencyMs.total = Date.now() - t0;
    return {
      answer,
      shortAnswer: shortAnswerFor(answer),
      sourceType,
      sources,
      latencyMs,
      fallbackUsed,
      queryId,
      deep,
      chain,
      budget: {
        maxPreLlmMs: deep ? null : Number(evenAi.max_pre_llm_ms || 3000),
        withinBudget: deep ? true : !preLlmExceeded,
      },
    };
  };

  const query = stripTransportMetadata(question);
  const cleaned = String(query || "").replace(/^(buscar|procure)\s+no\s+vault\s*/i, "").replace(/^vault\s*/i, "");

  const actualQuestion = actualQuestionFromEnvelope(cleaned);

  const rawQuery = String(actualQuestion || "").toLowerCase();
  let mode = options.mode || "live";
  if (options.strictMode === true) {
    mode = "strict";
  } else if (options.fullVault === true || /\b(procure em tudo|inclua rascunhos|busque nos imports|pesquise no vault completo|buscar no vault completo|tudo|rascunhos|completo)\b/i.test(rawQuery)) {
    mode = "full";
  } else if (/\b(example claire|secondary)\b/i.test(rawQuery)) {
    mode = "full";
  }

  const tSearch = Date.now();
  // Retrieve with the user's actual question, not the prepended memory/history
  // transport context. Feeding that whole envelope into lexical ranking diluted
  // exact Obsidian matches and unnecessarily triggered NotebookLM.
  const results = searchAll(actualQuestion, { ...options, mode, rawQuery: rawQuery, limit: options.limit || 4 });
  const manifest = loadManifest(options.root);
  const manifestText = manifestSummary(manifest);
  latencyMs.vaultSearch = Date.now() - tSearch;
  chain.push({ step: "vault_lexical", ms: latencyMs.vaultSearch, results: results.length });
  if (!deep && Date.now() > preLlmDeadline) preLlmExceeded = true;
  const sourceRefs = results.map((r) => ({
    title: r.title,
    project: r.project || null,
    ref: r.ref,
    origin: r.origin,
    status: r.status || null,
    canonical: r.canonical === true,
  }));

  const combined = [];
  const sourceList = [];
  for (const r of results) {
    const bodyContent = r.body.length > 3000 ? r.body.slice(0, 3000) + "... [conteúdo truncado]" : r.body;
    const tag = r.origin === "obsidian" ? "Obsidian Note" : "Catalog Document";
    combined.push(`[${tag}] ${r.title}${r.project ? ` (${r.project})` : ""}\nContent: ${bodyContent}`);
    sourceList.push(`- [${r.project || (r.origin === "obsidian" ? "Obsidian" : "Work")}] ${r.title}`);
  }

  const contextStr = combined.length ? combined.slice(0, 4).join("\n\n") : "";
  const hasKeys = getApiKey("glm") || getApiKey("anthropic") || getApiKey("openai") || getApiKey("gemini");

  // Follow the language of the question. Product names such as Checkout or
  // Atlas are not language signals and must not flip a Portuguese question
  // into English.
  //
  // `options.answerLanguage` overrides the heuristic entirely. Some callers do
  // not have a question in the usual sense: the Meeting QA Copilot passes a
  // FRAGMENT OF THE LIVE TRANSCRIPT, so the heuristic was reading the language
  // of whoever happened to be speaking — and, worse, a short opening fragment
  // matches neither word list and fell through to the `pt` default. That is why
  // the Copilot answered in Portuguese at the start of an English meeting and
  // only switched once enough English had accumulated to trip `looksEnglish`.
  // Those callers know the answer language up front and say so.
  const forcedLang = normalizeAnswerLanguage(options.answerLanguage);
  let targetLang = forcedLang || "pt";
  const explicitEnglish = /\b(in english|answer in english|responda em ingles|responda em inglês)\b/i.test(cleaned);
  const looksEnglish = /\b(what|why|how|when|where|which|explain|summarize|tell me|is|are|does)\b/i.test(cleaned)
    && !/\b(o que|por que|porque|como|quando|onde|qual|quais|explique|resuma|me diga|e|é|sao|são)\b/i.test(cleaned);
  const explicitFrench = /\b(en francais|en français|réponds en français|reponda em frances|responda em francês)\b/i.test(cleaned);
  const looksFrench = /\b(quoi|pourquoi|comment|quand|ou|où|quel|quelle|explique|resume|résume|est|sont)\b/i.test(cleaned)
    && !/\b(o que|por que|como|quando|onde|qual|quais)\b/i.test(cleaned);
  // A forced language is a decision, not a hint — the heuristic may not undo it.
  if (!forcedLang) {
    if (explicitEnglish || looksEnglish) {
      targetLang = "en";
    } else if (explicitFrench || looksFrench) {
      targetLang = "fr";
    }
  }

  // Step 1b: NotebookLM comes BEFORE any LLM call (personal knowledge first),
  // but under a strict budget: in normal mode it may only use what is left of
  // the pre-LLM window (max_pre_llm_ms). The bridge usually takes 14-22s, so
  // in practice normal-mode questions skip it (marked timed_out/skipped) and
  // only deep-answer requests wait the full notebooklm_deep_timeout_ms.
  {
    const candidateProjectEarly = options.project || results[0]?.project || null;
    const remaining = preLlmDeadline - Date.now();
    const nlmBudget = deep
      ? Number(evenAi.notebooklm_deep_timeout_ms || 28000)
      : Math.min(Number(evenAi.notebooklm_timeout_ms || 1500), remaining);
    const strongLexical = Number(results[0]?.norm || 0) >= 0.75
      && String(results[0]?.body || "").trim().length >= 200;
    if (candidateProjectEarly && !strongLexical && nlmBudget > 200) {
      const tNlm = Date.now();
      const previousBudget = process.env.G2_NOTEBOOKLM_FALLBACK_TIMEOUT_MS;
      process.env.G2_NOTEBOOKLM_FALLBACK_TIMEOUT_MS = String(nlmBudget);
      let nlmEarly = null;
      try {
        nlmEarly = await tryNotebookLmFallback(candidateProjectEarly, cleaned);
      } finally {
        if (previousBudget === undefined) delete process.env.G2_NOTEBOOKLM_FALLBACK_TIMEOUT_MS;
        else process.env.G2_NOTEBOOKLM_FALLBACK_TIMEOUT_MS = previousBudget;
      }
      latencyMs.notebooklm = Date.now() - tNlm;
      chain.push({
        step: "notebooklm",
        ms: latencyMs.notebooklm,
        status: nlmEarly ? "answered" : (latencyMs.notebooklm >= nlmBudget - 50 ? "timed_out" : "no_answer"),
        budgetMs: nlmBudget,
      });
      if (nlmEarly) {
        const citationNote = nlmEarly.citations > 0 ? `${nlmEarly.citations} citação(ões) na base.` : "";
        return detailed(
          `${nlmEarly.answer.trim()}\n---\nFontes (NotebookLM — ${candidateProjectEarly}): ${citationNote}`.trimEnd(),
          "notebooklm",
          [{ title: `NotebookLM (${candidateProjectEarly})`, origin: "notebooklm", citations: nlmEarly.citations || 0 }],
          true,
        );
      }
    } else if (candidateProjectEarly && !strongLexical) {
      chain.push({ step: "notebooklm", status: "skipped_budget", budgetMs: nlmBudget });
    }
  }

  // Step 1: Query local vault RAG context if matches exist
  if (contextStr && hasKeys) {
    // A strong lexical hit decides which files are relevant; it does not itself
    // answer the question. Always pass those file contents through synthesis so
    // the user receives an analysed answer rather than a raw title/snippet.
    const tLlm = Date.now();
    let answer = null;
    let vaultLlmTimedOut = false;
    try {
      // Keep enough of the global 28s search budget available for a useful,
      // honest Vault fallback. Provider-level retries can otherwise consume the
      // entire budget and leave the G2 HUD stuck until it reports a timeout.
      if (complex) {
        answer = await withTimeout(callComplexLlm(cleaned, contextStr, manifestText, targetLang), Number(evenAi.complex_llm_timeout_ms || 20000));
        chain.push({ step: "complex_llm", ms: Date.now() - tLlm, status: answer ? "answered" : "no_answer" });
      }
      if (!answer) {
        answer = await withTimeout(callLlm(cleaned, contextStr, manifestText, targetLang), Number(evenAi.fast_llm_timeout_ms || 8000));
        chain.push({ step: "fast_llm", ms: Date.now() - tLlm, status: answer ? "answered" : "no_answer" });
      }
    } catch (error) {
      vaultLlmTimedOut = /timeout/i.test(String(error?.message || error));
      chain.push({ step: complex ? "complex_llm" : "fast_llm", ms: Date.now() - tLlm, status: vaultLlmTimedOut ? "timed_out" : "error" });
    }
    latencyMs.llm = Date.now() - tLlm;
    if (answer) {
      const usedContext = answer.includes("[USE_CONTEXT]");
      const clean = answer.replace("[USE_CONTEXT]", "").trim();
      if (usedContext && sourceList.length > 0) {
        return detailed(
          `${clean}\n---\nFontes:\n${sourceList.slice(0, 3).join("\n")}`,
          "vault",
          sourceRefs.slice(0, 3),
        );
      }
    }
    if (vaultLlmTimedOut && results.length) {
      const best = results[0];
      const snippet = String(best.body || "").replace(/\s+/g, " ").trim().slice(0, 420);
      return detailed(
        `Melhor resultado no Vault: ${best.title}${snippet ? `\n${snippet}${String(best.body || "").length > 420 ? "…" : ""}` : ""}`,
        "vault",
        sourceRefs.slice(0, 1),
      );
    }
  }

  // Step 2 (NotebookLM) now runs BEFORE the LLM under the pre-LLM budget — see
  // Step 1b above. Official Even AI cannot be called from the PC provider (it
  // lives on the phone), so it is recorded as unavailable instead of faked.
  chain.push({ step: "even_ai_fallback", status: evenAi.even_ai_fallback_status || "unavailable_from_pc_provider" });

  // Step 3: Third Fallback - general chat request using LLM knowledge
  if (hasKeys) {
    const generalSystemPrompt = targetLang === "en"
      ? "You are a helpful and intelligent chat AI. Answer the user's question clearly, naturally, and directly in English."
      : (targetLang === "fr"
        ? "Vous êtes une IA de chat utile et intelligente. Répondez à la question de l'utilisateur de manière claire, naturelle et directe en français."
        : "Você é uma IA de chat útil e inteligente. Responda à pergunta do usuário de forma clara, natural e direta em português brasileiro, como se estivesse em um chat normal de IA.");
    const tGeneral = Date.now();
    let answer = null;
    if (complex) {
      answer = await callComplexLlm(cleaned, "", manifestText, targetLang);
    }
    if (!answer) {
      answer = await generateText(generalSystemPrompt, cleaned, { maxTokens: complex ? 700 : 400 });
    }
    latencyMs.llmGeneral = Date.now() - tGeneral;
    chain.push({ step: "general_llm", ms: latencyMs.llmGeneral, status: answer ? "answered" : "no_answer", tier: complex ? "complex" : "fast" });
    if (answer) {
      return detailed(`${answer.trim()}\n---\nFontes: Chat IA Geral (Fallback)`, "ai", [], true);
    }
  }

  if (!results.length) {
    const configHint = [
      getApiKey("glm") ? null : "GLM_API_KEY",
      getApiKey("anthropic") ? null : "ANTHROPIC_API_KEY",
      getApiKey("openai") ? null : "OPENAI_API_KEY",
      getApiKey("gemini") ? null : "GEMINI_API_KEY",
    ].filter(Boolean).join(" / ");
    if (configHint) {
      return detailed(
        `Vault: nenhum conhecimento encontrado para esta query.\nDica: configure ${configHint} em System → Configuration & Secrets para habilitar respostas com IA.`,
        "none",
      );
    }
    return detailed("Vault: nenhum conhecimento encontrado.\nRevise ou importe notas primeiro.", "none");
  }

  const askForSources = /\b(fontes|sources|referencias|referência|links|origem|de onde)\b/i.test(cleaned);
  if (askForSources) {
    const listStr = results.slice(0, 3).map((r, i) => {
      return `${i + 1}. Título: ${r.title}\n   Caminho: ${r.ref}\n   Tipo: ${r.type || "nota"}\n   Status: ${r.status || "canonico"}`;
    }).join("\n\n");
    return detailed(`Fontes encontradas no cofre:\n\n${listStr}`, "vault", sourceRefs.slice(0, 3));
  }

  if (!hasKeys) {
    const best = results[0];
    const snippet = best.body ? best.body.slice(0, 280).replace(/\n+/g, " ").trim() : "";
    const ellipsis = best.body && best.body.length > 280 ? "…" : "";
    return detailed(
      `Vault: configure uma credencial de IA em System → Configuration & Secrets para habilitar respostas com IA.\n\n` +
      `Melhor resultado encontrado: ${best.title}\n${snippet}${ellipsis}`,
      "vault",
      sourceRefs.slice(0, 1),
    );
  }

  return detailed(
    "Encontrei material relacionado no vault, mas não consegui gerar uma resposta confiável agora. Tente novamente em instantes.",
    "none",
    sourceRefs.slice(0, 3),
  );
}

// String API kept for the meeting QA engine, the CLI, and every existing caller.
async function answerKnowledgeQuestion(question, options = {}) {
  const result = await answerKnowledgeQuestionDetailed(question, options);
  return result.answer;
}

function runCli(argv) {
  const args = argv.slice(2);
  const command = args[0] || "index";
  if (command === "index") {
    const index = indexVault();
    console.log(JSON.stringify({ vault: vaultPath(), documents: index.documents.length, generated_at: index.generated_at }, null, 2));
    return;
  }
  if (command === "search") {
    let mode = "live";
    if (args.includes("--mode")) {
      const modeIdx = args.indexOf("--mode");
      if (modeIdx >= 0 && modeIdx < args.length - 1) {
        mode = args[modeIdx + 1];
      }
    } else if (args.includes("--include-drafts")) {
      mode = "full";
    }
    const query = args.slice(1).filter((arg, i) => arg !== "--include-drafts" && arg !== "--mode" && args[i] !== "--mode").join(" ");
    const results = searchKnowledge(query, { mode });
    console.log(results.length ? results.map((result) => `${result.score}\t${result.path}\t${result.title}\n  ${result.snippet}`).join("\n") : "Nenhum resultado.");
    return;
  }
  if (command === "ask") {
    let mode = "live";
    if (args.includes("--mode")) {
      const modeIdx = args.indexOf("--mode");
      if (modeIdx >= 0 && modeIdx < args.length - 1) {
        mode = args[modeIdx + 1];
      }
    }
    const query = args.slice(1).filter((arg, i) => arg !== "--mode" && args[i] !== "--mode").join(" ");
    answerKnowledgeQuestion(query, { mode }).then(console.log).catch(console.error);
    return;
  }
  if (command === "searchall") {
    let mode = "live";
    if (args.includes("--mode")) {
      const modeIdx = args.indexOf("--mode");
      if (modeIdx >= 0 && modeIdx < args.length - 1) {
        mode = args[modeIdx + 1];
      }
    } else if (args.includes("--include-drafts")) {
      mode = "full";
    }
    const query = args.slice(1).filter((arg, i) => arg !== "--include-drafts" && arg !== "--mode" && args[i] !== "--mode").join(" ");
    const results = searchAll(query, { mode });
    console.log(results.length ? results.map((r) => `${r.norm.toFixed(2)}\t[${r.origin}] ${r.ref}\t${r.title}`).join("\n") : "Nenhum resultado.");
    return;
  }
  if (command === "manifest") {
    const manifest = loadManifest() || buildManifest(indexVault());
    console.log(JSON.stringify(manifest, null, 2));
    return;
  }
  console.error("Usage: knowledge_vault.js index|search <query> [--mode live|strict|full]|searchall <query> [--mode live|strict|full]|ask <query> [--mode live|strict|full]|manifest");
  process.exitCode = 2;
}

if (require.main === module) runCli(process.argv);

async function translateText(text, targetLang) {
  const langNames = {
    pt: "português do Brasil",
    en: "inglês",
    fr: "francês"
  };
  const langName = langNames[targetLang] || "português do Brasil";
  const systemPrompt = `Você é um tradutor especialista de altíssima qualidade. Traduza o texto fornecido para o idioma ${langName}. Retorne APENAS o texto traduzido final, sem comentários, introduções ou aspas. Se o texto já estiver nesse idioma, retorne-o idêntico.`;
  return generateText(systemPrompt, text, { maxTokens: 4000, temperature: 0.1 });
}

module.exports = {
  actualQuestionFromEnvelope,
  answerKnowledgeQuestion,
  answerKnowledgeQuestionDetailed,
  normalizeAnswerLanguage,
  callComplexLlm,
  getEvenAiConfig,
  isDeepAnswerRequest,
  isComplexQuestion,
  invalidateIndexCache,
  primeIndexCache,
  // Exported so the index warmer can compute a cheap change signature over
  // exactly the file set indexVault walks. Duplicating the walk there would let
  // the two drift, and a signature covering a different set than the index is
  // worse than no signature at all.
  walkMarkdown,
  indexCacheAgeMs,
  touchIndexCache,
  buildManifest,
  generateText,
  // Account-level provider failures (no credit, bad key) park that provider.
  providerParked,
  noteProviderFailure,
  aiProviderParking,
  clearProviderParking,
  getApiKey,
  clearApiKeyCache,
  indexVault,
  isKnowledgeQuery,
  loadManifest,
  manifestSummary,
  parseFrontmatter,
  searchAll,
  searchKnowledge,
  tryNotebookLmFallback,
  translateText,
  vaultPath,
};

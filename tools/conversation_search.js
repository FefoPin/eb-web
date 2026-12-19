/**
 * conversation_search.js — "where did I already talk about X?"
 *
 * Searches every conversation note under the capture providers' folders
 * (ChatGPT, Claude, Antigravity, Claude Code — live captures AND the older
 * export imports in processed/ / Processados/) and answers grouped by where the
 * conversation happened, with the passages that matched.
 *
 * Matching is forgiving on purpose, because people remember topics, not
 * spellings: case and accents are ignored, and a term also matches when the
 * note splits it with spaces or punctuation ("mxbox" finds "MX Box", "MX-Box").
 * Every term must match (AND); when nothing matches every term, the best
 * partial matches are returned and flagged `partial`.
 *
 * The folded text of every note is cached in memory (one-byte strings, ~the
 * size of the transcripts) and refreshed by mtime at most once a minute, so a
 * search after the first is a scan of memory, not of OneDrive.
 */

"use strict";

const fs = require("fs");
const path = require("path");

const writer = require("./conversation_capture_writer");
const { parseTranscript } = require("./conversation_digest");

const VAULT_ROOT = writer.VAULT_ROOT;
const SKIP_DIRS = new Set(["notebooklm_packs", "raw", "_summaries", "summaries"]);
const RESCAN_MS = 60 * 1000;
const MAX_NOTE_CHARS = 400000; // a pathological note must not dominate memory

// ---------------------------------------------------------------------------
// Text helpers.
// ---------------------------------------------------------------------------

const MARKS = /[̀-ͯ]/g;
// Anything still non-ASCII after folding (emoji, curly quotes) becomes a space:
// terms are [a-z0-9] anyway, and an all-ASCII string is stored one byte per
// character, which halves the cache.
const NON_ASCII = /[^\x00-\x7f]/g;

function fold(text) {
  return String(text || "").normalize("NFD").replace(MARKS, "").toLowerCase().replace(NON_ASCII, " ");
}

/** Fold while keeping a map from folded index → original index (for snippets). */
function foldWithMap(text) {
  const src = String(text || "");
  let out = "";
  const map = [];
  for (let i = 0; i < src.length; i += 1) {
    const f = src[i].normalize("NFD").replace(MARKS, "").toLowerCase().replace(NON_ASCII, " ");
    for (let k = 0; k < f.length; k += 1) map.push(i);
    out += f;
  }
  return { out, map };
}

function terms(query) {
  const seen = new Set();
  return fold(query)
    .split(/[^a-z0-9]+/)
    .filter((t) => t.length >= 2 && !seen.has(t) && seen.add(t))
    .slice(0, 8);
}

function escapeRe(s) {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** "mxbox" → /m[\s\-_./]?x[\s\-_./]?b…/g — a term that tolerates separators. */
function flexRegex(term) {
  if (term.length < 4) return new RegExp(`\\b${escapeRe(term)}`, "g");
  return new RegExp(term.split("").map(escapeRe).join("[\\s\\-_./]?"), "g");
}

function countMatches(text, re, cap = 50) {
  re.lastIndex = 0;
  let n = 0;
  while (n < cap && re.exec(text)) n += 1;
  return n;
}

function frontmatter(body) {
  const m = String(body).match(/^---\r?\n([\s\S]*?)\r?\n---/);
  const out = {};
  if (!m) return out;
  for (const line of m[1].split(/\r?\n/)) {
    const kv = line.match(/^([A-Za-z_]+):\s*(.*)$/);
    if (!kv) continue;
    out[kv[1]] = kv[2].replace(/^"(.*)"$/, "$1").trim();
  }
  return out;
}

/** Old exports store epoch seconds as a string ("1779955344.573081"). */
function isoOf(value) {
  const v = String(value || "").trim();
  if (!v) return null;
  if (/^\d{9,11}(\.\d+)?$/.test(v)) return new Date(Number(v) * 1000).toISOString();
  const t = Date.parse(v);
  return Number.isFinite(t) ? new Date(t).toISOString() : null;
}

// ---------------------------------------------------------------------------
// Corpus cache.
// ---------------------------------------------------------------------------

const cache = { docs: new Map(), scannedAt: 0, building: null, usedAt: 0 };

// The cache is only worth its memory while someone is searching: drop it after
// 20 idle minutes (the next search rebuilds it in ~2 s).
const IDLE_DROP_MS = 20 * 60 * 1000;
const idleTimer = setInterval(() => {
  if (!cache.building && cache.docs.size && Date.now() - cache.usedAt > IDLE_DROP_MS) {
    cache.docs.clear();
    cache.scannedAt = 0;
  }
}, 5 * 60 * 1000);
if (idleTimer.unref) idleTimer.unref();

function providerDirs(providers = writer.PROVIDERS) {
  return Object.entries(providers).map(([provider, cfg]) => ({ provider, dir: cfg.base_dir }));
}

function listNotes(dir) {
  const out = [];
  const walk = (d, depth) => {
    let entries;
    try {
      entries = fs.readdirSync(d, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      if (e.isDirectory()) {
        if (depth < 3 && !SKIP_DIRS.has(e.name.toLowerCase()) && !e.name.startsWith(".")) walk(path.join(d, e.name), depth + 1);
      } else if (e.isFile() && e.name.endsWith(".md")) {
        out.push(path.join(d, e.name));
      }
    }
  };
  walk(dir, 0);
  return out;
}

function loadDoc(provider, file, stat) {
  const body = fs.readFileSync(file, "utf8");
  const fm = frontmatter(body);
  // Only conversation notes; sumexamples and indexes in the same folders are not.
  if (!fm.title && !fm.conversation_id && !fm.source_id) return null;
  const messages = parseTranscript(body);
  const transcript = messages.length ? messages.map((m) => m.text).join("\n\u0001\n") : body;
  const firstUser = messages.find((m) => m.role === "user");
  const title = fm.title || path.basename(file, ".md");
  const project = fm.topic_project || fm.ai_project || fm.project_name || "";
  return {
    provider,
    file,
    rel: path.relative(VAULT_ROOT, file).split(path.sep).join("/"),
    mtimeMs: stat.mtimeMs,
    id: fm.conversation_id || fm.source_id || file,
    title,
    project: /^(ChatGPT_|Sem projeto|ChatGPT Import)/.test(project) ? "" : project,
    updatedAt: isoOf(fm.updated_at) || isoOf(fm.last_synced_at) || isoOf(fm.captured_at) || isoOf(fm.created_at) || new Date(stat.mtimeMs).toISOString(),
    sourceUrl: fm.source_url || "",
    messageCount: Number(fm.message_count) || messages.length,
    firstQuestion: firstUser ? firstUser.text.replace(/\s+/g, " ").slice(0, 220) : "",
    foldedTitle: fold(`${title} ${project}`),
    folded: fold(transcript.slice(0, MAX_NOTE_CHARS)),
  };
}

/** Refreshes the cache (cheap when nothing changed). Yields between files. */
async function refresh({ providers, force = false } = {}) {
  if (cache.building) return cache.building;
  if (!force && Date.now() - cache.scannedAt < RESCAN_MS) return cache;
  cache.building = (async () => {
    const seen = new Set();
    let n = 0;
    for (const { provider, dir } of providerDirs(providers)) {
      for (const file of listNotes(dir)) {
        seen.add(file);
        let stat;
        try {
          stat = fs.statSync(file);
        } catch {
          continue;
        }
        const hit = cache.docs.get(file);
        if (hit !== undefined && hit && hit.mtimeMs === stat.mtimeMs) continue;
        if (hit === null && cache.docs.get(`${file}#mtime`) === stat.mtimeMs) continue;
        try {
          const doc = loadDoc(provider, file, stat);
          cache.docs.set(file, doc);
          if (!doc) cache.docs.set(`${file}#mtime`, stat.mtimeMs);
        } catch {
          /* unreadable note: skip it this round */
        }
        n += 1;
        if (n % 25 === 0) await new Promise((r) => setImmediate(r));
      }
    }
    for (const key of [...cache.docs.keys()]) {
      const base = key.endsWith("#mtime") ? key.slice(0, -6) : key;
      if (!seen.has(base)) cache.docs.delete(key);
    }
    cache.scannedAt = Date.now();
    return cache;
  })().finally(() => {
    cache.building = null;
  });
  return cache.building;
}

function documents() {
  const out = [];
  for (const [key, doc] of cache.docs) if (doc && !key.endsWith("#mtime")) out.push(doc);
  // The same conversation can exist as an old export AND a live capture: keep
  // the most recently updated copy.
  const byId = new Map();
  for (const d of out) {
    const k = `${d.provider}:${d.id}`;
    const prev = byId.get(k);
    if (!prev || String(d.updatedAt) > String(prev.updatedAt)) byId.set(k, d);
  }
  return [...byId.values()];
}

// ---------------------------------------------------------------------------
// Search.
// ---------------------------------------------------------------------------

function snippetsFor(doc, regexes, max = 3) {
  let messages;
  try {
    messages = parseTranscript(fs.readFileSync(doc.file, "utf8"));
  } catch {
    return [];
  }
  const out = [];
  // What the person wrote says more about "what did I do about X" than the
  // assistant's answer, so user turns come first.
  const ordered = [...messages.filter((m) => m.role === "user"), ...messages.filter((m) => m.role !== "user")];
  for (const m of ordered) {
    if (out.length >= max) break;
    const text = m.text.replace(/\s+/g, " ");
    const { out: folded, map } = foldWithMap(text);
    let at = -1;
    let len = 0;
    for (const re of regexes) {
      re.lastIndex = 0;
      const hit = re.exec(folded);
      if (hit && (at < 0 || hit.index < at)) {
        at = hit.index;
        len = hit[0].length;
      }
    }
    if (at < 0) continue;
    const start = map[at] ?? 0;
    const end = at + len < map.length ? map[at + len] : text.length;
    const from = Math.max(0, start - 90);
    const to = Math.min(text.length, end + 150);
    out.push({
      role: m.role,
      text: `${from > 0 ? "…" : ""}${text.slice(from, to)}${to < text.length ? "…" : ""}`,
      match: [start - from + (from > 0 ? 1 : 0), end - start],
    });
  }
  return out;
}

/**
 * @returns {{query, terms, partial, total, providers:[{provider,label,count,conversations:[…]}]}}
 */
async function search(query, { limit = 30, providers, snippetMax = 3 } = {}) {
  const ts = terms(query);
  if (!ts.length) return { ok: false, error: "empty_query", query, terms: [], total: 0, providers: [] };
  cache.usedAt = Date.now();
  await refresh({ providers });
  const regexes = ts.map(flexRegex);
  const now = Date.now();

  const score = (doc, requireAll) => {
    let s = 0;
    let matched = 0;
    for (const re of regexes) {
      const inTitle = countMatches(doc.foldedTitle, re, 5);
      const inBody = countMatches(doc.folded, re, 40);
      if (inTitle || inBody) matched += 1;
      else if (requireAll) return null;
      s += inTitle * 12 + Math.min(inBody, 40) + (inBody ? 4 : 0);
    }
    if (!matched) return null;
    const age = Math.max(0, now - Date.parse(doc.updatedAt || 0)) / (24 * 3600 * 1000);
    s *= matched / regexes.length;
    s += Math.max(0, 6 - age / 30); // a little recency, never enough to beat relevance
    return { s, matched };
  };

  const docs = documents();
  let hits = [];
  for (const d of docs) {
    const r = score(d, true);
    if (r) hits.push({ doc: d, ...r });
  }
  let partial = false;
  if (!hits.length && regexes.length > 1) {
    partial = true;
    for (const d of docs) {
      const r = score(d, false);
      if (r) hits.push({ doc: d, ...r });
    }
  }
  hits.sort((a, b) => b.s - a.s);
  const total = hits.length;

  // "Where" counts every hit, not only the ones listed.
  const groups = new Map();
  for (const h of hits) {
    const p = h.doc.provider;
    if (!groups.has(p)) groups.set(p, { provider: p, label: writer.PROVIDERS[p]?.label || p, count: 0, projects: {}, conversations: [] });
    const g = groups.get(p);
    g.count += 1;
    if (h.doc.project) g.projects[h.doc.project] = (g.projects[h.doc.project] || 0) + 1;
  }
  for (const g of groups.values()) {
    g.projects = Object.entries(g.projects).sort((a, b) => b[1] - a[1]).slice(0, 4).map(([name, count]) => ({ name, count }));
  }

  for (const h of hits.slice(0, limit)) {
    const d = h.doc;
    groups.get(d.provider).conversations.push({
      title: d.title,
      project: d.project,
      updated_at: d.updatedAt,
      message_count: d.messageCount,
      source_url: d.sourceUrl,
      note: d.rel,
      first_question: d.firstQuestion,
      matched_terms: h.matched,
      score: Math.round(h.s * 10) / 10,
      snippets: snippetsFor(d, regexes, snippetMax),
    });
  }
  return {
    ok: true,
    query,
    terms: ts,
    partial,
    total,
    searched: docs.length,
    providers: [...groups.values()].sort((a, b) => b.count - a.count),
  };
}

module.exports = { search, refresh, fold, terms, flexRegex, isoOf, _cache: cache };

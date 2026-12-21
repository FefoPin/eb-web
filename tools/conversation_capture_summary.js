/**
 * conversation_capture_summary.js
 *
 * Builds a DAILY or WEEKLY digest of captured ChatGPT/Claude conversations,
 * grouped by project -> topic (conversation).
 *
 * Each conversation carries a real digest — o que foi perguntado, o que foi
 * respondido e o que considerar — produced by conversation_digest.js (LLM with a
 * deterministic extractive fallback) and cached by content hash.
 *
 * The DAILY summary is a ROLLING WINDOW, not a calendar-day filter: by default it
 * covers the last 36 hours. A calendar-day filter made the day's note read
 * "nenhuma conversa" whenever the browser sweep landed after the digest ran (or
 * before the day's conversations were swept at all). 36h always overlaps the
 * previous evening, so nothing falls between two runs.
 *
 * Every generated summary is archived as JSON under
 * 60_Diario/Resumos_IA/history/, which is what the cockpit calendar reads: past
 * days keep the digest they were generated with instead of being recomputed.
 *
 * CLI:
 *   node tools/conversation_capture_summary.js --daily  [YYYY-MM-DD] [--no-llm]
 *   node tools/conversation_capture_summary.js --weekly [YYYY-MM-DD] [--no-llm]
 *   node tools/conversation_capture_summary.js --backfill 30      (archive N days)
 */

const fs = require("fs");
const path = require("path");

const writer = require("./conversation_capture_writer");
const { createNoteCache } = require("./note_cache");
const digester = require("./conversation_digest");
const VAULT_ROOT = writer.VAULT_ROOT;
const SUMMARY_DIR = path.join(VAULT_ROOT, "60_Diario", "Resumos_IA");
const HISTORY_DIR = path.join(SUMMARY_DIR, "history");
const HISTORY_INDEX = path.join(HISTORY_DIR, "index.json");
// The user's own zone. "Paris" in the names below is historical.
const TIMEZONE = require("./user_timezone").userTimezone();

// "Everything from the last 36 hours" — the daily window the user asked for. It
// deliberately overlaps the previous day so a late sweep is never missed.
const DAY_WINDOW_HOURS = 36;
const WEEK_WINDOW_DAYS = 7;

// ---------------------------------------------------------------------------
// Parsing capture notes.
// ---------------------------------------------------------------------------

function parseFrontmatter(text) {
  const out = {};
  const m = text.match(/^---\n([\s\S]*?)\n---/);
  if (!m) return out;
  for (const line of m[1].split("\n")) {
    const kv = line.match(/^([a-z_][a-z0-9_]*):\s*(.*)$/i);
    if (!kv) continue;
    let v = kv[2].trim();
    if (v.startsWith('"') && v.endsWith('"')) v = v.slice(1, -1).replace(/\\"/g, '"').replace(/\\\\/g, "\\");
    out[kv[1]] = v;
  }
  return out;
}

// Pull the bullet items under a "## <heading>" section (until the next "## ").
function sectionBullets(text, heading) {
  const re = new RegExp(`##\\s*${heading}\\s*\\n([\\s\\S]*?)(?:\\n##\\s|$)`, "i");
  const m = text.match(re);
  if (!m) return [];
  return m[1]
    .split("\n")
    .map((l) => l.trim())
    .filter((l) => l.startsWith("- "))
    .map((l) => l.slice(2).trim())
    .filter((l) => l && !/^Nenhum candidato/i.test(l));
}

// Note format 2 hides "<!--t:ISO-->" at the start of each turn. It must never
// reach a reader: on 2026-10-14 the phone and glasses showed it verbatim.
const TIME_MARKER = /<!--t:[^>]*-->\s*/g;
function stripTimeMarkers(value) {
  return String(value || "").replace(TIME_MARKER, "").trim();
}

function firstUserQuestion(text) {
  const m = text.match(/\*\*Usuario:\*\*\s*(.+)/);
  return m ? stripTimeMarkers(m[1]).slice(0, 240) : "";
}

/**
 * Narrow one conversation to what happened inside a summary's window.
 *
 * The list line, the actions and the decisions used to come from the WHOLE
 * chat: "Breakfast Follow-up", continued on 2026-10-13, was listed under a
 * question from 2026-07-03, and its July action items were shown as today's.
 * Turns carry their time (note format 2); "[msg N]" bullets point at a turn.
 * A note without times keeps its last two exchanges, like the digest does.
 */
const UNTIMED_TAIL_TURNS = 4;
function scopeNoteToWindow(note, startMs, endMs) {
  let body = typeof note.body === "string" ? note.body : "";
  if (!body) {
    try { body = fs.readFileSync(path.join(VAULT_ROOT, note.output_file), "utf8"); } catch { return note; }
  }
  const messages = digester.parseTranscript(body);
  if (!messages.length) return note;
  const timed = messages.some((m) => m.ts > 0);
  const inside = new Set();
  if (timed) {
    messages.forEach((m, i) => { if (m.ts > 0 && m.ts >= startMs && m.ts <= endMs) inside.add(i); });
    // An answer inside the window keeps the question it answers.
    const first = inside.size ? Math.min(...inside) : -1;
    if (first > 0 && messages[first].role !== "user" && messages[first - 1].role === "user") inside.add(first - 1);
  } else {
    for (let i = Math.max(0, messages.length - UNTIMED_TAIL_TURNS); i < messages.length; i += 1) inside.add(i);
  }
  if (!inside.size) return note;
  const byTurn = (line) => {
    const m = String(line).match(/^\[msg (\d+)\]\s*/);
    return !m || inside.has(Number(m[1]) - 1);
  };
  const question = messages.find((m, i) => inside.has(i) && m.role === "user");
  return {
    ...note,
    firstQuestion: question ? stripTimeMarkers(question.text).slice(0, 240) : note.firstQuestion,
    actions: (note.actions || []).filter(byTurn),
    decisions: (note.decisions || []).filter(byTurn),
    window_turns: inside.size,
    window_approximate: !timed,
  };
}

// Built once: creating one of these for every note cost more than using it.
const PARIS_DAY = new Intl.DateTimeFormat("en-CA", { timeZone: TIMEZONE, year: "numeric", month: "2-digit", day: "2-digit" });
const PARIS_TIME = new Intl.DateTimeFormat("en-GB", { timeZone: TIMEZONE, hour: "2-digit", minute: "2-digit", hour12: false });

// Convert an ISO timestamp to the YYYY-MM-DD calendar day in Europe/Paris.
function parisDay(iso) {
  const ms = Date.parse(iso);
  if (Number.isNaN(ms)) return null;
  const parts = PARIS_DAY.formatToParts(new Date(ms));
  const y = parts.find((p) => p.type === "year").value;
  const mo = parts.find((p) => p.type === "month").value;
  const d = parts.find((p) => p.type === "day").value;
  return `${y}-${mo}-${d}`;
}

// HH:MM in Europe/Paris, for the per-conversation line in a summary.
function parisTime(iso) {
  const ms = Date.parse(iso);
  if (Number.isNaN(ms)) return "";
  return PARIS_TIME.format(new Date(ms));
}

// Minutes Europe/Paris is ahead of UTC at a given instant (+120 in summer).
function parisOffsetMinutes(atMs) {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: TIMEZONE, hour12: false,
    year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit",
  })
    .formatToParts(new Date(atMs))
    .reduce((acc, p) => { acc[p.type] = p.value; return acc; }, {});
  const asUtc = Date.UTC(Number(parts.year), Number(parts.month) - 1, Number(parts.day), Number(parts.hour) % 24, Number(parts.minute), Number(parts.second));
  return (asUtc - atMs) / 60000;
}

// Epoch ms of 23:59:59.999 Europe/Paris on the given calendar day.
function parisDayEndMs(dateStr) {
  // Whole seconds only: Intl.formatToParts drops milliseconds, so a fractional
  // instant would skew the offset and push the boundary into the next day.
  const guess = Date.parse(`${dateStr}T23:59:59Z`);
  if (Number.isNaN(guess)) return NaN;
  return guess - parisOffsetMinutes(guess) * 60000 + 999;
}

// Epoch ms of 00:00:00.000 Europe/Paris on the given calendar day.
function parisDayStartMs(dateStr) {
  const guess = Date.parse(`${dateStr}T00:00:00Z`);
  if (Number.isNaN(guess)) return NaN;
  return guess - parisOffsetMinutes(guess) * 60000;
}

// Shift a YYYY-MM-DD by whole days. Anchored at UTC noon so a DST transition can
// never round the result into the neighbouring day.
function shiftDay(dateStr, delta) {
  const ms = Date.parse(`${dateStr}T12:00:00Z`);
  if (Number.isNaN(ms)) return dateStr;
  return new Date(ms + delta * 24 * 3600 * 1000).toISOString().slice(0, 10);
}

// A summary date is used to build filenames — never let a request smuggle a path.
function isValidDate(value) {
  return /^\d{4}-\d{2}-\d{2}$/.test(String(value || ""));
}

const parsedNotes = createNoteCache({
  parse: (body, { provider, entry }) => {
    const fm = parseFrontmatter(body);
    return {
      provider,
      conversation_id: entry.conversation_id || fm.conversation_id,
      title: fm.title || entry.title || "(sem título)",
      topic_project: fm.topic_project || entry.topic_project || "Sem projeto",
      updated_at: fm.updated_at || "",
      captured_at: fm.captured_at || "",
      source_url: fm.source_url || "",
      output_file: entry.output_file,
      note_base: path.basename(entry.output_file, ".md"),
      message_count: Number(fm.message_count || entry.message_count || 0),
      content_hash: fm.content_hash || entry.content_hash || "",
      language: fm.language || "pt",
      firstQuestion: firstUserQuestion(body),
      actions: sectionBullets(body, "Acoes candidatas"),
      decisions: sectionBullets(body, "Decisoes candidatas"),
      day: parisDay(fm.updated_at),
      time: parisTime(fm.updated_at),
    };
  },
});

/** Every captured conversation: where its note is, and what makes it a different note. */
function captureEntries() {
  const items = [];
  for (const [provider, cfg] of Object.entries(writer.PROVIDERS)) {
    let state;
    try {
      state = JSON.parse(fs.readFileSync(cfg.state_file, "utf8"));
    } catch {
      continue;
    }
    for (const entry of Object.values(state.conversations || {})) {
      if (!entry.output_file) continue;
      const tag = [entry.content_hash, entry.title, entry.topic_project, entry.message_count, Object.keys(entry.message_times || {}).length].join("|");
      items.push({ file: path.join(VAULT_ROOT, entry.output_file), tag, context: { provider, entry } });
    }
  }
  return items;
}

function loadCaptureNotes() {
  const notes = [];
  for (const { file, tag, context } of captureEntries()) {
    let parsed;
    try {
      parsed = parsedNotes.get(file, tag, context);
    } catch {
      continue;
    }
    const { captured_at: capturedAt, ...note } = parsed;
    note.actions = [...note.actions];
    note.decisions = [...note.decisions];
    if (!note.updated_at) {
      note.updated_at = context.entry.last_synced_at || capturedAt || "";
      note.day = parisDay(note.updated_at);
      note.time = parisTime(note.updated_at);
    }
    notes.push(note);
  }
  return notes;
}

/** Read every note ahead of the first summary, without holding the thread. */
const warmCaptureNotes = () => parsedNotes.warm(captureEntries());

// ---------------------------------------------------------------------------
// Aggregation.
// ---------------------------------------------------------------------------

function groupByProject(notes) {
  const byProject = {};
  for (const n of notes) {
    (byProject[n.topic_project] = byProject[n.topic_project] || []).push(n);
  }
  // Sort projects by activity volume, conversations by message count.
  return Object.entries(byProject)
    .map(([project, items]) => ({
      project,
      count: items.length,
      conversations: items.sort((a, b) => b.message_count - a.message_count),
    }))
    .sort((a, b) => b.count - a.count);
}

function inWindow(notes, startMs, endMs) {
  return notes.filter((n) => {
    const ms = Date.parse(n.updated_at);
    return !Number.isNaN(ms) && ms >= startMs && ms <= endMs;
  });
}

function collect(windowNotes) {
  return {
    projects: groupByProject(windowNotes),
    actions: windowNotes.flatMap((n) => n.actions.map((a) => ({ project: n.topic_project, text: a, note_base: n.note_base }))),
    decisions: windowNotes.flatMap((n) => n.decisions.map((d) => ({ project: n.topic_project, text: d, note_base: n.note_base }))),
  };
}

/**
 * Daily summary over a ROLLING window that ends at the end of `dateStr` (or now,
 * when `dateStr` is today) and starts `windowHours` earlier — 36h by default.
 */
function summarizeDay(dateStr, notes = loadCaptureNotes(), options = {}) {
  const nowMs = Number(options.nowMs) || Date.now();
  const windowHours = Number(options.windowHours) || DAY_WINDOW_HOURS;
  const dayEnd = parisDayEndMs(dateStr);
  const end = Math.min(Number.isNaN(dayEnd) ? nowMs : dayEnd, nowMs);
  const start = end - windowHours * 3600 * 1000;
  const windowNotes = inWindow(notes, start, end).map((note) => scopeNoteToWindow(note, start, end));
  return {
    period: "day",
    date: dateStr,
    window_hours: windowHours,
    from: parisDay(new Date(start).toISOString()),
    to: dateStr,
    from_iso: new Date(start).toISOString(),
    to_iso: new Date(end).toISOString(),
    total: windowNotes.length,
    ...collect(windowNotes),
  };
}

function summarizeWeek(endDateStr, notes = loadCaptureNotes(), options = {}) {
  const nowMs = Number(options.nowMs) || Date.now();
  const days = Number(options.windowDays) || WEEK_WINDOW_DAYS;
  const dayEnd = parisDayEndMs(endDateStr);
  const end = Math.min(Number.isNaN(dayEnd) ? nowMs : dayEnd, nowMs);
  // Anchor the start on the calendar day, not on end-minus-N×24h: across a DST
  // change the fixed-duration subtraction lands an hour off and can label the
  // week as starting a day late.
  const startDay = shiftDay(endDateStr, -(days - 1));
  const start = parisDayStartMs(startDay);
  const windowNotes = inWindow(notes, start, end).map((note) => scopeNoteToWindow(note, start, end));
  return {
    period: "week",
    date: endDateStr,
    window_hours: days * 24,
    from: startDay,
    to: endDateStr,
    from_iso: new Date(start).toISOString(),
    to_iso: new Date(end).toISOString(),
    total: windowNotes.length,
    ...collect(windowNotes),
  };
}

// ---------------------------------------------------------------------------
// Digests: attach one "asked / answered / considerations" block per conversation.
// ---------------------------------------------------------------------------

/**
 * Fill summary.projects[].conversations[].digest. Uses the digest cache first, so
 * an already-summarized conversation costs nothing. With useLlm:false it stays
 * fully offline (deterministic extraction).
 */
// What every surface (note, EB-App, EB-Glasses) gets for one conversation.
// `exchanges` is every question with its own answer (digest v2); `summary` is
// what the whole conversation produced. asked/answered stay for older readers.
function digestView(entry) {
  const exchanges = Array.isArray(entry.exchanges)
    ? entry.exchanges.filter((e) => e && (e.question || e.answer)).map((e) => ({ question: String(e.question || ""), answer: String(e.answer || "") }))
    : [];
  return {
    asked: entry.asked || (exchanges[0] && exchanges[0].question) || "",
    answered: entry.answered || entry.summary || "",
    summary: entry.summary || entry.answered || "",
    exchanges,
    considerations: Array.isArray(entry.considerations) ? entry.considerations : [],
    mode: entry.mode || "extractive",
    version: Number(entry.version || 1),
  };
}

// The summary's own window: a daily digest covers the last 36 h of each chat,
// a weekly one the last 7 days — never the chat's whole history.
function summaryWindow(summary) {
  const from = Date.parse(summary && summary.from_iso);
  if (!Number.isFinite(from)) return null;
  const to = Date.parse(summary.to_iso);
  const label = summary.period === "week" ? "os últimos 7 dias" : `as últimas ${summary.window_hours || DAY_WINDOW_HOURS} horas`;
  return { from, to: Number.isFinite(to) ? to : Date.now(), label };
}

async function attachDigests(summary, options = {}) {
  const conversations = summary.projects.flatMap((p) => p.conversations);
  if (!conversations.length) return summary;
  const digests = await digester.buildDigests(conversations, {
    window: options.window === undefined ? summaryWindow(summary) : options.window,
    useLlm: options.useLlm !== false,
    refresh: options.refresh === true,
    concurrency: options.concurrency || 3,
    budgetMs: options.budgetMs || 90000,
    storeFile: options.storeFile,
  });
  for (const c of conversations) {
    const d = digests.get(digester.cacheKey(c));
    if (d) c.digest = digestView(d);
  }
  summary.digest_modes = conversations.reduce((acc, c) => {
    const mode = (c.digest && c.digest.mode) || "none";
    acc[mode] = (acc[mode] || 0) + 1;
    return acc;
  }, {});
  return summary;
}

/**
 * The synchronous, read-only half of attachDigests.
 *
 * EB-Mobile and EB-Display are served from a request path that cannot await an
 * LLM and must never write to the vault, so they used to get no digest at all —
 * every conversation arrived carrying only `firstQuestion`, which is why both
 * surfaces could show nothing but the question. The digests already exist on
 * disk (one LLM call each, cached forever against content_hash); this reads that
 * cache and nothing else. No network, no writes, no await.
 *
 * A conversation whose digest is missing or stale is reported in
 * `digest_coverage` rather than silently rendered as a bare question, so the
 * surfaces can say "summary still being written" instead of looking broken.
 */
function attachCachedDigests(summary, options = {}) {
  const conversations = (summary.projects || []).flatMap((p) => p.conversations || []);
  if (!conversations.length) {
    summary.digest_modes = {};
    summary.digest_coverage = { total: 0, withDigest: 0, pending: 0, llm: 0 };
    return summary;
  }
  const store = options.store || digester.loadStore(options.storeFile);
  let withDigest = 0;
  let llm = 0;
  let stale = 0;
  const window = options.window === undefined ? summaryWindow(summary) : options.window;
  for (const c of conversations) {
    let key = digester.cacheKey(c);
    let input = null;
    if (window) {
      try {
        input = digester.digestInputFromNote(c, window);
        key = digester.storeKey(c, input.signature);
      } catch { /* fall back to the whole-chat entry */ }
    }
    const entry = store.digests[key];
    // Still shown, but due a rebuild with the chat's earlier history.
    if (entry && input && digester.lacksContext(entry, input)) stale += 1;
    // A conversation that grew since it was digested gets a new content_hash;
    // showing the old digest for it would be quietly wrong, so it counts as
    // pending instead. A window entry is keyed by exactly the turns it covers,
    // so it is current by construction, the same rule buildDigest applies;
    // judging it by the whole chat's hash left it "pending" forever, since a
    // rebuild reuses it and never rewrites the hash.
    if (!entry) continue;
    if (!input && c.content_hash && entry.content_hash && entry.content_hash !== c.content_hash) continue;
    if (!entry.asked && !entry.answered) continue;
    c.digest = digestView(entry);
    withDigest += 1;
    if (entry.mode === "llm") llm += 1;
  }
  summary.digest_modes = conversations.reduce((acc, c) => {
    const mode = (c.digest && c.digest.mode) || "none";
    acc[mode] = (acc[mode] || 0) + 1;
    return acc;
  }, {});
  summary.digest_coverage = {
    total: conversations.length,
    withDigest,
    pending: conversations.length - withDigest,
    llm,
    stale,
  };
  return summary;
}

// How many conversations in this summary still lack an LLM-grade digest.
// A windowed summary is judged by its windowed entries: the whole-chat entry
// says nothing about whether this stretch was digested.
function pendingLlmDigests(summary, storeFile, options = {}) {
  const store = digester.loadStore(storeFile);
  const window = options.window === undefined ? summaryWindow(summary) : options.window;
  return summary.projects
    .flatMap((p) => p.conversations)
    .filter((c) => {
      if (window) {
        try {
          const input = digester.digestInputFromNote(c, window);
          const entry = store.digests[digester.storeKey(c, input.signature)];
          return !entry || entry.mode !== "llm" || digester.lacksContext(entry, input);
        } catch { /* judge by the whole-chat entry */ }
      }
      const entry = store.digests[digester.cacheKey(c)];
      return !entry || entry.mode !== "llm" || (c.content_hash && entry.content_hash !== c.content_hash);
    }).length;
}

// ---------------------------------------------------------------------------
// Rendering.
// ---------------------------------------------------------------------------

function renderConversation(n) {
  const when = n.time ? `, ${n.time}` : "";
  const lines = [`- **${n.title}** _(${n.provider}, ${n.message_count} msgs${when})_ — [[${n.note_base}]]`];
  const digest = n.digest || {};
  const exchanges = Array.isArray(digest.exchanges) ? digest.exchanges : [];
  if (exchanges.length) {
    // Every question with its own answer — not only the first one.
    if (digest.summary && exchanges.length > 1) lines.push(`    - Em resumo: ${digest.summary}`);
    exchanges.forEach((e, index) => {
      const label = exchanges.length > 1 ? ` ${index + 1}` : "";
      if (e.question) lines.push(`    - Pergunta${label}: ${e.question}`);
      if (e.answer) lines.push(`        - Resposta: ${e.answer}`);
    });
  } else {
    const asked = digest.asked || n.firstQuestion;
    if (asked) lines.push(`    - Perguntei: ${asked}`);
    if (digest.answered) lines.push(`    - Resposta: ${digest.answered}`);
  }
  const considerations = digest.considerations || [];
  if (considerations.length) {
    lines.push(`    - Considerações:`);
    for (const c of considerations) lines.push(`        - ${c}`);
  } else {
    for (const a of n.actions.slice(0, 2)) lines.push(`    - ▸ Ação: ${a}`);
    for (const d of n.decisions.slice(0, 2)) lines.push(`    - ✓ Decisão: ${d}`);
  }
  return lines.join("\n");
}

function renderSummaryMarkdown(summary) {
  const isWeek = summary.period === "week";
  const header = isWeek
    ? `# Resumo semanal de conversas IA — ${summary.from} a ${summary.to}`
    : `# Resumo do dia — ${summary.date}`;
  const windowLabel = isWeek
    ? `${summary.from} → ${summary.to}`
    : `últimas ${summary.window_hours || DAY_WINDOW_HOURS}h (${(summary.from_iso || "").slice(0, 16).replace("T", " ")} → ${(summary.to_iso || "").slice(0, 16).replace("T", " ")} UTC)`;
  const lines = [
    "---",
    `type: resumo-conversas-ia`,
    `period: ${summary.period}`,
    `date: "${summary.date}"`,
    `from: "${summary.from}"`,
    `window_hours: ${summary.window_hours || (isWeek ? WEEK_WINDOW_DAYS * 24 : DAY_WINDOW_HOURS)}`,
    `total_conversas: ${summary.total}`,
    `generated_at: "${new Date().toISOString()}"`,
    `tags: [resumo, conversas-ia, ${summary.period}]`,
    "---",
    "",
    header,
    "",
    `> ${summary.total} conversa(s) de ChatGPT/Claude — janela: ${windowLabel}. Cada conversa traz o que foi perguntado, o que foi respondido e o que considerar.`,
    "",
  ].filter((l) => l !== null);

  if (!summary.total) {
    lines.push("_Nenhuma conversa capturada neste período._", "");
  }
  for (const p of summary.projects) {
    lines.push(`## ${p.project} (${p.count})`, "");
    for (const n of p.conversations) lines.push(renderConversation(n));
    lines.push("");
  }
  if (summary.actions.length) {
    lines.push("## ▸ Ações candidatas do período", "");
    for (const a of summary.actions.slice(0, 40)) lines.push(`- [${a.project}] ${a.text} — [[${a.note_base}]]`);
    lines.push("");
  }
  if (summary.decisions.length) {
    lines.push("## ✓ Decisões candidatas do período", "");
    for (const d of summary.decisions.slice(0, 40)) lines.push(`- [${d.project}] ${d.text} — [[${d.note_base}]]`);
    lines.push("");
  }
  return lines.join("\n");
}

function atomicWrite(file, text) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmp, text, "utf8");
  fs.renameSync(tmp, file);
}

function writeSummaryNote(summary, opts = {}) {
  const dir = opts.summaryDir || SUMMARY_DIR;
  // The date reaches this from a query string; anything but YYYY-MM-DD would let
  // a caller steer the write outside the sumexamples folder.
  if (!isValidDate(summary.date)) throw new Error("invalid_summary_date");
  const name = summary.period === "week" ? `${summary.date}-resumo-semanal-ia.md` : `${summary.date}-resumo-diario-ia.md`;
  const abs = path.join(dir, name);
  atomicWrite(abs, renderSummaryMarkdown(summary));
  return path.relative(VAULT_ROOT, abs).replace(/\\/g, "/");
}

// ---------------------------------------------------------------------------
// Historical archive. One JSON per period + a compact index the calendar reads.
// ---------------------------------------------------------------------------

function archiveFile(date, period, dir = HISTORY_DIR) {
  if (!isValidDate(date)) throw new Error("invalid_summary_date");
  return path.join(dir, `${date}-${period === "week" ? "semana" : "dia"}.json`);
}

function readArchive(date, period, dir = HISTORY_DIR) {
  try {
    return JSON.parse(fs.readFileSync(archiveFile(date, period, dir), "utf8"));
  } catch {
    return null; // missing, unreadable, or an invalid date -> no archive
  }
}

function loadArchiveIndex(file = HISTORY_INDEX) {
  try {
    const parsed = JSON.parse(fs.readFileSync(file, "utf8"));
    if (parsed && typeof parsed === "object" && parsed.days) return parsed;
  } catch {
    /* fresh index */
  }
  return { version: 1, updated_at: null, days: {}, weeks: {} };
}

function saveArchiveIndex(index, file = HISTORY_INDEX) {
  index.updated_at = new Date().toISOString();
  atomicWrite(file, `${JSON.stringify(index, null, 2)}\n`);
}

/**
 * Freeze a generated summary (with its digests) so the calendar can show that day
 * exactly as it was summarized, without recomputing anything.
 */
function archiveSummary(summary, opts = {}) {
  const dir = opts.historyDir || HISTORY_DIR;
  const indexFile = opts.indexFile || path.join(dir, "index.json");
  const payload = {
    ...summary,
    archived_at: new Date().toISOString(),
    note: opts.note || null,
  };
  atomicWrite(archiveFile(summary.date, summary.period, dir), `${JSON.stringify(payload, null, 2)}\n`);
  const index = loadArchiveIndex(indexFile);
  const bucket = summary.period === "week" ? index.weeks : index.days;
  bucket[summary.date] = {
    total: summary.total,
    projects: summary.projects.map((p) => ({ project: p.project, count: p.count })),
    window_hours: summary.window_hours,
    from: summary.from,
    digest_modes: summary.digest_modes || {},
    archived_at: payload.archived_at,
    note: payload.note,
  };
  saveArchiveIndex(index, indexFile);
  return archiveFile(summary.date, summary.period, dir);
}

/**
 * Month view for the cockpit calendar: per calendar-day conversation counts taken
 * from the capture notes themselves, merged with whatever has been archived.
 *
 * @param {string} month "YYYY-MM"
 */
function calendarMonth(month, notes = loadCaptureNotes(), opts = {}) {
  const index = loadArchiveIndex(opts.indexFile || HISTORY_INDEX);
  const days = {};
  for (const n of notes) {
    if (!n.day || !n.day.startsWith(month)) continue;
    const bucket = (days[n.day] = days[n.day] || { date: n.day, count: 0, providers: {}, projects: {}, archived: false });
    bucket.count += 1;
    bucket.providers[n.provider] = (bucket.providers[n.provider] || 0) + 1;
    bucket.projects[n.topic_project] = (bucket.projects[n.topic_project] || 0) + 1;
  }
  for (const [date, entry] of Object.entries(index.days || {})) {
    if (!date.startsWith(month)) continue;
    const bucket = (days[date] = days[date] || { date, count: 0, providers: {}, projects: {}, archived: false });
    bucket.archived = true;
    bucket.archived_total = entry.total;
    bucket.archived_at = entry.archived_at;
  }
  const weeks = Object.entries(index.weeks || {})
    .filter(([date]) => date.startsWith(month))
    .map(([date, entry]) => ({ date, total: entry.total, from: entry.from }));
  return {
    month,
    days: Object.values(days).sort((a, b) => a.date.localeCompare(b.date)),
    weeks,
    today: parisDay(new Date().toISOString()),
  };
}

// ---------------------------------------------------------------------------
// One-call generation used by the server, the CLI and the daily job.
// ---------------------------------------------------------------------------

/**
 * Build + digest + render + archive a summary in one step.
 * @returns {{summary, note, archive}}
 */
async function generateSummary(options = {}) {
  const period = options.period === "week" ? "week" : "day";
  const date = options.date || todayParis();
  if (!isValidDate(date)) throw new Error("invalid_summary_date");
  const notes = options.notes || loadCaptureNotes();
  const summary = period === "week"
    ? summarizeWeek(date, notes, options)
    : summarizeDay(date, notes, options);
  await attachDigests(summary, options);
  const note = writeSummaryNote(summary, options);
  const archive = archiveSummary(summary, { ...options, note });
  return { summary, note, archive };
}

/**
 * Past days whose daily summary is missing or now undercounts.
 *
 * The 22:30 job does not run while the PC is off or asleep (15-19 Oct had no
 * summary at all), and when the browser sweep fails the day is summarised
 * before its conversations arrive (20 Oct was written as "0 conversas" and
 * holds 5 today). Recounting is cheap — no LLM — so each run checks the last
 * `lookbackDays` and only those days get regenerated.
 */
function daysNeedingCatchUp(index, notes, today, lookbackDays = 7) {
  const endMs = Date.parse(`${today}T12:00:00Z`);
  const days = [];
  for (let i = 1; i <= lookbackDays; i += 1) {
    const day = new Date(endMs - i * 24 * 3600 * 1000).toISOString().slice(0, 10);
    const archived = index.days?.[day];
    const total = summarizeDay(day, notes).total;
    if (!archived ? total > 0 : total > Number(archived.total || 0)) days.push({ date: day, was: archived ? archived.total : null, now: total });
  }
  return days;
}

// ---------------------------------------------------------------------------
// CLI.
// ---------------------------------------------------------------------------

function todayParis() {
  return parisDay(new Date().toISOString());
}

if (require.main === module) {
  const args = process.argv.slice(2);
  const weekly = args.includes("--weekly");
  const useLlm = !args.includes("--no-llm");
  const dateArg = args.find((a) => /^\d{4}-\d{2}-\d{2}$/.test(a)) || todayParis();
  const backfillIdx = args.indexOf("--backfill");
  const budgetMs = Number((args.find((a) => a.startsWith("--budget-ms=")) || "").split("=")[1]) || (weekly ? 240000 : 120000);

  const catchUpIdx = args.indexOf("--catch-up");

  (async () => {
    if (catchUpIdx >= 0) {
      const lookback = Number(args[catchUpIdx + 1]) || 7;
      const notes = loadCaptureNotes();
      const pending = daysNeedingCatchUp(loadArchiveIndex(), notes, todayParis(), lookback);
      for (const item of pending) {
        await generateSummary({ period: "day", date: item.date, notes, useLlm, budgetMs });
      }
      console.log(JSON.stringify({ caught_up: pending }, null, 2));
      return;
    }
    if (backfillIdx >= 0) {
      // Archive the last N days so the calendar has history from day one.
      const count = Number(args[backfillIdx + 1]) || 30;
      const notes = loadCaptureNotes();
      const endMs = Date.parse(`${dateArg}T12:00:00Z`);
      const done = [];
      for (let i = 0; i < count; i += 1) {
        const day = parisDay(new Date(endMs - i * 24 * 3600 * 1000).toISOString());
        const out = await generateSummary({ period: "day", date: day, notes, useLlm, budgetMs });
        done.push({ date: day, total: out.summary.total });
      }
      console.log(JSON.stringify({ backfilled: done.length, days: done }, null, 2));
      return;
    }
    const out = await generateSummary({ period: weekly ? "week" : "day", date: dateArg, useLlm, budgetMs });
    console.log(JSON.stringify({
      period: out.summary.period,
      date: out.summary.date,
      window_hours: out.summary.window_hours,
      total: out.summary.total,
      digest_modes: out.summary.digest_modes,
      note: out.note,
      projects: out.summary.projects.map((p) => `${p.project}:${p.count}`),
    }, null, 2));
  })().catch((error) => {
    console.error(JSON.stringify({ error: error.message }));
    process.exitCode = 1;
  });
}

// Compact digest for the G2 glasses HUD: today's count + top projects + grand
// total. Cached (default 2 min TTL) so rebuilding the HUD context stays cheap.
let _digestCache = { at: 0, value: null };
function todayDigestCached(nowMs, ttlMs = 120000) {
  const now = nowMs || Date.now();
  if (_digestCache.value && now - _digestCache.at < ttlMs) return _digestCache.value;
  let value;
  try {
    const notes = loadCaptureNotes();
    const day = summarizeDay(parisDay(new Date(now).toISOString()), notes, { nowMs: now });
    value = {
      total: day.total,
      grandTotal: notes.length,
      projects: day.projects.map((p) => ({ project: p.project === "ChatGPT Import" ? "Sem projeto" : p.project, count: p.count })),
    };
  } catch {
    value = { total: 0, grandTotal: 0, projects: [] };
  }
  _digestCache = { at: now, value };
  return value;
}

// Health of the whole capture -> summary chain, for the mobile/G2 Cockpit.
// Returns one of:
//   ok              conversations were captured recently and the day is covered
//   no_data         the chain is healthy, there simply were no conversations
//   stale           the newest capture is older than the freshness window
//   ingestion_error the capture state files are unreadable or absent
//   summary_error   notes exist but the aggregation itself threw
// The real schedule, as registered by
// install_conversation_capture_daily_task.ps1 and executed by
// run_conversation_capture_daily.ps1. Kept next to the code that produces the
// sumexamples so diagnostics never has to guess.
const SUMMARY_SCHEDULE = Object.freeze({
  task: "EvenBrainConversationCaptureDaily",
  runner: "tools/run_conversation_capture_daily.ps1",
  dailyAt: "22:30",
  weeklyOn: "Sunday",
  weeklyAt: "22:30",
  timezone: TIMEZONE,
});

// Next 22:30 Europe/Paris, and whether that run also produces the weekly note.
function nextScheduledRun(nowMs = Date.now()) {
  const now = new Date(nowMs);
  const parts = new Intl.DateTimeFormat("en-GB", { timeZone: TIMEZONE, hour: "2-digit", minute: "2-digit", hour12: false }).formatToParts(now);
  const hour = Number(parts.find((part) => part.type === "hour").value);
  const minute = Number(parts.find((part) => part.type === "minute").value);
  const beforeToday = hour < 22 || (hour === 22 && minute < 30);
  const dayMs = 24 * 3600 * 1000;
  const targetDayMs = beforeToday ? nowMs : nowMs + dayMs;
  const day = parisDay(new Date(targetDayMs).toISOString());
  const weekday = new Date(`${day}T12:00:00Z`).toLocaleDateString("en-US", { weekday: "long", timeZone: TIMEZONE });
  return { date: day, at: SUMMARY_SCHEDULE.dailyAt, weekday, includesWeekly: weekday === SUMMARY_SCHEDULE.weeklyOn };
}

function summaryFreshness(options = {}) {
  const now = Number(options.nowMs) || Date.now();
  const staleAfterMs = Number(options.staleAfterMs) || 36 * 3600 * 1000;
  const providers = {};
  let notes;
  try {
    notes = loadCaptureNotes();
  } catch (error) {
    return { status: "ingestion_error", error: String(error && error.message ? error.message : error), providers, notes: 0, lastCaptureAt: null };
  }
  for (const [provider, cfg] of Object.entries(writer.PROVIDERS)) {
    const own = notes.filter((n) => n.provider === provider);
    const newest = own.map((n) => Date.parse(n.updated_at)).filter((value) => Number.isFinite(value)).sort((a, b) => b - a)[0] || null;
    providers[provider] = {
      stateFile: fs.existsSync(cfg.state_file),
      conversations: own.length,
      lastCaptureAt: newest ? new Date(newest).toISOString() : null,
    };
  }
  const readable = Object.values(providers).some((item) => item.stateFile);
  if (!readable) return { status: "ingestion_error", error: "no capture state file found", providers, notes: 0, lastCaptureAt: null };
  const lastCapture = Object.values(providers).map((item) => Date.parse(item.lastCaptureAt || "")).filter(Number.isFinite).sort((a, b) => b - a)[0] || null;
  const latestNote = (() => {
    try {
      return fs.readdirSync(SUMMARY_DIR)
        .filter((name) => /resumo-(diario|semanal)-ia\.md$/.test(name))
        .map((name) => ({ name, period: /semanal/.test(name) ? "week" : "day", at: fs.statSync(path.join(SUMMARY_DIR, name)).mtime.toISOString() }))
        .sort((a, b) => Date.parse(b.at) - Date.parse(a.at));
    } catch { return []; }
  })();
  const status = !notes.length
    ? "no_data"
    : (lastCapture && now - lastCapture > staleAfterMs ? "stale" : "ok");
  return {
    status,
    providers,
    notes: notes.length,
    lastCaptureAt: lastCapture ? new Date(lastCapture).toISOString() : null,
    lastDailyNote: latestNote.find((item) => item.period === "day") || null,
    lastWeeklyNote: latestNote.find((item) => item.period === "week") || null,
    timezone: TIMEZONE,
    today: parisDay(new Date(now).toISOString()),
    schedule: SUMMARY_SCHEDULE,
    nextRun: nextScheduledRun(now),
  };
}

module.exports = {
  daysNeedingCatchUp,
  scopeNoteToWindow,
  stripTimeMarkers,
  firstUserQuestion,
  SUMMARY_DIR,
  HISTORY_DIR,
  HISTORY_INDEX,
  DAY_WINDOW_HOURS,
  summaryFreshness,
  SUMMARY_SCHEDULE,
  nextScheduledRun,
  loadCaptureNotes,
  warmCaptureNotes,
  summarizeDay,
  summarizeWeek,
  attachDigests,
  attachCachedDigests,
  pendingLlmDigests,
  generateSummary,
  archiveSummary,
  readArchive,
  loadArchiveIndex,
  calendarMonth,
  todayDigestCached,
  isValidDate,
  shiftDay,
  parisDayStartMs,
  renderSummaryMarkdown,
  writeSummaryNote,
  parisDay,
  parisDayEndMs,
  parisTime,
  todayParis,
};

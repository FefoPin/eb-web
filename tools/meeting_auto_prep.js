"use strict";

/**
 * Automatic meeting prep (2026-12-04).
 *
 * For a calendar event, finds every captured AI conversation (ChatGPT, Claude,
 * Antigravity, Claude Code — conversation_search) about the meeting's subject,
 * prefers the last 90 days, adds what the vault knows about the previous
 * meeting of the same series (daily_brief.recapForEvent), and writes a prep
 * note. The note is cached per event under 20_Trabalho/Reunioes/_prep/auto/.
 *
 * It is included in the meeting's prep notes as a marked block the user can
 * remove (withAutoBlock / stripAutoBlock). When the meeting stops, the prep
 * notes that were used are archived (archivePrep) and the active prep is
 * cleared, so one interview's notes never leak into the next meeting.
 *
 * The LLM summary sends conversation excerpts to the configured text model
 * (same exposure as the conversation digests). Without a model, or when it
 * fails, the note is a deterministic list of sources and excerpts.
 */

const fs = require("fs");
const path = require("path");

const RECENT_DAYS = 90;
const MAX_SOURCES = 14;
const AUTO_START = "<<< PREP AUTOMÁTICO";
const AUTO_END = "<<< FIM DO PREP AUTOMÁTICO >>>";

// Words that name the kind of meeting, not its subject.
const STOPWORDS = new Set(`
a an and the of for to with in on at by from or vs via my our your
de da do das dos e com para por em no na nos nas um uma os as o ao sobre
et le la les des du pour avec sur un une au aux
meeting meetings reuniao reunion call sync catch up catchup checkin check
daily weekly monthly quarterly standup stand session sessions walkthrough walk through
review reviews iteration intro introduction kickoff kick off follow followup training
workshop demo presentation discussion chat talk touch base point pt hebdo busy tentative
`.trim().split(/\s+/));

function fold(value) {
  return String(value || "").normalize("NFD").replace(/[̀-ͯ]/g, "").toLowerCase();
}

/** The subject terms of a meeting title: "QTZ walkthrough with Robin" → ["QTZ", "Robin"]. */
function subjectTerms(title) {
  const words = String(title || "")
    .replace(/[\[\](){}|:;,./\\!?"'`*_#+=<>~@&-]+/g, " ")
    .split(/\s+/)
    .filter(Boolean);
  const out = [];
  for (const word of words) {
    const key = fold(word);
    if (key.length < 2 || STOPWORDS.has(key) || /^\d+$/.test(key)) continue;
    if (!out.some((w) => fold(w) === key)) out.push(word);
  }
  return out.slice(0, 6);
}

function eventKey(event) {
  return `${event?.date || ""}|${event?.start_time || ""}|${String(event?.title || "").trim()}`;
}

function slug(value) {
  return fold(value).replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 60) || "reuniao";
}

function ageDays(iso, now) {
  const t = Date.parse(iso || "");
  return Number.isFinite(t) ? Math.max(0, (now - t) / 86400000) : 9999;
}

/**
 * Conversations about the event, newest-first within relevance. Searches the
 * whole title and each subject term on its own, so a name that appears in no
 * conversation ("Robin") does not hide everything about "QTZ".
 */
async function gatherConversations(terms, { search, now = Date.now(), providers } = {}) {
  if (!terms.length) return [];
  const queries = [terms.join(" ")];
  if (terms.length > 1) for (const t of terms) queries.push(t);
  const byNote = new Map();
  for (const [i, q] of queries.entries()) {
    let r;
    try {
      r = await search(q, { limit: 40, snippetMax: 5, ...(providers ? { providers } : {}) });
    } catch {
      continue;
    }
    if (!r || !r.ok) continue;
    // A hit for every term (the full query, not its OR fallback) counts more.
    const weightAll = i === 0 && !r.partial ? 2 : 1;
    for (const g of r.providers || []) {
      for (const c of g.conversations || []) {
        const key = `${g.provider}:${c.note}`;
        const age = ageDays(c.updated_at, now);
        const recency = age <= RECENT_DAYS ? 3 : age <= 2 * RECENT_DAYS ? 1.5 : 1;
        const s = (Number(c.score) || 1) * weightAll * recency;
        const prev = byNote.get(key);
        if (!prev || prev.rank < s) byNote.set(key, { ...c, provider: g.provider, label: g.label, rank: (prev ? prev.rank * 0.25 : 0) + s, recent: age <= RECENT_DAYS });
        else prev.rank += s * 0.25;
      }
    }
  }
  return [...byNote.values()].sort((a, b) => b.rank - a.rank).slice(0, MAX_SOURCES);
}

function shortDate(iso) {
  const d = String(iso || "").slice(0, 10);
  return d ? d.split("-").reverse().join("/") : "s/ data";
}

function sourceLine(c) {
  return `${c.label} · ${shortDate(c.updated_at)} · ${c.title}${c.project ? ` (${c.project})` : ""}`;
}

/** Deterministic prep: no model needed, also the fallback. */
function plainPrep({ event, terms, sources, recap }) {
  const lines = [];
  if (recap && recap.lines && recap.lines.length) {
    lines.push("Reuniões anteriores desta série:");
    for (const l of recap.lines) lines.push(`- ${l}`);
    lines.push("");
  }
  if (!sources.length) {
    lines.push(`Nenhuma conversa encontrada sobre: ${terms.join(", ") || event.title}.`);
    return lines.join("\n");
  }
  lines.push(`Onde você já falou sobre ${terms.join(", ")}:`);
  for (const c of sources) {
    lines.push(`- ${sourceLine(c)}${c.recent ? "" : " [antigo]"}`);
    const user = (c.snippets || []).find((s) => s.role === "user");
    if (user) lines.push(`  Você: ${user.text}`);
  }
  return lines.join("\n");
}

function promptFor({ event, terms, sources, recap, today }) {
  const sys = [
    "Você prepara o Luis para uma reunião de trabalho. Escreva PREP NOTES em português, objetivas, para ler em poucos minutos antes da reunião.",
    "Use SOMENTE os trechos de conversas e notas fornecidos. Não invente fatos, nomes, números nem decisões.",
    `Prefira informação dos últimos ${RECENT_DAYS} dias. Quando algo só aparecer em fontes mais antigas, diga que pode estar desatualizado.`,
    "Mantenha termos técnicos e nomes de sistemas no idioma original.",
    "Formato (texto simples, sem tabelas):",
    "Objetivo provável da reunião (1-2 linhas)",
    "O que você já sabe (bullets curtos, com a data da fonte entre parênteses)",
    "Pontos em aberto / riscos",
    "Perguntas para fazer",
    "Se as fontes não tiverem nada útil sobre o assunto, diga isso em uma linha em vez de encher.",
  ].join("\n");
  const blocks = [];
  blocks.push(`Hoje: ${today}`);
  blocks.push(`Reunião: ${event.title} — ${event.date || ""} ${event.start_time || ""}${event.end_time ? `-${event.end_time}` : ""}`);
  if ((event.attendees || []).length) blocks.push(`Participantes: ${event.attendees.join(", ")}`);
  if (event.summary && String(event.summary).trim() && event.summary !== event.title) blocks.push(`Descrição do convite: ${String(event.summary).slice(0, 800)}`);
  blocks.push(`Assunto (termos): ${terms.join(", ")}`);
  if (recap && recap.lines && recap.lines.length) blocks.push(`Reunião anterior da mesma série (notas do vault):\n${recap.lines.join("\n")}`);
  let budget = 14000;
  sources.forEach((c, i) => {
    const head = `[${i + 1}] ${sourceLine(c)}${c.recent ? "" : " — ANTIGO"}`;
    const body = [
      c.first_question ? `Pergunta inicial: ${String(c.first_question).slice(0, 300)}` : "",
      ...(c.snippets || []).map((s) => `${s.role === "user" ? "Luis" : "IA"}: ${s.text}`),
    ].filter(Boolean).join("\n");
    const piece = `${head}\n${body}`.slice(0, 1600);
    if (budget - piece.length < 0) return;
    budget -= piece.length;
    blocks.push(piece);
  });
  return { sys, user: blocks.join("\n\n") };
}

function frontmatter(fields) {
  return ["---", ...Object.entries(fields).map(([k, v]) => `${k}: ${JSON.stringify(v)}`), "---", ""].join("\n");
}

function createAutoPrep(options = {}) {
  const root = options.root;
  if (!root) throw new Error("auto prep needs a vault root");
  const autoDir = options.autoDir || path.join(root, "20_Trabalho", "Reunioes", "_prep", "auto");
  const historyDir = options.historyDir || path.join(root, "20_Trabalho", "Reunioes", "_prep");
  const search = options.search || ((q, o) => require("./conversation_search").search(q, o));
  const generateText = options.generateText || null;
  const recapFor = options.recapFor || ((event) => {
    try { return require("./daily_brief").recapForEvent(event, { root }); } catch { return null; }
  });
  const isPlaceholder = options.isPlaceholder || ((title) => {
    try { return require("./meeting_postprocess").isPlaceholderEventTitle(title); } catch { return /^busy\b/i.test(String(title || "")); }
  });
  const now = options.now || (() => Date.now());
  const inFlight = new Map();

  function fileFor(event) {
    const time = String(event.start_time || "0000").replace(":", "");
    return path.join(autoDir, `${event.date || "sem-data"}-${time}-${slug(event.title)}.md`);
  }

  function parseFile(file) {
    const raw = fs.readFileSync(file, "utf8");
    const m = raw.match(/^---\n([\s\S]*?)\n---\n?/);
    const meta = {};
    if (m) {
      for (const line of m[1].split("\n")) {
        const i = line.indexOf(":");
        if (i < 0) continue;
        try { meta[line.slice(0, i).trim()] = JSON.parse(line.slice(i + 1).trim()); } catch { meta[line.slice(0, i).trim()] = line.slice(i + 1).trim(); }
      }
    }
    return { ...meta, text: (m ? raw.slice(m[0].length) : raw).trim(), file };
  }

  function get(event) {
    if (!event || !event.title) return null;
    const file = fileFor(event);
    if (!fs.existsSync(file)) return null;
    try { return parseFile(file); } catch { return null; }
  }

  function eligible(event) {
    return Boolean(event && String(event.title || "").trim() && event.date && !isPlaceholder(event.title));
  }

  async function build(event) {
    const terms = subjectTerms(event.title);
    const t = now();
    const sources = await gatherConversations(terms, { search, now: t });
    let recap = null;
    try { recap = recapFor(event); } catch { recap = null; }
    let text = "";
    let method = "plain";
    if (generateText && (sources.length || (recap && recap.lines && recap.lines.length))) {
      try {
        const { sys, user } = promptFor({ event, terms, sources, recap, today: new Date(t).toISOString().slice(0, 10) });
        text = String(await generateText(sys, user, { maxTokens: 900, temperature: 0.2, timeoutMs: 45000, retries: 2 }) || "").trim();
        if (text) method = "llm";
      } catch (error) {
        text = "";
      }
    }
    if (!text) text = plainPrep({ event, terms, sources, recap });
    const sourceList = sources.map((c) => `- ${sourceLine(c)}${c.recent ? "" : " [antigo]"}${c.note ? ` — ${c.note}` : ""}`);
    const body = `${text}\n\nFontes (${sources.length}):\n${sourceList.join("\n") || "- nenhuma"}`;
    const meta = {
      type: "auto_prep",
      event_key: eventKey(event),
      title: event.title,
      date: event.date || "",
      start_time: event.start_time || "",
      terms,
      sources: sources.length,
      recent_sources: sources.filter((c) => c.recent).length,
      method,
      generated_at: new Date(t).toISOString(),
    };
    const file = fileFor(event);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const tmp = `${file}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, `${frontmatter(meta)}\n${body}\n`, "utf8");
    fs.renameSync(tmp, file);
    return { ...meta, text: body, file };
  }

  /** The cached prep for the event, building it when missing (or when forced). */
  async function ensure(event, { force = false } = {}) {
    if (!eligible(event)) return null;
    if (!force) {
      const cached = get(event);
      if (cached) return cached;
    }
    const key = eventKey(event);
    if (inFlight.has(key)) return inFlight.get(key);
    const job = build(event).finally(() => inFlight.delete(key));
    inFlight.set(key, job);
    return job;
  }

  /** Builds, one at a time, the prep for meetings starting within `withinHours`. */
  async function prepareUpcoming(events, { withinHours = 20, max = 4, isBusy = () => false } = {}) {
    const t = now();
    const done = [];
    const upcoming = (events || [])
      .filter(eligible)
      .filter((e) => {
        const start = Date.parse(`${e.date}T${e.start_time || "00:00"}:00`);
        return Number.isFinite(start) && start > t - 30 * 60000 && start < t + withinHours * 3600000;
      })
      .sort((a, b) => `${a.date} ${a.start_time}`.localeCompare(`${b.date} ${b.start_time}`));
    for (const event of upcoming) {
      if (done.length >= max || isBusy()) break;
      if (get(event)) continue;
      try { done.push(await ensure(event)); } catch { /* next one */ }
    }
    return done.filter(Boolean);
  }

  /**
   * Saves the prep notes a meeting used, so the next meeting starts empty and
   * the history stays in the vault. Returns the archived file (vault-relative
   * paths are the caller's job) or null when there was nothing to keep.
   */
  function archivePrep({ texts = {}, meeting = {} } = {}) {
    const parts = Object.entries(texts).filter(([, v]) => String(v || "").trim());
    if (!parts.length) return null;
    const t = new Date(now());
    const date = meeting.date || t.toISOString().slice(0, 10);
    const time = (meeting.start_time || t.toTimeString().slice(0, 5)).replace(":", "");
    const dir = path.join(historyDir, date.slice(0, 7));
    fs.mkdirSync(dir, { recursive: true });
    const base = path.join(dir, `${date}-${time}-${slug(meeting.title || "reuniao")}`);
    let file = `${base}.md`;
    for (let n = 2; fs.existsSync(file); n += 1) file = `${base}-v${n}.md`;
    const label = { candidate: "Prep notes", interviewer: "Contexto do candidato" };
    const body = parts.map(([k, v]) => `## ${label[k] || k}\n\n${String(v).trim()}`).join("\n\n");
    const meta = {
      type: "meeting_prep",
      title: meeting.title || "",
      date,
      start_time: meeting.start_time || "",
      meeting_note: meeting.note || "",
      archived_at: t.toISOString(),
    };
    fs.writeFileSync(file, `${frontmatter(meta)}\n# Prep — ${meeting.title || date}\n\n${body}\n`, "utf8");
    return file;
  }

  /** Archived prep notes, newest first. */
  function history({ limit = 30 } = {}) {
    const out = [];
    if (!fs.existsSync(historyDir)) return out;
    for (const month of fs.readdirSync(historyDir, { withFileTypes: true })) {
      if (!month.isDirectory() || !/^\d{4}-\d{2}$/.test(month.name)) continue;
      for (const name of fs.readdirSync(path.join(historyDir, month.name))) {
        if (!name.endsWith(".md")) continue;
        out.push({ id: `${month.name}/${name}`, name });
      }
    }
    out.sort((a, b) => b.name.localeCompare(a.name));
    return out.slice(0, limit).map(({ id }) => {
      try {
        const doc = parseFile(path.join(historyDir, id));
        return { id, title: doc.title || id, date: doc.date || "", start_time: doc.start_time || "", meeting_note: doc.meeting_note || "", chars: doc.text.length };
      } catch {
        return { id, title: id, date: "", start_time: "", meeting_note: "", chars: 0 };
      }
    });
  }

  /** The prep text of one archived entry (without its heading lines). */
  function readHistory(id) {
    if (!/^\d{4}-\d{2}\/[^/\\]+\.md$/.test(String(id || ""))) return null;
    const file = path.join(historyDir, id);
    if (!fs.existsSync(file)) return null;
    const doc = parseFile(file);
    return { ...doc, text: doc.text.replace(/^# .*\n+/, "").replace(/^## (Prep notes|Contexto do candidato)\n+/gm, "").trim() };
  }

  return { get, ensure, prepareUpcoming, archivePrep, history, readHistory, eligible, fileFor, autoDir, historyDir };
}

/** The auto block as it sits inside the prep notes. */
function autoBlock(prep) {
  if (!prep || !String(prep.text || "").trim()) return "";
  return `${AUTO_START} — ${prep.title} (${shortDate(prep.date)} ${prep.start_time || ""}) >>>\n${String(prep.text).trim()}\n${AUTO_END}`;
}

function stripAutoBlock(text) {
  const s = String(text || "");
  const start = s.indexOf(AUTO_START);
  if (start < 0) return s.trim();
  const end = s.indexOf(AUTO_END, start);
  const tail = end < 0 ? "" : s.slice(end + AUTO_END.length);
  return `${s.slice(0, start)}${tail}`.replace(/\n{3,}/g, "\n\n").trim();
}

function hasAutoBlock(text) {
  return String(text || "").includes(AUTO_START);
}

/** Manual notes first, the auto block after them (replacing any older one). */
function withAutoBlock(text, prep) {
  const manual = stripAutoBlock(text);
  const block = autoBlock(prep);
  if (!block) return manual;
  return manual ? `${manual}\n\n${block}` : block;
}

module.exports = {
  createAutoPrep,
  subjectTerms,
  gatherConversations,
  eventKey,
  withAutoBlock,
  stripAutoBlock,
  hasAutoBlock,
  autoBlock,
  AUTO_START,
  AUTO_END,
  RECENT_DAYS,
};

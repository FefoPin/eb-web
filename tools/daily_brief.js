/**
 * daily_brief.js — the analyst's routine notes, written into the vault.
 *
 *   morning   Briefing for a day: each real meeting with the last occurrence of
 *             its series (summary, open actions, tickets), what is due, and who
 *             to chase. Run at 07:45 on weekdays.
 *   standup   Draft of what to say in tomorrow's daily: what the day produced,
 *             what comes next, what blocks. Run at 18:00 on weekdays.
 *   weekly    Status of the week (Monday–Friday) for the manager. Run on Friday.
 *   personal  The week outside work (Monday–Sunday): personal AI conversations
 *             by subject, workouts, personal actions done and coming due. Run
 *             on Monday morning, about the week that just ended.
 *
 * meetingRecap() is the same preparation for one meeting, as plain lines: the
 * glasses show it five minutes before the meeting starts.
 *
 * Deterministic: it only reads the vault (meeting notes written by
 * meeting_postprocess, actions in 80_Acoes, the calendar cache) and never calls
 * an LLM, so nothing leaves the machine and a run takes well under a second.
 *
 * Usage:
 *   node tools/daily_brief.js morning|standup|weekly|personal [--date YYYY-MM-DD] [--print] [--if-missing]
 */

const fs = require("fs");
const path = require("path");
const { listActions, parseFrontmatter, vaultPath } = require("./actions_manager");
const { isPlaceholderEventTitle } = require("./meeting_postprocess");
const healthBrief = require("./health_brief");

const MEETINGS_DIR = path.join("20_Trabalho", "Reunioes");
const OUT_DIR = path.join("20_Trabalho", "Briefings");
const PERSONAL_DIR = path.join("10_Pessoal", "Resumos_Semanais");
// The user's own zone. "Paris" in the names below is historical.
const TIMEZONE = require("./user_timezone").userTimezone();
const WEEKDAYS = ["domingo", "segunda", "terça", "quarta", "quinta", "sexta", "sábado"];
const TICKET_RE = /\b([A-Z][A-Z0-9]{1,9})-(\d{1,6})\b/g;

// ---------------------------------------------------------------------------
// Dates (all in Paris time: a 00:30 completion belongs to that Paris day).
// ---------------------------------------------------------------------------

function parisDate(value = Date.now()) {
  const date = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(date.getTime())) return "";
  return new Intl.DateTimeFormat("en-CA", { timeZone: TIMEZONE, year: "numeric", month: "2-digit", day: "2-digit" }).format(date);
}

function addDays(dateStr, days) {
  const date = new Date(`${dateStr}T12:00:00Z`);
  date.setUTCDate(date.getUTCDate() + days);
  return date.toISOString().slice(0, 10);
}

function weekdayIndex(dateStr) {
  return new Date(`${dateStr}T12:00:00Z`).getUTCDay();
}

function nextWorkday(dateStr) {
  let next = addDays(dateStr, 1);
  while ([0, 6].includes(weekdayIndex(next))) next = addDays(next, 1);
  return next;
}

function previousWorkday(dateStr) {
  let prev = addDays(dateStr, -1);
  while ([0, 6].includes(weekdayIndex(prev))) prev = addDays(prev, -1);
  return prev;
}

function shortDate(dateStr) {
  return `${dateStr.slice(8, 10)}/${dateStr.slice(5, 7)}`;
}

function isoWeek(dateStr) {
  const date = new Date(`${dateStr}T12:00:00Z`);
  const day = date.getUTCDay() || 7;
  date.setUTCDate(date.getUTCDate() + 4 - day);
  const yearStart = new Date(Date.UTC(date.getUTCFullYear(), 0, 1));
  return { year: date.getUTCFullYear(), week: Math.ceil(((date - yearStart) / 86400000 + 1) / 7) };
}

// ---------------------------------------------------------------------------
// Meeting notes
// ---------------------------------------------------------------------------

/** "Atlas - Daily", "Atlas – Daily (Morning session)" → "atlas daily". */
function seriesKey(title) {
  return String(title || "")
    .normalize("NFD")
    .replace(/[̀-ͯ]/g, "")
    .toLowerCase()
    .replace(/\((?:morning|afternoon|evening)[^)]*\)/g, " ")
    .replace(/\b\d{1,4}[/.-]\d{1,2}(?:[/.-]\d{2,4})?\b/g, " ")
    .replace(/#\s*\d+/g, " ")
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function tokenOverlap(a, b) {
  const left = new Set(seriesKey(a).split(" ").filter((t) => t.length > 1));
  const right = new Set(seriesKey(b).split(" ").filter((t) => t.length > 1));
  if (left.size < 2 || right.size < 2) return 0;
  let shared = 0;
  for (const token of left) if (right.has(token)) shared += 1;
  return shared / (left.size + right.size - shared);
}

/** The bullets (or first paragraph) under a `### Heading` of the Even Brain block. */
function subsection(body, heading) {
  const wanted = seriesKey(heading);
  const lines = String(body || "").split(/\r?\n/);
  const start = lines.findIndex((line) => /^###\s+/.test(line) && seriesKey(line.replace(/^###\s+/, "")).startsWith(wanted));
  if (start < 0) return [];
  const out = [];
  for (const line of lines.slice(start + 1)) {
    if (/^#{1,3}\s+/.test(line) || /<!-- even-brain:postprocess:end -->/.test(line)) break;
    out.push(line);
  }
  return out;
}

function bulletsOf(lines) {
  return lines
    .map((line) => line.match(/^\s*[-*]\s+(.*)$/)?.[1]?.trim())
    .filter(Boolean)
    .filter((text) => !/^nenhum(a)?\b/i.test(text));
}

/**
 * What other people took on in a meeting: "- Title (Owner, due). TICKET" under
 * "Aguardando outros". Since 2026-12-19 these live only in the note. Older
 * notes link an action file there ("- [[80_Acoes/...") and are left to it.
 */
function waitingBullets(lines) {
  const start = lines.findIndex((line) => /^\*\*Aguardando outros:\*\*/.test(line.trim()));
  if (start < 0) return [];
  return lines.slice(start + 1)
    .map((line) => line.match(/^\s*-\s+(?!\[\[)(.+?)(?:\s+\(([^()]+)\))?\.(?:\s.*)?$/))
    .filter((match) => match && !/^ninguem mais/i.test(match[1]))
    .map((match) => ({ title: match[1].trim(), owner: String(match[2] || "").split(",")[0].trim() }));
}

/** The same items in the shape the builders use for an action that waits on someone. */
function waitingFromNotes(notes) {
  return (notes || []).flatMap((note) => (note.waiting || []).map((item) => ({
    file: note.file,
    metadata: {
      id: "", title: item.title, owner: item.owner, status: "open", tags: ["meeting", "aguardando"],
      source: "meeting", source_meeting: note.rel, created_at: `${note.date}T12:00:00Z`,
    },
  })));
}

function firstSentences(text, max = 2) {
  const clean = String(text || "").replace(/\s+/g, " ").trim();
  const sentences = clean.match(/[^.!?]+[.!?]+(?=\s|$)/g) || (clean ? [clean] : []);
  return sentences.slice(0, max).map((s) => s.trim()).join(" ");
}

/**
 * Reads one meeting note into what the briefs need. `calendar` (optional) maps
 * "date HH:MM" to an event title, for notes written before calendar_event_title
 * existed.
 */
function readMeetingNote(file, root, calendar = new Map()) {
  const text = fs.readFileSync(file, "utf8");
  const { metadata, body } = parseFrontmatter(text);
  const rel = path.relative(root, file).replace(/\\/g, "/");
  const stamp = path.basename(file).match(/^(\d{4}-\d{2}-\d{2})-(\d{2})-(\d{2})/);
  const date = stamp ? stamp[1] : String(metadata.calendar_event_date || "").slice(0, 10);
  const agendaLine = body.match(/\*\*Agenda:\*\*\s*\d{1,2}:\d{2}\S*\s+(.+?)\s*$/m);
  const eventStart = String(metadata.calendar_event_time || "").split("-")[0];
  let eventTitle = String(metadata.calendar_event_title || "").trim()
    || (agendaLine ? agendaLine[1].trim() : "")
    || eventAt(calendar, metadata.calendar_event_date || date, eventStart || (stamp ? `${stamp[2]}:${stamp[3]}` : ""));
  if (isPlaceholderEventTitle(eventTitle)) eventTitle = "";
  const resumo = subsection(body, "Resumo").join(" ").trim();
  return {
    file,
    rel,
    date,
    time: stamp ? `${stamp[2]}:${stamp[3]}` : "",
    title: String(metadata.title || path.basename(file, ".md")).trim(),
    eventTitle,
    summary: firstSentences(resumo || metadata.description || "", 2),
    type: (body.match(/\*\*Tipo:\*\*\s*([^·\n]+)/)?.[1] || "").trim(),
    decisions: bulletsOf(subsection(body, "Decisoes")),
    risks: bulletsOf(subsection(body, "Riscos")),
    nextSteps: bulletsOf(subsection(body, "Next Steps")),
    waiting: waitingBullets(subsection(body, "Acoes Extraidas")),
    processed: metadata.even_brain_processed === true || metadata.even_brain_processed === "true",
  };
}

function listMeetingNotes(root, { from = "0000-00-00", to = "9999-99-99", calendar = calendarIndex(loadCalendar()) } = {}) {
  const dir = path.join(root, MEETINGS_DIR);
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir)
    .filter((name) => /^\d{4}-\d{2}-\d{2}-\d{2}-\d{2}-.+\.md$/.test(name))
    .filter((name) => name.slice(0, 10) >= from && name.slice(0, 10) <= to)
    .sort()
    .map((name) => {
      try {
        return readMeetingNote(path.join(dir, name), root, calendar);
      } catch {
        return null;
      }
    })
    .filter(Boolean);
}

const SLOT_TOLERANCE_MIN = 15;
const SLOT_LOOKBACK_DAYS = 35;

/**
 * The most recent earlier note of the same calendar series, or null.
 *
 * Notes only know their event since calendar_event_title was recorded, and the
 * calendar cache keeps no past events, so most of the history has no title to
 * match. For those the series is found by its slot instead: an untitled note
 * that started within 15 minutes of the event's start, on any weekday for a
 * daily and on the same weekday otherwise. That match is a guess and says so
 * (`bySlot`).
 */
function lastOfSeries(eventTitle, notes, beforeDate, startTime = "") {
  const key = seriesKey(eventTitle);
  if (!key) return null;
  const earlier = notes.filter((note) => note.date < beforeDate).reverse();
  const titled = earlier.filter((note) => note.eventTitle);
  const byTitle = titled.find((note) => seriesKey(note.eventTitle) === key)
    || titled.find((note) => tokenOverlap(note.eventTitle, eventTitle) >= 0.6);
  if (byTitle) return byTitle;
  const start = minutesOf(startTime);
  if (start == null) return null;
  const daily = /\b(daily|stand ?up|diaria)\b/.test(key);
  const weekday = weekdayIndex(beforeDate);
  // A one-off meeting can sit in a weekly's slot, so beyond a daily the note
  // must also name something of the event ("QTZ", "API"), not just share its hour.
  const distinctive = key.split(" ").filter((token) => token.length >= 3 && !SLOT_GENERIC_WORDS.has(token));
  const namesEvent = (note) => {
    const words = new Set(seriesKey(`${note.title} ${note.summary}`).split(" "));
    return distinctive.some((token) => words.has(token));
  };
  const bySlot = earlier.find((note) => !note.eventTitle
    && note.date >= addDays(beforeDate, -SLOT_LOOKBACK_DAYS)
    && minutesOf(note.time) != null
    && Math.abs(minutesOf(note.time) - start) <= SLOT_TOLERANCE_MIN
    && (daily ? ![0, 6].includes(weekdayIndex(note.date)) : weekdayIndex(note.date) === weekday && namesEvent(note)));
  return bySlot ? { ...bySlot, bySlot: true } : null;
}

const SLOT_GENERIC_WORDS = new Set(["sync", "weekly", "meeting", "meetings", "session", "call", "reuniao", "reunion", "the", "and", "for", "with", "team", "equipe", "point", "ponto", "check", "review", "update"]);

function ticketsIn(text) {
  return [...new Set([...String(text || "").matchAll(TICKET_RE)].map((m) => `${m[1]}-${m[2]}`))];
}

// ---------------------------------------------------------------------------
// ChatGPT / Claude conversations (captured into 90_Imports)
//
// The meetings say what was discussed; the conversations say what was actually
// worked on. The user tells the chat what they did ("acabei de mandar o
// e-mail", "terminei a spec"), so their own timestamped messages of the day are
// the best record of it — better than what the assistant answered.
// ---------------------------------------------------------------------------

const IMPORTS_DIR = "90_Imports";
const DIGEST_DIR = path.join("60_Diario", "Resumos_IA");
// First-person "I did it" verbs, pt/en/fr. Matching one marks a message as the
// user's own report of done work.
const SELF_REPORT_RE = /\b(fiz|terminei|conclu[ií]|entreguei|resolvi|enviei|mandei|marquei|finalizei|acabei|implementei|corrigi|testei|apresentei|validei|publiquei|consegui|subi|alinhei|reuni|did|finished|sent|completed|fixed|deployed|shipped|j'ai (?:fini|envoyé|terminé|fait|réussi))\b/i;
const MESSAGE_HEAD_RE = /^\*\*([^*:\n]+):\*\*\s*<!--t:([^>]+?)-->\s*/;

function walkMarkdown(dir, sinceMs, out = []) {
  let entries;
  try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return out; }
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (!entry.name.startsWith(".")) walkMarkdown(full, sinceMs, out);
    } else if (entry.name.endsWith(".md")) {
      // A conversation with a message on that day was written on or after it.
      try { if (fs.statSync(full).mtimeMs >= sinceMs) out.push(full); } catch { /* vanished */ }
    }
  }
  return out;
}

function cleanMessage(text, max = 280) {
  // One line, no markup: a pasted tag must not render as HTML in the vault.
  const clean = String(text || "").replace(/<!--[\s\S]*?-->/g, " ").replace(/</g, "‹").replace(/[*_`>#]/g, "").replace(/\s+/g, " ").trim();
  return clean.length > max ? `${clean.slice(0, max - 1).trimEnd()}…` : clean;
}

/** "Em resumo" of each conversation in the daily digests, by note basename. */
function digestSumexamples(root, dates) {
  const map = new Map();
  for (const date of dates) {
    let text = "";
    try { text = fs.readFileSync(path.join(root, DIGEST_DIR, `${date}-resumo-diario-ia.md`), "utf8"); } catch { continue; }
    let current = "";
    for (const line of text.split(/\r?\n/)) {
      const head = line.match(/^- \*\*.+\]\]\s*$/) && line.match(/\[\[([^\]|]+)/);
      if (head) { current = head[1].trim(); continue; }
      const summary = current && line.match(/^\s+- Em resumo:\s*(.+)$/);
      if (summary && !map.has(current)) map.set(current, summary[1].trim());
    }
  }
  return map;
}

/**
 * Conversations with at least one user message between `from` and `to`
 * (Paris dates, inclusive), with those messages and the ones that report done
 * work. `domain` comes from the capture (trabalho / pessoal / projetos).
 */
function conversationActivity(root, { from, to }) {
  const since = Date.parse(`${from}T00:00:00Z`) - 86400000;
  const files = walkMarkdown(path.join(root, IMPORTS_DIR), since);
  const dates = [];
  for (let d = from; d <= addDays(to, 1); d = addDays(d, 1)) dates.push(d);
  const sumexamples = digestSumexamples(root, dates);
  const seen = new Set();
  const out = [];
  for (const file of files) {
    let text;
    try { text = fs.readFileSync(file, "utf8"); } catch { continue; }
    const { metadata, body } = parseFrontmatter(text);
    const id = String(metadata.conversation_id || metadata.source_id || file);
    if (seen.has(id)) continue;
    seen.add(id);
    const messages = [];
    for (const chunk of body.split(/\n(?=\*\*[^*:\n]+:\*\*\s*<!--t:)/)) {
      const head = chunk.match(MESSAGE_HEAD_RE);
      if (!head || !/^usu[aá]rio$|^user$|^you$|^voc[eê]$/i.test(head[1].trim())) continue;
      const date = parisDate(head[2]);
      if (!date || date < from || date > to) continue;
      const message = cleanMessage(chunk.slice(head[0].length));
      if (message) messages.push({ date, at: head[2], text: message });
    }
    if (!messages.length) continue;
    const base = path.basename(file, ".md");
    out.push({
      rel: path.relative(root, file).replace(/\\/g, "/"),
      title: String(metadata.title || base).trim(),
      project: String(metadata.ai_project || metadata.topic_project || "").trim(),
      domain: String(metadata.domain || "").trim().toLowerCase(),
      projectDomain: /sem projeto/i.test(path.basename(path.dirname(file))) ? "" : projectDomain(path.dirname(file)),
      provider: String(metadata.provider || "").trim(),
      summary: sumexamples.get(base) || "",
      messages,
      selfReports: messages.filter((m) => SELF_REPORT_RE.test(m.text)),
    });
  }
  return out.sort((a, b) => String(a.messages[0].at).localeCompare(String(b.messages[0].at)));
}

function compact(text) {
  return String(text || "").normalize("NFD").replace(/[̀-ͯ]/g, "").toLowerCase().replace(/[^a-z0-9]+/g, "");
}

/**
 * Work, for the standup: the capture's own domain, or a ticket key in the
 * title, or a project/title naming a glossary term ("Data Hub" ~ "DataHub"). The
 * capture files some work chats as personal (an employer's project), and the
 * glossary is where the user already lists their work vocabulary.
 */
function isWorkConversation(conv, terms = WORK_TERMS) {
  if (ticketsIn(conv.title).length) return true;
  const haystack = compact(`${conv.project} ${conv.title}`);
  if (terms.some((term) => term.length >= 3 && haystack.includes(term))) return true;
  // One chat's own label is noisy (a complaint about a product was filed as
  // work); the project it sits in is not, so its majority decides.
  return (conv.projectDomain || conv.domain) === "trabalho";
}

const projectDomainCache = new Map();
/** The domain most conversations of a project folder carry ("" for no project). */
function projectDomain(dir) {
  if (projectDomainCache.has(dir)) return projectDomainCache.get(dir);
  const counts = {};
  let names = [];
  try { names = fs.readdirSync(dir).filter((name) => name.endsWith(".md")); } catch { /* gone */ }
  for (const name of names) {
    let head = "";
    try {
      const fd = fs.openSync(path.join(dir, name), "r");
      const buffer = Buffer.alloc(2048);
      head = buffer.toString("utf8", 0, fs.readSync(fd, buffer, 0, 2048, 0));
      fs.closeSync(fd);
    } catch { continue; }
    const domain = head.match(/^domain:\s*"?([a-z]+)/m)?.[1];
    if (domain) counts[domain] = (counts[domain] || 0) + 1;
  }
  const top = Object.entries(counts).sort((a, b) => b[1] - a[1])[0];
  const value = top && top[1] >= 3 ? top[0] : "";
  projectDomainCache.set(dir, value);
  return value;
}

let WORK_TERMS = [];
function loadWorkTerms() {
  try {
    WORK_TERMS = require("./user_persona").readProfile().glossary.map(compact).filter(Boolean);
  } catch {
    WORK_TERMS = [];
  }
  return WORK_TERMS;
}

function conversationLines(convs) {
  const lines = [];
  for (const conv of convs) {
    const link = `[[${conv.rel.replace(/\.md$/, "")}|${conv.title}]]`;
    lines.push(`${link}${conv.project ? ` · ${conv.project}` : ""}${conv.summary ? ` — ${firstSentences(conv.summary, 1)}` : ""}`);
    for (const report of conv.selfReports.slice(0, 3)) lines.push(`  - Você disse: “${report.text}”`);
  }
  return lines;
}

// ---------------------------------------------------------------------------
// Actions
// ---------------------------------------------------------------------------

function tagsOf(action) {
  const tags = action.metadata.tags;
  return (Array.isArray(tags) ? tags : String(tags || "").split(",")).map((t) => String(t).trim().toLowerCase());
}

function isWaiting(action) {
  return tagsOf(action).includes("aguardando");
}

function isOpen(action) {
  return ["open", "in_progress", "blocked"].includes(String(action.metadata.status || "open"));
}

function actionDate(action, field) {
  return parisDate(action.metadata[field] || 0);
}

function dueDate(action) {
  const due = String(action.metadata.due_date || action.metadata.due || "").slice(0, 10);
  return /^\d{4}-\d{2}-\d{2}$/.test(due) ? due : "";
}

function actionMeeting(action) {
  return String(action.metadata.source_meeting_id || action.metadata.source_meeting || action.metadata.meeting_id || "");
}

function namedOwner(action) {
  const owner = String(action.metadata.owner || "").trim();
  return owner && !/^(vazio|responsável não mencionado)$/i.test(owner) ? owner : "";
}

function actionLink(action, root) {
  const rel = path.relative(root, action.file).replace(/\\/g, "/").replace(/\.md$/, "");
  const owner = namedOwner(action);
  const suffix = isWaiting(action) && owner ? ` — ${owner}` : "";
  const due = dueDate(action);
  return `[[${rel}|${String(action.metadata.title || "").trim()}]]${suffix}${due ? ` (prazo ${shortDate(due)})` : ""}`;
}

function meetingLink(note) {
  return `[[${note.rel.replace(/\.md$/, "")}|${note.title}]]`;
}

// ---------------------------------------------------------------------------
// Builders (pure: data in, markdown out)
// ---------------------------------------------------------------------------

function frontmatter(fields) {
  const lines = Object.entries(fields).map(([key, value]) => `${key}: ${Array.isArray(value) ? `[${value.join(", ")}]` : JSON.stringify(value)}`);
  return ["---", ...lines, "---", ""].join("\n");
}

function list(lines, empty) {
  // Indented lines are sub-bullets that already carry their own marker.
  return lines.length ? lines.map((line) => (/^\s/.test(line) ? line : `- ${line}`)) : [`- ${empty}`];
}

/**
 * Per-meeting preparation for a day's agenda. Shared with the Notion "Hoje"
 * page, so it returns data, not markdown.
 */
function prepareAgenda({ date, agenda, notes, actions }) {
  const real = agenda.filter((event) => !isPlaceholderEventTitle(event.title));
  const busy = agenda.filter((event) => isPlaceholderEventTitle(event.title));
  const items = real.map((event) => {
    const last = lastOfSeries(event.title, notes, date, event.start_time);
    const fromLast = last ? actions.filter((a) => isOpen(a) && actionMeeting(a) === last.rel) : [];
    const tickets = ticketsIn(`${event.title} ${event.summary || ""} ${last?.summary || ""}`);
    const ticketActions = tickets.length
      ? actions.filter((a) => isOpen(a) && !fromLast.includes(a) && tickets.some((key) => String(a.metadata.jira_key || "").toUpperCase() === key || String(a.metadata.title || "").toUpperCase().includes(key)))
      : [];
    return {
      event,
      last,
      mine: fromLast.filter((a) => !isWaiting(a)),
      waiting: fromLast.filter(isWaiting),
      tickets,
      ticketActions: ticketActions.slice(0, 5),
    };
  });
  return { items, busy };
}

/**
 * The preparation for one meeting as plain lines, for the glasses: they render
 * text only, so no wiki links. Null for a "Busy" block or an untitled event.
 */
function meetingRecap({ event, date, notes = [], actions = [] }) {
  if (!event || !String(event.title || "").trim() || isPlaceholderEventTitle(event.title)) return null;
  const [item] = prepareAgenda({ date: date || event.date, agenda: [event], notes, actions }).items;
  if (!item) return null;
  const plain = (a) => String(a.metadata.title || "").trim().replace(/\.$/, "");
  const lines = [];
  if (item.last) {
    lines.push(`Última vez (${shortDate(item.last.date)}${item.last.bySlot ? ", provável" : ""}): ${item.last.summary || item.last.title}`);
    for (const decision of item.last.decisions.slice(0, 2)) lines.push(`Decidido: ${decision}`);
  } else {
    lines.push("Primeira vez desta série no vault.");
  }
  for (const action of item.mine.slice(0, 3)) lines.push(`Sua ação: ${plain(action)}`);
  for (const action of item.waiting.slice(0, 3)) {
    const owner = namedOwner(action);
    lines.push(`Cobrar: ${plain(action)}${owner ? ` — ${owner}` : ""}`);
  }
  if (item.tickets.length) lines.push(`Tickets: ${item.tickets.join(", ")}`);
  return { lastDate: item.last?.date || "", lastRel: item.last?.rel || "", lines };
}

/** meetingRecap for a calendar event, reading the vault (the provider caches it). */
function recapForEvent(event, options = {}) {
  const root = options.root || vaultPath();
  const date = String(event?.date || "") || parisDate(options.now || Date.now());
  const notes = options.notes || listMeetingNotes(root, {
    from: addDays(date, -120),
    to: date,
    ...(options.calendarEvents ? { calendar: calendarIndex(options.calendarEvents) } : {}),
  });
  const actions = options.actions || listActions({ root, includeInlineTasks: false });
  return meetingRecap({ event, date, notes, actions: [...actions, ...waitingFromNotes(notes)] });
}

function buildMorningBrief({ date, agenda = [], notes = [], actions = [], conversations = [], root, health = [] }) {
  const weekday = WEEKDAYS[weekdayIndex(date)];
  const { items, busy } = prepareAgenda({ date, agenda, notes, actions });
  const out = [
    frontmatter({ title: `Briefing ${date}`, type: "briefing", date, generated_at: new Date().toISOString(), tags: ["briefing", "even-brain"] }),
    `# Briefing de ${weekday}, ${shortDate(date)}`,
    "",
    ...(health.length ? ["## Como você dormiu", "", ...health, ""] : []),
    "## Agenda",
    "",
  ];
  if (!items.length) out.push("Nenhuma reunião com título na agenda.", "");
  for (const item of items) {
    out.push(`### ${item.event.start_time || "?"}–${item.event.end_time || "?"} ${item.event.title}`, "");
    if (item.last) {
      out.push(`- **Última vez (${shortDate(item.last.date)}${item.last.bySlot ? ", provável: mesmo horário" : ""}):** ${meetingLink(item.last)}${item.last.summary ? ` — ${item.last.summary}` : ""}`);
      for (const decision of item.last.decisions.slice(0, 3)) out.push(`  - Decidido: ${decision}`);
    } else {
      out.push("- Primeira vez desta série no vault.");
    }
    for (const action of item.mine) out.push(`- [ ] Sua ação aberta: ${actionLink(action, root)}`);
    for (const action of item.waiting) out.push(`- Cobrar: ${actionLink(action, root)}`);
    if (item.tickets.length) out.push(`- Tickets: ${item.tickets.join(", ")}`);
    for (const action of item.ticketActions) out.push(`  - ${actionLink(action, root)}`);
    out.push("");
  }
  if (busy.length) {
    out.push(`Blocos ocupados: ${busy.map((event) => `${event.start_time}–${event.end_time}`).join(", ")}.`, "");
  }

  const open = actions.filter((a) => isOpen(a) && !isWaiting(a));
  const due = open.filter((a) => dueDate(a) && dueDate(a) <= date).sort((a, b) => dueDate(a).localeCompare(dueDate(b)));
  out.push("## Vence hoje ou atrasada", "", ...list(due.slice(0, 15).map((a) => `[ ] ${actionLink(a, root)}`), "Nada vencendo."), "");

  const chaseBefore = addDays(date, -3);
  const chase = actions
    .filter((a) => isOpen(a) && isWaiting(a))
    .filter((a) => {
      const created = actionDate(a, "created_at");
      return created && created <= chaseBefore && created >= addDays(date, -21);
    })
    .slice(0, 12);
  out.push("## Cobrar (aguardando outros há mais de 3 dias)", "", ...list(chase.map((a) => actionLink(a, root)), "Ninguém para cobrar."), "");

  const yesterday = previousWorkday(date);
  const recent = notes.filter((note) => note.date >= yesterday && note.date < date);
  out.push(`## Desde ${shortDate(yesterday)}`, "", ...list(recent.map((note) => `${meetingLink(note)}${note.type ? ` · ${note.type}` : ""}${note.summary ? ` — ${firstSentences(note.summary, 1)}` : ""}`), "Nenhuma reunião gravada."), "");

  const work = conversations.filter((conv) => isWorkConversation(conv));
  out.push("### Nas conversas com IA (trabalho)", "", ...list(conversationLines(work), "Nenhuma conversa de trabalho capturada."), "");
  const other = conversations.length - work.length;
  if (other) out.push(`_E ${other} ${other === 1 ? "conversa pessoal" : "conversas pessoais"} — veja o resumo diário em 60_Diario/Resumos_IA._`, "");
  return out.join("\n");
}

/** The standup's spoken line about the day's AI conversations. */
function conversationSentence(work) {
  const reports = work.flatMap((conv) => conv.selfReports.map((r) => r.text)).slice(0, 2);
  if (reports.length) return `Pelo que registrei: ${reports.map((t) => firstSentences(t, 1).replace(/[.!?…]+$/, "")).join("; ")}.`;
  if (work.length) return `Também trabalhei em ${work.slice(0, 3).map((c) => c.title).join("; ")}.`;
  return "";
}

function buildStandupDraft({ date, notes = [], actions = [], conversations = [], root }) {
  const work = conversations.filter((conv) => isWorkConversation(conv));
  const personal =conversations.filter((conv) => !isWorkConversation(conv));
  const target = nextWorkday(date);
  const dayNotes = notes.filter((note) => note.date === date);
  const done = actions.filter((a) => String(a.metadata.status) === "done" && actionDate(a, "completed_at") === date && !isWaiting(a));
  const mine = actions.filter((a) => isOpen(a) && !isWaiting(a));
  const createdToday = mine.filter((a) => actionDate(a, "created_at") === date && ["meeting", "suggestion", "notion"].includes(String(a.metadata.source)));
  const dueNext = mine.filter((a) => dueDate(a) && dueDate(a) <= target && !createdToday.includes(a));
  const waitingToday = actions.filter((a) => isOpen(a) && isWaiting(a) && actionDate(a, "created_at") === date);
  const risks = dayNotes.flatMap((note) => note.risks.map((risk) => `${risk} _(${note.title})_`));

  const did = [
    ...dayNotes.map((note) => `Reunião ${meetingLink(note)}${note.summary ? ` — ${firstSentences(note.summary, 1)}` : ""}`),
    ...done.map((a) => `Concluí: ${actionLink(a, root)}`),
  ];
  const next = [...createdToday, ...dueNext].slice(0, 10).map((a) => actionLink(a, root));
  const blockers = [...risks.slice(0, 6), ...waitingToday.slice(0, 6).map((a) => `Aguardando: ${actionLink(a, root)}`)];

  const plain = (a) => String(a.metadata.title || "").trim().replace(/\.$/, "");
  const sentence = [];
  if (dayNotes.length) sentence.push(`Ontem tive ${dayNotes.length} ${dayNotes.length === 1 ? "reunião" : "reuniões"} (${dayNotes.map((n) => n.eventTitle || n.title).join("; ")}).`);
  if (done.length) sentence.push(`Concluí ${done.slice(0, 3).map(plain).join("; ")}.`);
  const talked = conversationSentence(work);
  if (talked) sentence.push(talked);
  if (next.length) sentence.push(`Hoje vou ${[...createdToday, ...dueNext].slice(0, 3).map(plain).map((t) => t.charAt(0).toLowerCase() + t.slice(1)).join("; ")}.`);
  if (risks.length || waitingToday.length) sentence.push(`Ponto de atenção: ${(dayNotes.flatMap((n) => n.risks)[0] || plain(waitingToday[0])).replace(/\.$/, "")}.`);

  return [
    frontmatter({ title: `Daily ${target} (rascunho)`, type: "standup", date: target, based_on: date, generated_at: new Date().toISOString(), tags: ["daily", "even-brain"] }),
    `# Rascunho da daily — ${WEEKDAYS[weekdayIndex(target)]}, ${shortDate(target)}`,
    "",
    `Gerado a partir de ${shortDate(date)}: reuniões gravadas, ações concluídas e ações novas. Revise antes de falar.`,
    "",
    "## Fala pronta",
    "",
    sentence.length ? sentence.join(" ") : "Sem reuniões gravadas nem ações concluídas neste dia.",
    "",
    `## O que fiz (${shortDate(date)})`,
    "",
    ...list(did, "Nada registrado."),
    "",
    "### Nas conversas com IA (trabalho)",
    "",
    ...list(conversationLines(work), "Nenhuma conversa de trabalho capturada. Dica: conte ao ChatGPT ou ao Claude o que você fez (“terminei a spec”, “mandei o e-mail”) e isso aparece aqui."),
    "",
    "## O que vou fazer",
    "",
    ...list(next, "Nenhuma ação nova ou com prazo."),
    "",
    "## Bloqueios e dependências",
    "",
    ...list(blockers, "Nenhum."),
    "",
    ...(personal.length ? [
      "## Fora do trabalho (não entra na fala)",
      "",
      ...list(personal.map((conv) => `[[${conv.rel.replace(/\.md$/, "")}|${conv.title}]]${conv.project ? ` · ${conv.project}` : ""}`), ""),
      "",
    ] : []),
  ].join("\n");
}

function buildWeeklyStatus({ date, notes = [], actions = [], conversations = [], root }) {
  const work = conversations.filter((conv) => isWorkConversation(conv));
  const monday = addDays(date, -((weekdayIndex(date) + 6) % 7));
  const friday = addDays(monday, 4);
  const { year, week } = isoWeek(date);
  const weekNotes = notes.filter((note) => note.date >= monday && note.date <= friday);
  const inWeek = (value) => value && value >= monday && value <= friday;
  const done = actions.filter((a) => String(a.metadata.status) === "done" && inWeek(actionDate(a, "completed_at")) && !isWaiting(a));
  const openMine = actions.filter((a) => isOpen(a) && !isWaiting(a) && inWeek(actionDate(a, "created_at")) && ["meeting", "suggestion", "notion"].includes(String(a.metadata.source)));
  const waiting = actions.filter((a) => isOpen(a) && isWaiting(a) && inWeek(actionDate(a, "created_at")));
  const tickets = [...new Set(weekNotes.flatMap((note) => ticketsIn(`${note.summary} ${note.decisions.join(" ")}`)))];

  const byType = new Map();
  for (const note of weekNotes) {
    const type = note.type || "outras";
    if (!byType.has(type)) byType.set(type, []);
    byType.get(type).push(note);
  }
  const meetingLines = [];
  for (const [type, group] of byType) {
    meetingLines.push(`**${type}** (${group.length})`);
    for (const note of group) meetingLines.push(`- ${shortDate(note.date)} ${meetingLink(note)}${note.summary ? ` — ${firstSentences(note.summary, 1)}` : ""}`);
  }

  return [
    frontmatter({ title: `Status semanal ${year}-W${String(week).padStart(2, "0")}`, type: "weekly-status", week: `${year}-W${String(week).padStart(2, "0")}`, from: monday, to: friday, generated_at: new Date().toISOString(), tags: ["status-semanal", "even-brain"] }),
    `# Status semanal — semana ${week} (${shortDate(monday)} a ${shortDate(friday)})`,
    "",
    `${weekNotes.length} reuniões gravadas · ${done.length} ações concluídas · ${openMine.length} ações novas minhas em aberto · ${waiting.length} aguardando outros${tickets.length ? ` · tickets: ${tickets.join(", ")}` : ""}.`,
    "",
    "## Decisões",
    "",
    ...list(weekNotes.flatMap((note) => note.decisions.map((d) => `${d} _(${shortDate(note.date)})_`)).slice(0, 20), "Nenhuma decisão registrada."),
    "",
    "## Concluído",
    "",
    ...list(done.map((a) => actionLink(a, root)), "Nenhuma ação marcada como concluída no vault."),
    "",
    "## Em andamento (minhas, abertas esta semana)",
    "",
    ...list(openMine.slice(0, 20).map((a) => actionLink(a, root)), "Nenhuma."),
    "",
    "## Riscos e bloqueios",
    "",
    ...list(weekNotes.flatMap((note) => note.risks.map((r) => `${r} _(${shortDate(note.date)})_`)).slice(0, 12), "Nenhum risco registrado."),
    "",
    "## Aguardando outros",
    "",
    ...list(waiting.slice(0, 20).map((a) => actionLink(a, root)), "Ninguém."),
    "",
    "## Reuniões",
    "",
    ...(meetingLines.length ? meetingLines : ["- Nenhuma reunião gravada."]),
    "",
    "## Trabalho nas conversas com IA",
    "",
    ...list(conversationLines(work), "Nenhuma conversa de trabalho capturada."),
    "",
  ].join("\n");
}

/**
 * Personal, for the personal weekly: not from a meeting, filed under a real
 * project, and naming no ticket or work term. Captures still filed under the
 * import's placeholder project say nothing about which side they belong to.
 */
function isPersonalAction(action, terms = WORK_TERMS) {
  const m = action.metadata || {};
  if (String(m.source || "") === "meeting") return false;
  const project = String(m.project || "").trim();
  if (!project || /^chatgpt import$/i.test(project)) return false;
  if (ticketsIn(m.title).length) return false;
  const haystack = compact(`${project} ${m.title || ""}`);
  return !terms.some((term) => term.length >= 3 && haystack.includes(term));
}

function workoutLine(session) {
  const summary = session.summary || {};
  const parts = [String(session.routineTitle || session.routineId || "Treino").trim()];
  if (summary.durationMinutes) parts.push(`${summary.durationMinutes} min`);
  if (summary.sets) parts.push(`${summary.sets} séries`);
  return `${shortDate(parisDate(session.endedAt || session.startedAt))} ${parts.join(" · ")}`;
}

function buildPersonalWeekly({ date, conversations = [], actions = [], workouts = [], root, health = [] }) {
  const monday = addDays(date, -((weekdayIndex(date) + 6) % 7));
  const sunday = addDays(monday, 6);
  const { year, week } = isoWeek(date);
  const weekKey = `${year}-W${String(week).padStart(2, "0")}`;
  const inWeek = (value) => value && value >= monday && value <= sunday;
  const personal = conversations.filter((conv) => !isWorkConversation(conv));
  const mine = actions.filter((a) => isPersonalAction(a));
  const done = mine.filter((a) => String(a.metadata.status) === "done" && inWeek(actionDate(a, "completed_at")));
  const coming = mine
    .filter((a) => isOpen(a) && dueDate(a) && dueDate(a) <= addDays(sunday, 7))
    .sort((a, b) => dueDate(a).localeCompare(dueDate(b)));
  const created = mine.filter((a) => isOpen(a) && inWeek(actionDate(a, "created_at")) && !coming.includes(a));
  const trained = workouts
    .filter((s) => String(s.status || "finished") === "finished" && inWeek(parisDate(s.endedAt || s.startedAt || 0)))
    .sort((a, b) => String(a.endedAt || a.startedAt).localeCompare(String(b.endedAt || b.startedAt)));

  // By the AI project the conversation sits in: the user already sorts their
  // life into those (family, finances, a person), so that is the grouping.
  const bySubject = new Map();
  for (const conv of personal) {
    const subject = conv.project || "Sem projeto";
    if (!bySubject.has(subject)) bySubject.set(subject, []);
    bySubject.get(subject).push(conv);
  }
  const subjects = [...bySubject].sort((a, b) => (a[0] === "Sem projeto") - (b[0] === "Sem projeto") || b[1].length - a[1].length);
  const subjectLines = [];
  for (const [subject, group] of subjects) {
    subjectLines.push(`### ${subject} (${group.length})`, "");
    for (const conv of group) {
      subjectLines.push(`- [[${conv.rel.replace(/\.md$/, "")}|${conv.title}]]${conv.summary ? ` — ${firstSentences(conv.summary, 1)}` : ""}`);
      for (const report of conv.selfReports.slice(0, 2)) subjectLines.push(`  - Você disse: “${report.text}”`);
    }
    subjectLines.push("");
  }

  return [
    frontmatter({ title: `Resumo pessoal ${weekKey}`, type: "personal-weekly", week: weekKey, from: monday, to: sunday, generated_at: new Date().toISOString(), tags: ["resumo-pessoal", "even-brain"] }),
    `# Resumo pessoal — semana ${week} (${shortDate(monday)} a ${shortDate(sunday)})`,
    "",
    `${personal.length} ${personal.length === 1 ? "conversa pessoal" : "conversas pessoais"} · ${trained.length} ${trained.length === 1 ? "treino" : "treinos"} · ${done.length} ${done.length === 1 ? "pendência resolvida" : "pendências resolvidas"} · ${coming.length} com prazo até ${shortDate(addDays(sunday, 7))}.`,
    "",
    "## Por assunto",
    "",
    ...(subjectLines.length ? subjectLines : ["Nenhuma conversa pessoal capturada nesta semana.", ""]),
    "## Treinos",
    "",
    ...list(trained.map(workoutLine), "Nenhum treino registrado no app nesta semana."),
    "",
    ...(health.length ? ["## Saúde (Apple Health, só médias)", "", ...health, ""] : []),
    "## Resolvido",
    "",
    ...list(done.map((a) => actionLink(a, root)), "Nenhuma pendência pessoal marcada como concluída."),
    "",
    "## Prazos até a próxima semana",
    "",
    ...list(coming.slice(0, 15).map((a) => `[ ] ${actionLink(a, root)}`), "Nenhum prazo pessoal."),
    "",
    "## Novas pendências",
    "",
    ...list(created.slice(0, 15).map((a) => actionLink(a, root)), "Nenhuma."),
    "",
  ].join("\n");
}

function loadWorkoutSessions(profile = "primary") {
  try {
    const history = require("./workout/store").loadHistory(profile);
    return Array.isArray(history) ? history : [];
  } catch {
    return [];
  }
}

// ---------------------------------------------------------------------------
// I/O
// ---------------------------------------------------------------------------

function loadCalendar() {
  try {
    const { loadDefaultMeetings } = require("./calendar_manager");
    return loadDefaultMeetings()?.meetings || [];
  } catch {
    return [];
  }
}

/** date → that day's named events, for notes that never recorded their event. */
function calendarIndex(events) {
  const map = new Map();
  for (const event of events) {
    if (!event.date || !event.start_time || isPlaceholderEventTitle(event.title)) continue;
    if (!map.has(event.date)) map.set(event.date, []);
    map.get(event.date).push(event);
  }
  return map;
}

function minutesOf(hhmm) {
  const match = String(hhmm || "").match(/^(\d{1,2}):(\d{2})/);
  return match ? Number(match[1]) * 60 + Number(match[2]) : null;
}

/**
 * The named event a recording started at belongs to: the closest start within
 * 20 minutes (a daily at 09:45 recorded from 09:57), as meeting_postprocess
 * matches. A 09:00–10:30 webinar still running at 09:46 does not win over the
 * 09:45 daily.
 */
function eventAt(calendar, date, time) {
  const at = minutesOf(time);
  if (at == null) return "";
  const best = (calendar.get(date) || [])
    .map((event) => ({ event, delta: Math.abs(minutesOf(event.start_time) - at) }))
    .filter((item) => item.delta <= 20)
    .sort((a, b) => a.delta - b.delta)[0];
  return best ? String(best.event.title || "").trim() : "";
}

function outputFile(root, kind, date) {
  if (kind === "personal") {
    const { year, week } = isoWeek(date);
    return path.join(root, PERSONAL_DIR, `${year}-W${String(week).padStart(2, "0")}-resumo-pessoal.md`);
  }
  if (kind === "weekly") {
    const { year, week } = isoWeek(date);
    return path.join(root, OUT_DIR, `${year}-W${String(week).padStart(2, "0")}-status-semanal.md`);
  }
  if (kind === "standup") return path.join(root, OUT_DIR, `${nextWorkday(date)}-daily-rascunho.md`);
  return path.join(root, OUT_DIR, `${date}-briefing.md`);
}

function parisHour(now) {
  return Number(new Intl.DateTimeFormat("en-GB", { timeZone: TIMEZONE, hour: "2-digit", hour12: false }).format(new Date(now)));
}

/**
 * The day a brief is about when no date is given. The scheduled tasks start
 * late when the PC was off at 18:00, so a standup that runs the next morning
 * (or on Saturday) is still about the last workday — never an empty weekend
 * that would overwrite Monday's draft.
 *
 * The personal weekly is about the last week that has ended: on Sunday that is
 * this one, on any other day the one before.
 */
function defaultDate(kind, now = Date.now()) {
  const today = parisDate(now);
  if (kind === "personal") return weekdayIndex(today) === 0 ? today : addDays(today, -weekdayIndex(today));
  if (kind !== "standup") return today;
  const weekend = [0, 6].includes(weekdayIndex(today));
  return weekend || parisHour(now) < 12 ? previousWorkday(today) : today;
}

function generate(kind, options = {}) {
  const root = options.root || vaultPath();
  const date = options.date || defaultDate(kind, options.now || Date.now());
  const events = options.calendar || loadCalendar();
  const calendar = calendarIndex(events);
  const ownActions = options.actions || listActions({ root, includeInlineTasks: false });
  const file = outputFile(root, kind, date);
  if (options.ifMissing && fs.existsSync(file)) return { kind, date, file, markdown: "", skipped: "exists" };
  const notes = options.notes || (kind === "personal" ? [] : listMeetingNotes(root, { from: addDays(date, kind === "morning" ? -120 : -10), to: date, calendar }));
  const actions = [...ownActions, ...waitingFromNotes(notes)];
  // The conversations of the period each brief is about: since the last
  // workday (weekend included) for the morning, the day itself for the
  // standup, Monday to Friday for the weekly, the whole week for personal.
  const monday = addDays(date, -((weekdayIndex(date) + 6) % 7));
  const span = kind === "morning" ? { from: previousWorkday(date), to: addDays(date, -1) }
    : kind === "weekly" ? { from: monday, to: addDays(monday, 4) }
      : kind === "personal" ? { from: monday, to: addDays(monday, 6) }
        : { from: date, to: date };
  const conversations = options.conversations || conversationActivity(root, span);
  if (!options.conversations) loadWorkTerms();
  let markdown;
  if (kind === "morning") {
    const agenda = events.filter((event) => event.date === date).sort((a, b) => String(a.start_time).localeCompare(String(b.start_time)));
    const health = options.health || healthBrief.morningHealthLines(options.healthStore || healthBrief.loadStore(), date);
    markdown = buildMorningBrief({ date, agenda, notes, actions, conversations, root, health });
  } else if (kind === "standup") {
    markdown = buildStandupDraft({ date, notes, actions, conversations, root });
  } else if (kind === "weekly") {
    markdown = buildWeeklyStatus({ date, notes, actions, conversations, root });
  } else if (kind === "personal") {
    const workouts = options.workouts || loadWorkoutSessions(options.workoutProfile);
    const health = options.health || healthBrief.weeklyHealthLines(options.healthStore || healthBrief.loadStore(), monday);
    markdown = buildPersonalWeekly({ date, conversations, actions, workouts, root, health });
  } else {
    throw new Error(`unknown brief: ${kind}`);
  }
  if (options.write !== false) {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, markdown, "utf8");
  }
  return { kind, date, file, markdown };
}

function runCli(argv) {
  const kind = argv[2];
  const dateIndex = argv.indexOf("--date");
  const date = dateIndex > 0 ? argv[dateIndex + 1] : undefined;
  if (!["morning", "standup", "weekly", "personal"].includes(kind) || (date && !/^\d{4}-\d{2}-\d{2}$/.test(date))) {
    console.error("Usage: daily_brief.js morning|standup|weekly|personal [--date YYYY-MM-DD] [--print] [--if-missing]");
    process.exitCode = 2;
    return;
  }
  const print = argv.includes("--print");
  const result = generate(kind, { date, write: !print, ifMissing: argv.includes("--if-missing") && !print });
  if (print) console.log(result.markdown);
  else console.log(JSON.stringify({ ok: true, kind, date: result.date, file: result.file, ...(result.skipped ? { skipped: result.skipped } : {}) }));
}

if (require.main === module) {
  try {
    runCli(process.argv);
  } catch (error) {
    console.error(error.stack || error.message);
    process.exitCode = 1;
  }
}

module.exports = {
  waitingFromNotes,
  buildMorningBrief,
  buildPersonalWeekly,
  buildStandupDraft,
  buildWeeklyStatus,
  conversationActivity,
  defaultDate,
  generate,
  isPersonalAction,
  lastOfSeries,
  listMeetingNotes,
  meetingRecap,
  nextWorkday,
  parisDate,
  prepareAgenda,
  readMeetingNote,
  recapForEvent,
  seriesKey,
  ticketsIn,
};

"use strict";

/**
 * action_suggestions.js — nothing becomes a task until the user says so.
 *
 * Conversations and meetings used to write action notes by themselves; the list
 * reached 654 open actions and 32 done, and nobody read it. They now add a
 * SUGGESTION here. The user accepts it (it becomes an action in 80_Acoes),
 * ignores it, or does nothing: it expires after EXPIRE_DAYS.
 *
 * When a later conversation shows something was done (tools/suggestion_engine.js),
 * the suggestion — or the accepted action — is closed with the sentence that
 * proves it. Every automatic decision keeps that evidence and can be undone.
 *
 * Store: 99_Config/action-suggestions.json. Three processes write it (provider,
 * capture server's engine, Notion sync), so every change goes through mutate(),
 * which holds a lock file and re-reads the store before changing it.
 */

const crypto = require("crypto");
const fs = require("fs");
const path = require("path");
const {
  completeAction, createAction, findActionById, listActions, normalizeDueDate, normalizePriority, updateAction, vaultPath,
} = require("./actions_manager");

const EXPIRE_DAYS = 14;
const KEEP_RESOLVED_DAYS = 60;
const REMINDER_TAG = "lembrete";
const ACTIVE = new Set(["open", "in_progress", "blocked"]);
const LOCK_STALE_MS = 30000;

function storeFile(root = vaultPath()) {
  return path.join(root, "99_Config", "action-suggestions.json");
}

function emptyStore() {
  return { version: 1, scanned: {}, items: [], closed: [] };
}

function sleepSync(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

function readStore(root = vaultPath()) {
  const file = storeFile(root);
  let text;
  try {
    text = fs.readFileSync(file, "utf8");
  } catch (error) {
    if (error.code === "ENOENT") return emptyStore();
    throw error;
  }
  // A damaged store must not be silently replaced by an empty one: the next
  // write would erase every decision the user made.
  const parsed = JSON.parse(text.replace(/^\uFEFF/, ""));
  return { ...emptyStore(), ...parsed };
}

function writeStore(root, store) {
  const file = storeFile(root);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const temp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(temp, `${JSON.stringify(store, null, 2)}\n`, "utf8");
  // OneDrive holds a file for a moment while it uploads it.
  for (let attempt = 0; ; attempt += 1) {
    try { fs.renameSync(temp, file); return; } catch (error) {
      if (attempt >= 8 || !["EPERM", "EBUSY", "EACCES", "UNKNOWN"].includes(error.code)) {
        try { fs.unlinkSync(temp); } catch { /* nothing to clean */ }
        throw error;
      }
      sleepSync(100 * (attempt + 1));
    }
  }
}

function withLock(root, fn) {
  const lock = `${storeFile(root)}.lock`;
  fs.mkdirSync(path.dirname(lock), { recursive: true });
  // Short, because the provider waits here with a meeting possibly running.
  const deadline = Date.now() + 1500;
  for (;;) {
    try {
      fs.closeSync(fs.openSync(lock, "wx"));
      break;
    } catch (error) {
      if (!["EEXIST", "EPERM"].includes(error.code)) throw error;
      let age = 0;
      try { age = Date.now() - fs.statSync(lock).mtimeMs; } catch { continue; }
      if (age > LOCK_STALE_MS) { try { fs.unlinkSync(lock); } catch { /* another process took it */ } continue; }
      if (Date.now() > deadline) throw new Error("suggestions_busy");
      sleepSync(40);
    }
  }
  try { return fn(); } finally { try { fs.unlinkSync(lock); } catch { /* already gone */ } }
}

/** Run one change on the freshest store. `fn` must be synchronous. */
function mutate(root, fn, now = Date.now()) {
  return withLock(root, () => {
    const store = readStore(root);
    expire(store, now);
    const result = fn(store);
    writeStore(root, store);
    return result;
  });
}

function fold(value) {
  return String(value || "").normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
}

const STOPWORDS = new Set("a o as os um uma de do da dos das em no na nos nas para pra por com e ou que se the to of for and in on an le la les un une des et pour avec".split(" "));

function words(value) {
  return new Set(fold(value).split(" ").filter((word) => word.length > 1 && !STOPWORDS.has(word)));
}

/** Two titles that name the same thing: most of the shorter one is in the other. */
function sameThing(a, b) {
  const left = words(a);
  const right = words(b);
  const small = Math.min(left.size, right.size);
  if (!small) return fold(a) === fold(b);
  let shared = 0;
  for (const word of left) if (right.has(word)) shared += 1;
  if (small < 3) return shared === small && left.size === right.size;
  return shared / small >= 0.75;
}

function expire(store, now = Date.now()) {
  for (const item of store.items) {
    if (item.status !== "suggested") continue;
    // Saved before every suggestion carried a date.
    if (!item.date && item.date_proposed === undefined) Object.assign(item, { date: proposeDate(item.priority, now), date_proposed: true });
    // A reminder for a future date stays until that date has passed. A date we
    // only proposed does not keep an unanswered suggestion alive.
    const base = Math.max(Date.parse(item.created_at) || now, item.date && !item.date_proposed ? Date.parse(`${item.date}T00:00:00Z`) || 0 : 0);
    if (now - base > EXPIRE_DAYS * 86400000) {
      Object.assign(item, { status: "expired", resolved_at: new Date(now).toISOString(), resolved_by: "auto" });
    }
  }
  const keepAfter = now - KEEP_RESOLVED_DAYS * 86400000;
  store.items = store.items.filter((item) => item.status === "suggested" || !(Date.parse(item.resolved_at) < keepAfter));
  store.closed = (store.closed || []).filter((item) => !(Date.parse(item.at) < keepAfter));
}

// What was ignored stays ignored. What was done or expired may honestly come
// up again later ("marcar consulta"), just not in the same fortnight.
function blocksRepeat(item, now) {
  if (["suggested", "ignored"].includes(item.status)) return true;
  return now - Date.parse(item.resolved_at) < EXPIRE_DAYS * 86400000;
}

function cleanDate(value) {
  const date = normalizeDueDate(value).slice(0, 10);
  return /^\d{4}-\d{2}-\d{2}$/.test(date) && Number.isFinite(Date.parse(date)) ? date : "";
}

const WEEKDAYS = [["domingo", "sunday", "dimanche"], ["segunda", "monday", "lundi"], ["terca", "tuesday", "mardi"], ["quarta", "wednesday", "mercredi"], ["quinta", "thursday", "jeudi"], ["sexta", "friday", "vendredi"], ["sabado", "saturday", "samedi"]];
const DAYS_BY_PRIORITY = { P1: 1, P2: 3, P3: 7, P4: 14 };

function plusDays(day, days) {
  return new Date(Date.parse(`${day}T12:00:00Z`) + days * 86400000).toISOString().slice(0, 10);
}

/** "até sexta", "amanhã", "15/01": the date a deadline said in words points to, or "". */
function dateFromWords(value, today) {
  const exact = cleanDate(value);
  if (exact) return exact;
  const text = ` ${fold(value)} `;
  if (/ (hoje|today|aujourd hui) /.test(text)) return today;
  if (/ (depois de amanha|day after tomorrow|apres demain) /.test(text)) return plusDays(today, 2);
  if (/ (amanha|tomorrow|demain) /.test(text)) return plusDays(today, 1);
  const weekday = WEEKDAYS.findIndex((names) => names.some((name) => text.includes(` ${name} `)));
  if (weekday >= 0) return plusDays(today, ((weekday - new Date(`${today}T12:00:00Z`).getUTCDay() + 7) % 7) || 7);
  const short = String(value || "").match(/\b(\d{1,2})\/(\d{1,2})\b/);
  if (short) {
    const at = (year) => cleanDate(`${year}-${short[2].padStart(2, "0")}-${short[1].padStart(2, "0")}`);
    const year = Number(today.slice(0, 4));
    return at(year) >= today ? at(year) : at(year + 1);
  }
  return "";
}

/**
 * A date to propose when nobody said one: sooner the more urgent it is, never
 * on a weekend. The user changes it with one click before accepting.
 */
function proposeDate(priority, now = Date.now()) {
  const day = plusDays(parisDay(now), DAYS_BY_PRIORITY[normalizePriority(priority)] || DAYS_BY_PRIORITY.P3);
  const weekday = new Date(`${day}T12:00:00Z`).getUTCDay();
  return weekday === 6 ? plusDays(day, 2) : weekday === 0 ? plusDays(day, 1) : day;
}

function toSuggestion(input, now) {
  const title = String(input.title || "").replace(/\s+/g, " ").trim().slice(0, 160);
  if (!title) return null;
  const createdAt = new Date(now).toISOString();
  const today = parisDay(now);
  let said = dateFromWords(input.date, today);
  if (input.date_proposed === true && said < today) said = ""; // a guess in the past helps nobody
  return {
    id: `sug-${createdAt.replace(/[-:.TZ]/g, "").slice(0, 14)}-${crypto.randomBytes(3).toString("hex")}`,
    title,
    description: String(input.description || "").trim().slice(0, 1500),
    kind: input.kind === "reminder" ? "reminder" : "action",
    date: said || proposeDate(input.priority, now),
    // Proposed by Even Brain, not said by anyone: the lists say so.
    date_proposed: !said || input.date_proposed === true,
    priority: normalizePriority(input.priority),
    project: String(input.project || "").trim(),
    source: input.source || "conversation",
    source_note: String(input.source_note || ""),
    source_title: String(input.source_title || ""),
    source_url: /^https:\/\//.test(String(input.source_url || "")) ? input.source_url : "",
    calendar_event_id: String(input.calendar_event_id || ""),
    ticket: String(input.ticket || ""),
    evidence: String(input.evidence || "").trim().slice(0, 500),
    status: "suggested",
    created_at: createdAt,
    resolved_at: "",
    resolved_by: "",
    resolution: "",
    action_id: "",
  };
}

/**
 * Add suggestions, skipping anything already suggested (an ignored one must not
 * come back reworded from the next chat) or already an open action.
 */
function addSuggestions(inputs, options = {}) {
  const root = options.root || vaultPath();
  const now = options.now || Date.now();
  const list = (inputs || []).filter(Boolean);
  if (!list.length) return [];
  const open = (options.actions || listActions({ root, includeInlineTasks: false })).filter((a) => ACTIVE.has(a.metadata.status));
  return mutate(root, (store) => {
    const added = [];
    for (const input of list) {
      const item = toSuggestion(input, now);
      if (!item) continue;
      if (store.items.some((known) => blocksRepeat(known, now) && sameThing(known.title, item.title))) continue;
      if (open.some((action) => sameThing(action.metadata.title, item.title))) continue;
      if (!item.project && options.project) item.project = options.project;
      store.items.push(item);
      added.push(item);
    }
    return added;
  }, now);
}

function describe(item) {
  const note = item.source_note ? path.posix.basename(item.source_note.replace(/\\/g, "/"), ".md") : "";
  return [
    item.description,
    item.evidence ? `> ${item.evidence}` : "",
    note ? `Origem: [[${note}]]` : "",
    item.source_url ? `Link: ${item.source_url}` : "",
  ].filter(Boolean).join("\n\n");
}

/** The user's decision on a suggestion: accept, ignore or done. Safe to repeat. */
function decide(id, decision, options = {}) {
  const root = options.root || vaultPath();
  const now = options.now || Date.now();
  const by = options.by || "user";
  if (!["accept", "ignore", "done"].includes(decision)) throw new Error("unknown_decision");
  return mutate(root, (store) => {
    const item = store.items.find((entry) => entry.id === id);
    if (!item) return { ok: false, error: "suggestion_not_found" };
    // A second tap, or the same decision arriving from Notion: nothing to do.
    if (!["suggested", "expired"].includes(item.status)) return { ok: true, unchanged: true, suggestion: item };
    const stamp = { resolved_at: new Date(now).toISOString(), resolved_by: by, resolution: String(options.evidence || "").slice(0, 500), resolution_note: String(options.source_note || "") };
    if (decision === "ignore") Object.assign(item, stamp, { status: "ignored" });
    if (decision === "done") Object.assign(item, stamp, { status: "done" });
    let action = null;
    if (decision === "accept") {
      if (options.title) item.title = String(options.title).trim().slice(0, 160) || item.title;
      // "" is the user clearing the date on purpose; nothing sent keeps the one shown.
      if (options.date !== undefined) item.date = cleanDate(options.date);
      if (options.priority) item.priority = normalizePriority(options.priority);
      action = createAction({
        title: item.title,
        description: describe(item),
        project: item.project,
        priority: item.priority,
        due: item.date,
        source: "suggestion",
        source_id: item.id,
        source_meeting: item.source === "meeting" ? item.source_note : "",
        google_calendar_event_id: item.calendar_event_id,
        jira_key: item.ticket,
        created_at: stamp.resolved_at,
        tags: [...(item.kind === "reminder" ? [REMINDER_TAG] : []), ...(item.source === "meeting" ? ["meeting"] : [])],
      }, { root });
      Object.assign(item, stamp, { status: "accepted", action_id: action.metadata.id });
    }
    return { ok: true, suggestion: item, action };
  }, now);
}

/** Change a pending suggestion (its title, date or priority were edited in Notion). */
function edit(id, changes, options = {}) {
  const root = options.root || vaultPath();
  return mutate(root, (store) => {
    const item = store.items.find((entry) => entry.id === id && entry.status === "suggested");
    if (!item) return { ok: false, error: "suggestion_not_found" };
    if (changes.title) item.title = String(changes.title).trim().slice(0, 160);
    if (changes.date !== undefined && cleanDate(changes.date) !== item.date) Object.assign(item, { date: cleanDate(changes.date), date_proposed: false });
    if (changes.priority) item.priority = normalizePriority(changes.priority);
    return { ok: true, suggestion: item };
  }, options.now);
}

/** Close an accepted action because the user said, in a conversation, it is done. */
function closeAction(actionId, proof = {}, options = {}) {
  const root = options.root || vaultPath();
  const now = options.now || Date.now();
  return mutate(root, (store) => {
    const action = findActionById(actionId, { root });
    if (!action || !ACTIVE.has(action.metadata.status)) return { ok: false, error: "action_not_open" };
    const at = new Date(now).toISOString();
    const previous = action.metadata.status;
    completeAction(action.file, { root, completed_at: at });
    updateAction(action.file, {
      completed_by: "conversation",
      completed_evidence: String(proof.evidence || "").replace(/\s+/g, " ").slice(0, 400),
      completed_note: String(proof.source_note || ""),
    }, { root });
    store.closed.push({
      action_id: actionId, title: action.metadata.title, at, evidence: String(proof.evidence || "").slice(0, 500),
      source_note: String(proof.source_note || ""), previous,
    });
    return { ok: true, title: action.metadata.title, todoist_task_id: action.metadata.todoist_task_id || "" };
  }, now);
}

/** Take back a decision. An accepted suggestion is undone by closing its action instead. */
function undo(id, options = {}) {
  const root = options.root || vaultPath();
  const now = options.now || Date.now();
  return mutate(root, (store) => {
    const item = store.items.find((entry) => entry.id === id);
    if (item) {
      if (item.status === "accepted") return { ok: false, error: "already_an_action" };
      Object.assign(item, { status: "suggested", created_at: new Date(now).toISOString(), resolved_at: "", resolved_by: "", resolution: "" });
      return { ok: true, suggestion: item };
    }
    const entry = [...store.closed].reverse().find((closed) => closed.action_id === id);
    const action = entry && findActionById(id, { root });
    if (!action) return { ok: false, error: "not_found" };
    updateAction(action.file, { status: entry.previous || "open", completed_at: "", completed_by: "", completed_evidence: "", completed_note: "" }, { root });
    store.closed = store.closed.filter((closed) => closed.action_id !== id);
    return { ok: true, action_id: id };
  }, now);
}

function parisDay(now = Date.now()) {
  return new Intl.DateTimeFormat("en-CA", { timeZone: require("./user_timezone").userTimezone() }).format(new Date(now));
}

const PRIORITY_RANK = { P1: 0, P2: 1, P3: 2, P4: 3 };

function byDateThenPriority(a, b) {
  return (a.date || "9999").localeCompare(b.date || "9999") || (PRIORITY_RANK[a.priority] ?? 2) - (PRIORITY_RANK[b.priority] ?? 2);
}

function isReminder(action) {
  const tags = Array.isArray(action.metadata.tags) ? action.metadata.tags : String(action.metadata.tags || "").split(",");
  return tags.some((tag) => String(tag).trim().toLowerCase() === REMINDER_TAG);
}

function actionView(action, today, now) {
  const m = action.metadata;
  const date = String(m.due_date || m.due || "").slice(0, 10);
  return {
    id: m.id, type: "action", title: m.title, description: String(m.description || "").slice(0, 1500), kind: isReminder(action) ? "reminder" : "action",
    date, priority: m.priority, project: m.project || "", status: m.status,
    ...(date ? {} : { proposedDate: proposeDate(m.priority, now) }),
    when: !date ? "someday" : date < today ? "overdue" : date === today ? "today" : "upcoming",
  };
}

function suggestionView(item) {
  return {
    id: item.id, type: "suggestion", title: item.title, description: item.description, kind: item.kind,
    date: item.date, dateProposed: Boolean(item.date) && item.date_proposed === true,
    priority: item.priority, project: item.project, source: item.source, sourceTitle: item.source_title, sourceUrl: item.source_url,
    sourceNote: item.source_note, evidence: item.evidence, createdAt: item.created_at,
  };
}

/**
 * Everything the dashboard, the glasses and Notion show, computed once: what
 * waits for a decision, what is due, and what was closed without being asked.
 */
function board(options = {}) {
  const root = options.root || vaultPath();
  const now = options.now || Date.now();
  const today = parisDay(now);
  const store = readStore(root);
  expire(store, now);
  const actions = (options.actions || listActions({ root, includeInlineTasks: false }))
    .filter((action) => ACTIVE.has(action.metadata.status))
    .map((action) => actionView(action, today, now))
    .sort(byDateThenPriority);
  const suggestions = store.items.filter((item) => item.status === "suggested").map(suggestionView).sort(byDateThenPriority);
  const since = now - 7 * 86400000;
  const autoClosed = [
    ...store.closed.map((entry) => ({ id: entry.action_id, title: entry.title, at: entry.at, evidence: entry.evidence, sourceNote: entry.source_note })),
    ...store.items.filter((item) => item.status === "done" && item.resolved_by === "conversation")
      .map((item) => ({ id: item.id, title: item.title, at: item.resolved_at, evidence: item.resolution, sourceNote: item.resolution_note || "" })),
  ].filter((entry) => Date.parse(entry.at) >= since).sort((a, b) => b.at.localeCompare(a.at));
  const due = actions.filter((action) => ["overdue", "today"].includes(action.when));
  return {
    date: today,
    counts: {
      suggestions: suggestions.length, due: due.length, open: actions.length,
      reminders: due.filter((action) => action.kind === "reminder").length, autoClosed: autoClosed.length,
    },
    suggestions, actions, autoClosed,
    // For the new-action form: the date each priority would get.
    proposedDates: Object.fromEntries(Object.keys(DAYS_BY_PRIORITY).map((priority) => [priority, proposeDate(priority, now)])),
  };
}

module.exports = {
  EXPIRE_DAYS, REMINDER_TAG, addSuggestions, board, closeAction, decide, dateFromWords, edit, fold, isReminder, mutate, proposeDate, readStore, sameThing, storeFile, undo,
};

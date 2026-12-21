// Normalized view models shared by the iPhone/browser cockpit and the G2.
//
// The cockpit used to build "what is happening today" client-side out of ~14
// parallel API calls, each returning a different raw envelope. That is what made
// the first paint slow and the code impossible to reuse on the glasses. This
// module owns the *shape* of the answer instead: the provider gathers raw data
// with the helpers it already has, hands it here, and both surfaces render the
// same normalized model.
//
// Everything here is pure — no fs, no network, no provider imports — so it can
// be unit-tested with fixtures and reused from the G2 renderer.

const DAY_MS = 24 * 60 * 60 * 1000;

// --- small helpers ---------------------------------------------------------

function asArray(value) {
  return Array.isArray(value) ? value : [];
}

function asObject(value) {
  return value && typeof value === "object" ? value : {};
}

function pad(n) {
  return String(n).padStart(2, "0");
}

const { userTimezone } = require("./user_timezone");

/** YYYY-MM-DD for a Date in a given IANA timezone (not the host timezone). */
function dateKeyInZone(date, timeZone = userTimezone()) {
  try {
    const parts = new Intl.DateTimeFormat("en-CA", {
      timeZone,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
    }).formatToParts(date);
    const get = (type) => parts.find((p) => p.type === type)?.value || "";
    return `${get("year")}-${get("month")}-${get("day")}`;
  } catch {
    return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
  }
}

const WEEKDAY_KEYS = ["sunday", "monday", "tuesday", "wednesday", "thursday", "friday", "saturday"];

function weekdayKeyInZone(date, timeZone = userTimezone()) {
  try {
    const name = new Intl.DateTimeFormat("en-US", { timeZone, weekday: "long" }).format(date);
    return String(name || "").toLowerCase();
  } catch {
    return WEEKDAY_KEYS[date.getDay()];
  }
}

/**
 * Human freshness label. Deliberately not a bare timestamp: a raw ISO string
 * tells you nothing about whether a sync is healthy.
 */
function freshnessLabel(iso, now = new Date(), language = "en") {
  const copy = {
    en: { never: "never", now: "just now", min: (n) => `${n} min ago`, hour: (n) => `${n}h ago`, day: (n) => `${n}d ago` },
    pt: { never: "nunca", now: "agora mesmo", min: (n) => `há ${n} min`, hour: (n) => `há ${n}h`, day: (n) => `há ${n}d` },
    fr: { never: "jamais", now: "à l’instant", min: (n) => `il y a ${n} min`, hour: (n) => `il y a ${n} h`, day: (n) => `il y a ${n} j` },
  }[language] || null;
  const t = copy || { never: "never", now: "just now", min: (n) => `${n} min ago`, hour: (n) => `${n}h ago`, day: (n) => `${n}d ago` };
  if (!iso) return t.never;
  const then = new Date(iso).getTime();
  if (!Number.isFinite(then)) return t.never;
  const deltaMs = Math.max(0, now.getTime() - then);
  const minutes = Math.floor(deltaMs / 60000);
  if (minutes < 1) return t.now;
  if (minutes < 60) return t.min(minutes);
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return t.hour(hours);
  return t.day(Math.floor(hours / 24));
}

function ageMinutes(iso, now = new Date()) {
  if (!iso) return null;
  const then = new Date(iso).getTime();
  if (!Number.isFinite(then)) return null;
  return Math.max(0, Math.floor((now.getTime() - then) / 60000));
}

/** Absolute epoch ms for a calendar meeting {date, start_time} in a timezone. */
function meetingStartMs(meeting, timeZone = userTimezone()) {
  const date = String(meeting?.date || "").trim();
  if (!date) return Number.POSITIVE_INFINITY;
  const time = String(meeting?.start_time || "00:00").trim();
  // Interpret the wall-clock value in the calendar's timezone by measuring the
  // offset that timezone had at that instant.
  const naive = Date.parse(`${date}T${time.length === 5 ? `${time}:00` : time}Z`);
  if (!Number.isFinite(naive)) return Number.POSITIVE_INFINITY;
  try {
    const probe = new Date(naive);
    const local = new Intl.DateTimeFormat("en-US", {
      timeZone,
      hour12: false,
      year: "numeric", month: "2-digit", day: "2-digit",
      hour: "2-digit", minute: "2-digit", second: "2-digit",
    }).formatToParts(probe);
    const get = (type) => Number(local.find((p) => p.type === type)?.value || 0);
    const asUtc = Date.UTC(get("year"), get("month") - 1, get("day"), get("hour") % 24, get("minute"), get("second"));
    return naive - (asUtc - naive);
  } catch {
    return naive;
  }
}

// --- Today view model ------------------------------------------------------

const MEETINGS_VISIBLE = 3;
const ACTIONS_VISIBLE = 5;
const NOTES_VISIBLE = 1;

function normalizeMeeting(meeting, options = {}) {
  const { timezone = userTimezone(), now = new Date() } = options;
  const startMs = meetingStartMs(meeting, timezone);
  const attendees = asArray(meeting.attendees);
  const minutesUntil = Number.isFinite(startMs) ? Math.round((startMs - now.getTime()) / 60000) : null;
  return {
    id: String(meeting.id || meeting.google_calendar_event_id || `${meeting.date || ""}-${meeting.start_time || ""}-${meeting.title || ""}`),
    title: String(meeting.title || "Untitled meeting"),
    date: meeting.date || "",
    startTime: meeting.start_time || "",
    endTime: meeting.end_time || "",
    calendar: meeting.calendar || "",
    attendeeCount: attendees.length,
    attendees: attendees.slice(0, 8),
    location: meeting.location || "",
    startMs: Number.isFinite(startMs) ? startMs : null,
    minutesUntil,
    inProgress: Number.isFinite(startMs) ? startMs <= now.getTime() : false,
    raw: meeting,
  };
}

/**
 * Priority = what actually needs my attention today, in this order:
 * overdue, due today, high priority (P1/P2/high), then freshly created by a
 * meeting. Everything else is deliberately not on the Today screen.
 */
function scoreAction(action, todayKey) {
  const due = String(action.dueDate || action.due || action.metadata?.due || "").slice(0, 10);
  const priority = String(action.priority || action.metadata?.priority || "").toUpperCase();
  const source = String(action.source || action.metadata?.source || "");
  const isHigh = priority === "P1" || priority === "P2" || priority === "HIGH" || priority === "ALTA";
  if (due && due < todayKey) return { score: 400, reason: "overdue", due, priority };
  if (due && due === todayKey) return { score: 300, reason: "due_today", due, priority };
  if (isHigh) return { score: 200, reason: "high_priority", due, priority };
  if (source === "meeting" || source === "qa") return { score: 100, reason: "from_meeting", due, priority };
  return { score: 0, reason: "other", due, priority };
}

function normalizeAction(action, todayKey) {
  const scored = scoreAction(action, todayKey);
  return {
    id: String(action.id || action.file || action.metadata?.id || action.title || ""),
    title: String(action.title || action.metadata?.title || "Untitled action"),
    project: action.project || action.metadata?.project || "",
    priority: scored.priority || "",
    dueDate: scored.due || "",
    status: action.status || action.metadata?.status || "open",
    reason: scored.reason,
    score: scored.score,
    relativePath: action.relativePath || action.file || "",
  };
}

/**
 * One relevant note, not a random one. Priority order:
 *  1. explicitly pinned
 *  2. prep notes for the next meeting
 *  3. most recently updated canonical note
 */
function pickImportantNotes(notes, options = {}) {
  const { limit = NOTES_VISIBLE, nextMeetingTitle = "" } = options;
  const list = asArray(notes).map((note) => ({
    title: String(note.title || note.name || "Note"),
    path: note.path || note.relativePath || "",
    excerpt: String(note.excerpt || note.snippet || note.body || "").replace(/\s+/g, " ").trim().slice(0, 240),
    updatedAt: note.updatedAt || note.modifiedAt || note.mtime || null,
    pinned: note.pinned === true,
    canonical: note.canonical === true,
    kind: note.kind || (note.pinned ? "pinned" : "note"),
  }));
  const needle = String(nextMeetingTitle || "").toLowerCase().trim();
  const rank = (note) => {
    if (note.pinned) return 3;
    if (note.kind === "prep" || (needle && note.title.toLowerCase().includes(needle))) return 2;
    if (note.canonical) return 1;
    return 0;
  };
  return list
    .sort((a, b) => rank(b) - rank(a) || String(b.updatedAt || "").localeCompare(String(a.updatedAt || "")))
    .slice(0, limit);
}

function normalizeWorkoutPreview(workout, options = {}) {
  const { now = new Date(), timezone = userTimezone(), profile = "primary" } = options;
  const snapshot = asObject(workout);
  const today = asObject(snapshot.todayWorkout);
  const session = asObject(snapshot.session);
  const exercises = asArray(today.exercises);
  const hasWorkout = Boolean(today.name || today.title || exercises.length);
  return {
    profile,
    weekday: weekdayKeyInZone(now, timezone),
    restDay: !hasWorkout,
    name: today.name || today.title || "",
    code: today.code || today.id || "",
    estimatedMinutes: Number(today.duration_min || today.estimated_minutes || 0) || null,
    muscleGroups: asArray(today.muscle_groups || today.groups),
    exerciseCount: exercises.length,
    active: session.active === true,
    currentExerciseIndex: Number(session.current_exercise_index || 0),
  };
}

/**
 * The whole Today screen in one object. `meetingsToday`/`priorityActions` carry
 * the full list plus an explicit `visible` count, so the UI can render a short
 * list without pretending the rest does not exist.
 */
function buildTodayModel(input = {}, options = {}) {
  const now = options.now instanceof Date ? options.now : new Date();
  const timezone = options.timezone || input.timezone || userTimezone();
  const language = options.language || "en";
  const todayKey = dateKeyInZone(now, timezone);

  const allMeetings = asArray(input.meetings)
    .map((meeting) => normalizeMeeting(meeting, { timezone, now }))
    .sort((a, b) => (a.startMs ?? Infinity) - (b.startMs ?? Infinity));

  const meetingsToday = allMeetings.filter((meeting) => meeting.date === todayKey);
  // "Next" may be later today or, if today is done, the next upcoming day —
  // an empty Today card when a meeting is 40 minutes away would be useless.
  const nextMeeting = allMeetings.find((meeting) => (meeting.startMs ?? 0) >= now.getTime() - 5 * 60 * 1000)
    || null;

  const openActions = asArray(input.actions)
    .map((action) => normalizeAction(action, todayKey))
    .filter((action) => action.status !== "done" && action.status !== "completed" && action.status !== "ignored");
  const priorityActions = openActions
    .filter((action) => action.score > 0)
    .sort((a, b) => b.score - a.score || String(a.dueDate).localeCompare(String(b.dueDate)));

  const importantNotes = pickImportantNotes(input.notes, {
    limit: NOTES_VISIBLE,
    nextMeetingTitle: nextMeeting?.title || "",
  });

  const workoutPreview = normalizeWorkoutPreview(input.workout, {
    now,
    timezone,
    profile: input.workoutProfile || "primary",
  });

  const system = asObject(input.system);

  return {
    ok: true,
    generatedAt: now.toISOString(),
    timezone,
    dateKey: todayKey,
    weekday: weekdayKeyInZone(now, timezone),
    nextMeeting,
    meetingsToday: {
      visible: MEETINGS_VISIBLE,
      total: meetingsToday.length,
      items: meetingsToday,
    },
    priorityActions: {
      visible: ACTIONS_VISIBLE,
      total: priorityActions.length,
      openTotal: openActions.length,
      items: priorityActions,
    },
    importantNotes,
    workoutPreview,
    systemSummary: {
      status: system.status || "unknown",
      attentionCount: Number(system.attentionCount || 0),
      lastObsidianSync: system.lastObsidianSync || null,
      lastChatGPTSync: system.lastChatGPTSync || null,
      lastClaudeSync: system.lastClaudeSync || null,
      lastMeetingSync: system.lastMeetingSync || null,
      freshness: freshnessLabel(system.lastObsidianSync, now, language),
    },
    summary: {
      meetings: meetingsToday.length,
      actions: priorityActions.length,
      workout: workoutPreview.restDay ? null : workoutPreview.name,
      systemFreshness: freshnessLabel(system.lastObsidianSync, now, language),
    },
  };
}

// --- System health view model ---------------------------------------------

const SERVICE_LABELS = {
  obsidian: "Obsidian Vault",
  calendar: "Calendar",
  todoist: "Todoist",
  g2: "G2 glasses",
  chatgpt: "ChatGPT ingestion",
  claude: "Claude ingestion",
  notebooklm: "NotebookLM",
  gmail: "Gmail",
  meeting: "Meeting pipeline",
  workout: "Workout data",
  ai: "AI providers",
  autosave: "Vault autosave",
  capture: "Conversation capture",
};

function serviceState(ok, configured = true) {
  if (ok === true) return "connected";
  if (configured === false) return "not_configured";
  return "attention";
}

// Core services are the ones Even Brain cannot do its job without. Optional
// ones make it better and can be absent or broken while the product still
// works — NotebookLM going down degrades Search's last-but-one retrieval tier,
// it does not stop Search answering.
//
// The distinction exists because "DEGRADED" meant the same thing for a dead
// Vault and for an expired NotebookLM login, so it stopped meaning anything.
const OPTIONAL_SERVICES = new Set(["notebooklm", "todoist", "gmail"]);

// What the user would actually have to DO. A status screen that reports a fault
// and no remedy makes the fault the user's problem to diagnose, which for a
// wearer glancing at a 576x288 display is no help at all.
const SERVICE_REMEDIES = {
  notebooklm: { auth_failed: "Run: notebooklm login", unavailable: "Start the NotebookLM bridge", not_ready: "Check the NotebookLM bridge" },
  ai: { default: "Rotate the rejected API key" },
  calendar: { default: "Reconnect Google Calendar" },
  obsidian: { default: "Check the vault path and re-index" },
  chatgpt: { default: "Check the capture userscript" },
  claude: { default: "Check the capture userscript" },
  g2: { default: "Open Even Brain on the phone" },
  gmail: { default: "Reconnect Gmail" },
  todoist: { default: "Check the Todoist token" },
  autosave: {
    index_has_staged_changes: "Commit or unstage the staged file (git restore --staged)",
    repository_busy: "Finish the rebase/merge or remove a stale .git/index.lock",
    default: "Run: node tools/vault_autosave.js",
  },
};

function serviceRemedy(id, detail) {
  const table = SERVICE_REMEDIES[id];
  if (!table) return null;
  const key = String(detail || "").trim().toLowerCase();
  return table[key] || table.default || null;
}

/**
 * One place that decides what "connected" means per integration, so the cockpit
 * and the glasses can never disagree about system health.
 *
 * `input` carries already-read raw status (no I/O here):
 *   { vault, calendar, todoist, gmail, notebook, g2, chatgpt, claude, meeting, workout }
 */
function buildSystemHealth(input = {}, options = {}) {
  const now = options.now instanceof Date ? options.now : new Date();
  const language = options.language || "en";
  const raw = asObject(input);

  const entries = [];
  const push = (id, ok, detail, lastSuccessAt, extra = {}) => {
    const state = serviceState(ok, extra.configured);
    const tier = OPTIONAL_SERVICES.has(id) ? "optional" : "core";
    entries.push({
      id,
      label: SERVICE_LABELS[id] || id,
      state,
      tier,
      // The three cases the glasses and the phone have to be able to tell apart:
      // something required has failed, something optional has failed, and
      // something optional was never set up. They used to render identically.
      classification: state === "connected"
        ? "healthy"
        : (state === "not_configured"
          ? "optional_not_configured"
          : (tier === "optional" ? "optional_service_failure" : "required_service_failure")),
      detail: detail || "",
      // The one-line WHY, always populated for anything not healthy, so no
      // surface ever has to show a bare red dot. `detail` is the human phrasing
      // and leads; `lastError` is the raw provider token and is the fallback.
      reason: state === "connected" ? "" : String(detail || extra.lastError || "Status unknown"),
      // The remedy is chosen from the machine token where there is one, so
      // humanising the detail text cannot silently drop the remedy.
      remedy: state === "attention" ? (serviceRemedy(id, extra.lastError) || serviceRemedy(id, detail)) : null,
      lastSuccessAt: lastSuccessAt || null,
      lastError: extra.lastError || null,
      freshness: freshnessLabel(lastSuccessAt, now, language),
      ageMinutes: ageMinutes(lastSuccessAt, now),
      pending: Number(extra.pending || 0),
      failed: Number(extra.failed || 0),
      action: extra.action || null,
    });
  };

  const vault = asObject(raw.vault);
  push("obsidian", vault.reachable === true, vault.reachable === true
    ? `${Number(vault.noteCount || 0)} notes indexed`
    : (vault.reason || "Vault unavailable"), vault.lastIndexedAt, { lastError: vault.lastError });

  const calendar = asObject(raw.calendar);
  push("calendar", calendar.status === "ok" && !calendar.lastError,
    calendar.lastError ? String(calendar.lastError) : `${Number(calendar.count || 0)} events cached`,
    calendar.lastSuccessAt, { lastError: calendar.lastError, action: calendar.lastError ? "reconnect" : null });

  const todoist = asObject(raw.todoist);
  push("todoist", todoist.status === "connected" || todoist.ok === true,
    todoist.status || "unknown", todoist.lastSuccessAt, { configured: todoist.configured !== false });

  const g2 = asObject(raw.g2);
  push("g2", g2.connected === true, g2.connected ? `${Number(g2.clients || 0)} client(s)` : "No glasses connected", g2.lastSeenAt);

  const chatgpt = asObject(raw.chatgpt);
  push("chatgpt", Boolean(chatgpt.lastSyncAt) && !chatgpt.lastError,
    chatgpt.lastError ? String(chatgpt.lastError) : `${Number(chatgpt.conversations || 0)} conversations`,
    chatgpt.lastSyncAt, { pending: chatgpt.pending, failed: chatgpt.failed, lastError: chatgpt.lastError });

  const claude = asObject(raw.claude);
  push("claude", Boolean(claude.lastSyncAt) && !claude.lastError,
    claude.lastError ? String(claude.lastError) : `${Number(claude.conversations || 0)} conversations`,
    claude.lastSyncAt, { pending: claude.pending, failed: claude.failed, lastError: claude.lastError });

  // The bridge reports machine tokens. "auth_failed" on a 576x288 display is a
  // word the wearer has to go and look up; the remedy is useless without it.
  const NOTEBOOK_REASONS = {
    auth_failed: "Google login expired",
    unavailable: "Bridge not running",
    not_ready: "Bridge not ready",
    not_checked: "Not checked yet",
  };
  const notebook = asObject(raw.notebook);
  // "not_checked" is the cache's boot value, before the first probe returns. It
  // is missing information, not a fault, and reporting it as one meant every
  // provider restart lit the System screen amber for a minute with a reason the
  // user could do nothing about. Same rule the AI probe already followed.
  const notebookChecked = notebook.ready === true || (notebook.reason && notebook.reason !== "not_checked");
  push("notebooklm", notebook.ready === true,
    notebook.ready ? "ready" : (NOTEBOOK_REASONS[notebook.reason] || notebook.reason || "status unknown"),
    notebook.lastCheckedAt,
    { configured: Boolean(notebookChecked), lastError: notebook.reason || null });

  // AI providers, by liveness rather than by whether a key is present.
  //
  // A revoked Groq key sat in the SecretStore for weeks looking perfectly
  // healthy — right shape, right length, right place — while every transcription
  // it served came back 401. Nothing checked whether the provider still accepted
  // it, so nothing could say so. `ai.status === "unknown"` means the probe could
  // not reach the provider, which is missing information rather than a fault,
  // and must not light up the screen.
  if (raw.ai) {
    const ai = asObject(raw.ai);
    // Only "degraded" raises attention. "unknown" covers both the seconds after
    // boot before the first probe returns and a laptop that is simply offline,
    // and neither is a fault the user can act on — showing "Checking AI
    // providers…" as a warning is the kind of false alarm that teaches people
    // to ignore the banner, which costs more than it ever saves.
    const degraded = ai.status === "degraded";
    const known = ai.status === "ok" || degraded;
    push("ai", ai.status === "ok", ai.headline || "AI provider status unknown", ai.checkedAt, {
      // ok       -> connected
      // degraded -> attention   (a rejected key; the user can fix this)
      // unknown  -> not_configured, which never raises attention
      configured: known,
      lastError: degraded ? ai.headline : null,
      action: Array.isArray(ai.rejected) && ai.rejected.length ? "rotate_key" : null,
    });
  }

  // Vault autosave (vault_autosave.autosaveHealth). It skips while anything is
  // staged, which is right for minutes and silently wrong for weeks: it stalled
  // for 22 days once. Before its first run it is missing information, not a fault.
  if (raw.autosave) {
    const autosave = asObject(raw.autosave);
    push("autosave", autosave.checked === true && autosave.ok !== false, autosave.detail || "", autosave.lastCommitAt, {
      configured: autosave.checked === true,
      lastError: autosave.ok === false ? (autosave.reason || "stuck") : null,
    });
  }

  // Conversation capture (capture_alerts.js via the capture server). Only
  // warn/error count; an `info` (e.g. a userscript update Tampermonkey has not
  // fetched yet today) is shown in the Conversas tab, not raised here.
  if (raw.capture) {
    const capture = asObject(raw.capture);
    const serious = (Array.isArray(capture.alerts) ? capture.alerts : []).filter((a) => a && (a.severity === "error" || a.severity === "warn"));
    const first = serious[0];
    push("capture", capture.checked === true && serious.length === 0,
      first ? `${first.title}${serious.length > 1 ? ` (+${serious.length - 1})` : ""}` : (capture.checked === true ? "All capture sources healthy" : "Not checked yet"),
      capture.generatedAt, {
        configured: capture.checked === true,
        lastError: first ? first.code : null,
        action: first ? "open_conversas" : null,
      });
    const entry = entries[entries.length - 1];
    if (first && first.remedy) entry.remedy = first.remedy;
  }

  // Gmail is optional: only report it when the caller actually looked it up,
  // otherwise an unconfigured integration would permanently show as degraded.
  if (raw.gmail && raw.gmail.configured !== false) {
    const gmail = asObject(raw.gmail);
    push("gmail", gmail.ok === true, gmail.reason || (gmail.ok ? "connected" : "unavailable"), gmail.lastSuccessAt);
  }

  // A meetings-only installation reports only the services it uses; Todoist
  // or the glasses must not show as faults on a machine that never wanted them.
  if (Array.isArray(options.only)) {
    const keep = new Set(options.only);
    for (let i = entries.length - 1; i >= 0; i -= 1) if (!keep.has(entries[i].id)) entries.splice(i, 1);
  }

  const connected = entries.filter((entry) => entry.state === "connected");
  const attention = entries.filter((entry) => entry.state === "attention");
  const notConfigured = entries.filter((entry) => entry.state === "not_configured");

  // A dead Vault or calendar is a different class of problem from a stale
  // NotebookLM check, so "offline" is reserved for the load-bearing sources.
  const criticalDown = attention.some((entry) => entry.id === "obsidian" || entry.id === "calendar");
  const coreAttention = attention.filter((entry) => entry.tier !== "optional");
  const optionalAttention = attention.filter((entry) => entry.tier === "optional");
  // The overall word is deliberately unchanged. A BROKEN optional service is
  // still a real fault the user can fix, and hiding it was never the ask — the
  // ask was to know WHY, which `reason`, `remedy` and `classification` now
  // answer per service. What must never raise attention is an integration that
  // was never configured, and `not_configured` already does not.
  const status = attention.length === 0 ? "healthy" : (criticalDown ? "offline" : "degraded");

  return {
    ok: true,
    generatedAt: now.toISOString(),
    status,
    attentionCount: attention.length,
    coreAttentionCount: coreAttention.length,
    optionalAttentionCount: optionalAttention.length,
    // One line the surfaces can show verbatim instead of inventing their own.
    headline: attention.length === 0
      ? "All services ready"
      : attention.map((entry) => `${entry.label}: ${entry.reason}`).join(" · "),
    services: entries,
    connected,
    attention,
    notConfigured,
    updates: entries
      .filter((entry) => entry.lastSuccessAt)
      .sort((a, b) => String(b.lastSuccessAt).localeCompare(String(a.lastSuccessAt)))
      .map((entry) => ({ id: entry.id, label: entry.label, at: entry.lastSuccessAt, freshness: entry.freshness })),
    lastObsidianSync: entries.find((entry) => entry.id === "obsidian")?.lastSuccessAt || null,
    lastChatGPTSync: entries.find((entry) => entry.id === "chatgpt")?.lastSuccessAt || null,
    lastClaudeSync: entries.find((entry) => entry.id === "claude")?.lastSuccessAt || null,
  };
}

// --- Unified search view model ---------------------------------------------

const SEARCH_SOURCES = ["all", "meetings", "notes", "actions", "conversations", "workouts"];

function sourceOf(row) {
  const origin = String(row.origin || row.source || "").toLowerCase();
  // Refs arrive both vault-relative ("80_Acoes/x.md") and absolute; normalize to
  // a single leading slash so one set of prefix checks covers both.
  const ref = `/${String(row.ref || row.path || row.relativePath || "").replace(/\\/g, "/").replace(/^\/+/, "")}`.toLowerCase();
  if (origin === "action" || ref.includes("/80_acoes/")) return "actions";
  if (origin === "meeting" || ref.includes("/20_trabalho/reunioes/") || ref.includes("/reunioes/") || ref.includes("/meetings/")) return "meetings";
  if (origin === "conversation" || ref.includes("/90_imports/chatgpt/") || ref.includes("/90_imports/claude/")) return "conversations";
  if (origin === "workout" || ref.includes("/70_treinos/")) return "workouts";
  return "notes";
}

const SOURCE_ICONS = {
  meetings: "🎙",
  notes: "📄",
  actions: "✓",
  conversations: "💬",
  workouts: "🏋",
};

/**
 * Turn heterogeneous retrieval rows into one readable, groupable result list.
 * Deliberately drops chunk ids, scores, embeddings and provider names — those
 * belong in diagnostics, not in a daily search screen.
 */
function buildSearchResults(rows, options = {}) {
  const limit = Number(options.limit || 20);
  const filter = SEARCH_SOURCES.includes(options.source) ? options.source : "all";
  const seen = new Set();
  const results = [];

  for (const row of asArray(rows)) {
    const ref = String(row.ref || row.path || row.relativePath || row.file || "");
    const title = String(row.title || row.name || ref.split(/[\\/]/).pop() || "Untitled").replace(/\.md$/i, "");
    const key = `${ref || title}`.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    const source = sourceOf(row);
    if (filter !== "all" && source !== filter) continue;
    const excerpt = String(row.snippet || row.excerpt || row.body || "").replace(/\s+/g, " ").trim();
    results.push({
      title,
      source,
      sourceIcon: SOURCE_ICONS[source] || "📄",
      excerpt: excerpt.slice(0, 260),
      date: row.date || row.updatedAt || row.modifiedAt || null,
      project: row.project || null,
      ref,
      canonical: row.canonical === true,
    });
    if (results.length >= limit) break;
  }

  const groups = {};
  for (const result of results) {
    (groups[result.source] = groups[result.source] || []).push(result);
  }

  return {
    ok: true,
    query: String(options.query || ""),
    source: filter,
    total: results.length,
    results,
    groups: Object.entries(groups).map(([source, items]) => ({ source, label: source, items })),
  };
}

module.exports = {
  ACTIONS_VISIBLE,
  MEETINGS_VISIBLE,
  NOTES_VISIBLE,
  SEARCH_SOURCES,
  ageMinutes,
  buildSearchResults,
  buildSystemHealth,
  buildTodayModel,
  dateKeyInZone,
  freshnessLabel,
  meetingStartMs,
  normalizeAction,
  normalizeMeeting,
  normalizeWorkoutPreview,
  pickImportantNotes,
  scoreAction,
  sourceOf,
  weekdayKeyInZone,
};

const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const { getDefaultConfigService } = require("./config/config_service");
const { loadDefaultMeetings } = require("./calendar_manager");
const { userTimezone, wallClockToMs } = require("./user_timezone");
const { actionToApi, listActions, parseFrontmatter, summarizeActions, vaultPath } = require("./actions_manager");
const { extractDecisions, extractExplicitActions, section } = require("./meeting_postprocess");
const { readTodoistCache, todoistHealth } = require("./todoist_manager");

const ROOT = require("./runtime_paths").vaultRoot();
const CONFIG_DIR = path.join(ROOT, "99_Config");
const MEETING_BRIEF_CACHE = path.join(CONFIG_DIR, "meeting-brief-cache.json");
const BUSINESS_CACHE = path.join(CONFIG_DIR, "business-workspace-cache.json");
const APPROVAL_QUEUE_FILE = path.join(CONFIG_DIR, "approval-queue.json");
const DECISION_MEMORY_FILE = path.join(CONFIG_DIR, "business-decisions.json");
const JIRA_CACHE_FILE = path.join(CONFIG_DIR, "jira-cache.json");
const CONFLUENCE_CACHE_FILE = path.join(CONFIG_DIR, "confluence-cache.json");

let searchIndexCache = { at: 0, value: null };
const SEARCH_INDEX_TTL_MS = 60000;

function nowIso() {
  return new Date().toISOString();
}

function readJson(file, fallback) {
  try {
    if (!fs.existsSync(file)) return fallback;
    return JSON.parse(fs.readFileSync(file, "utf8").replace(/^\uFEFF/, ""));
  } catch {
    return fallback;
  }
}

function writeJsonAtomic(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify(value, null, 2)}\n`, "utf8");
  fs.renameSync(tmp, file);
  return value;
}

function normalizeText(value) {
  return String(value || "")
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function compact(value, max = 160) {
  const text = String(value || "").replace(/\s+/g, " ").trim();
  return text.length > max ? `${text.slice(0, Math.max(0, max - 3))}...` : text;
}

function slug(value) {
  return normalizeText(value).replace(/\s+/g, "-").slice(0, 70) || "item";
}

function hashId(prefix, value) {
  return `${prefix}-${crypto.createHash("sha1").update(String(value || "")).digest("hex").slice(0, 12)}`;
}

function keywords(...values) {
  const stop = new Set(["the", "and", "for", "with", "uma", "para", "sobre", "reuniao", "meeting", "sync", "status", "today"]);
  const words = normalizeText(values.join(" "))
    .split(/\s+/)
    .filter((word) => word.length >= 3 && !stop.has(word));
  return [...new Set(words)].slice(0, 20);
}

function scoreText(text, terms) {
  const hay = normalizeText(text);
  if (!hay || !terms.length) return 0;
  let score = 0;
  for (const term of terms) {
    if (!term) continue;
    if (hay.includes(term)) score += term.length > 4 ? 3 : 1;
  }
  return score;
}

function meaningfulOverlap(record, queryParts) {
  const terms = keywords(...queryParts);
  const all = normalizeText([record.title, record.project, record.path, record.body, record.snippet, record.source_meeting].join(" "));
  const identity = normalizeText([record.title, record.project, record.path, record.source_meeting].join(" "));
  const matched = terms.filter((term) => all.includes(term));
  const identityMatch = terms.some((term) => term.length >= 4 && (` ${identity} `).includes(` ${term} `));
  const requestedKeys = jiraKeys(queryParts.join(" "));
  const keyMatch = requestedKeys.some((key) => new RegExp(`\\b${key.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\b`, "i").test(all));
  return matched.length >= 2 || identityMatch || keyMatch;
}

function loadSearchIndex() {
  const now = Date.now();
  if (searchIndexCache.value && now - searchIndexCache.at < SEARCH_INDEX_TTL_MS) return searchIndexCache.value;
  const file = path.join(CONFIG_DIR, "search-index.json");
  const index = readJson(file, { documents: [], generated_at: null });
  searchIndexCache = { at: now, value: index };
  return index;
}

function relatedDocuments(queryParts, options = {}) {
  const terms = keywords(...queryParts);
  const limit = Number(options.limit || 8);
  const index = options.documents ? { documents: options.documents } : loadSearchIndex();
  return (index.documents || [])
    .filter((doc) => {
      const file = String(doc.path || "").replace(/\\/g, "/");
      const status = normalizeText(doc.status || "");
      const type = normalizeText(doc.type || "");
      const trustedOperational = file.startsWith("20_Trabalho/Reunioes/") || file.startsWith("80_Acoes/") || /decision|meeting|action/.test(type);
      const reviewedCanonical = doc.reviewed === true || doc.canonical === true || /canonico|canonical/.test(status);
      const importedStaging = file.startsWith("90_Imports/") || /arquivado|archived|rascunho|draft/.test(status);
      const confluenceExport = /confluence/i.test([doc.source, doc.source_type, doc.path, doc.type].join(" ")) && !/arquivado|archived/.test(status);
      return trustedOperational || confluenceExport || (reviewedCanonical && !importedStaging);
    })
    .map((doc) => {
      const bodyPreview = String(doc.body || "").slice(0, Number(options.bodyPreviewChars || 2200));
      const text = [doc.title, doc.project, doc.path, bodyPreview, Array.isArray(doc.tags) ? doc.tags.join(" ") : ""].join(" ");
      return { doc, score: scoreText(text, terms), meaningful: meaningfulOverlap({ ...doc, body: bodyPreview }, queryParts) };
    })
    .filter((item) => item.score > 0 && item.meaningful)
    .sort((a, b) => b.score - a.score || String(b.doc.modified_at || "").localeCompare(String(a.doc.modified_at || "")))
    .slice(0, limit)
    .map((item) => ({
      title: item.doc.title || path.basename(item.doc.path || ""),
      path: item.doc.path || "",
      project: item.doc.project || null,
      type: item.doc.type || null,
      status: item.doc.status || null,
      source: item.doc.source || item.doc.source_type || (String(item.doc.path || "").includes("Confluence") ? "confluence-export" : "vault"),
      snippet: compact(item.doc.body || "", 220),
      score: item.score,
    }));
}

function loadCalendarEvents() {
  const data = loadDefaultMeetings() || { timezone: userTimezone(), meetings: [] };
  return data.meetings || [];
}

function eventStartMs(event) {
  const date = event.date || event.start_date || "";
  const time = String(event.start_time || "00:00").slice(0, 5);
  const value = wallClockToMs(date, time);
  return Number.isFinite(value) ? value : 0;
}

function findMeeting(meetingId = null) {
  const events = loadCalendarEvents();
  if (meetingId) {
    const found = events.find((event) => String(event.google_calendar_event_id || event.id || event.title) === String(meetingId));
    if (found) return found;
  }
  const now = Date.now();
  return events
    .filter((event) => eventStartMs(event) >= now - 15 * 60 * 1000)
    .sort((a, b) => eventStartMs(a) - eventStartMs(b))[0] || events[0] || null;
}

function meetingKey(event) {
  if (!event) return "none";
  return event.google_calendar_event_id || event.id || hashId("meeting", `${event.date}|${event.start_time}|${event.title}`);
}

function readRecentMeetingNotes(limit = 60) {
  const dir = path.join(ROOT, "20_Trabalho", "Reunioes");
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir)
    .filter((name) => name.toLowerCase().endsWith(".md"))
    .map((name) => {
      const file = path.join(dir, name);
      const stat = fs.statSync(file);
      return { file, stat };
    })
    .sort((a, b) => b.stat.mtimeMs - a.stat.mtimeMs)
    .slice(0, limit)
    .map(({ file, stat }) => {
      try {
        const raw = fs.readFileSync(file, "utf8").replace(/^\uFEFF/, "");
        const { metadata, body } = parseFrontmatter(raw);
        return {
          file,
          path: path.relative(ROOT, file).replace(/\\/g, "/"),
          title: metadata.title || path.basename(file, ".md"),
          metadata,
          body,
          modified_at: stat.mtime.toISOString(),
        };
      } catch {
        return null;
      }
    })
    .filter(Boolean);
}

function explicitDecisionRecords(options = {}) {
  const file = options.root ? path.join(path.resolve(options.root), "99_Config", "business-decisions.json") : DECISION_MEMORY_FILE;
  const fileRecords = readJson(file, { decisions: [] }).decisions || [];
  return fileRecords.map((item) => ({
    id: item.id || hashId("dec", `${item.date || item.created_at}|${item.decision}`),
    topic: item.topic || item.title || "Decision",
    date: item.date || item.created_at || "",
    decision: item.decision || "",
    reason: item.reason || "",
    people: Array.isArray(item.people) ? item.people : [],
    sources: Array.isArray(item.sources) ? item.sources : [],
    relatedJira: Array.isArray(item.relatedJira) ? item.relatedJira : [],
    relatedConfluence: Array.isArray(item.relatedConfluence) ? item.relatedConfluence : [],
    project: item.project || "",
    meetingId: item.meetingId || item.meeting_id || "",
    triggerText: item.triggerText || item.trigger_text || "",
    confidence: item.confidence == null ? null : Number(item.confidence),
    sourceQaEventId: item.sourceQaEventId || "",
    sourceTimestamp: item.sourceTimestamp || "",
    createdAt: item.created_at || item.date || "",
    status: item.status || "active",
    replacedBy: item.replacedBy || null,
  })).filter((item) => item.decision);
}

function saveDecision(input = {}, options = {}) {
  const decision = String(input.decision || input.suggestion || "").trim();
  if (!decision) throw new Error("Decision text is required");
  const decisionMemoryFile = options.root
    ? path.join(path.resolve(options.root), "99_Config", "business-decisions.json")
    : DECISION_MEMORY_FILE;
  const data = readJson(decisionMemoryFile, { decisions: [] });
  const duplicate = (data.decisions || []).find((item) => (input.sourceQaEventId && item.sourceQaEventId === input.sourceQaEventId)
    || (item.meetingId === input.meetingId && normalizeText(item.decision) === normalizeText(decision)));
  if (duplicate) return duplicate;
  const record = {
    id: input.id || hashId("dec", `${Date.now()}|${decision}`),
    topic: compact(input.topic || input.normalizedTopic || "Decision", 100),
    decision: compact(decision, 1200),
    reason: compact(input.reason || input.rationale || "", 1000),
    date: input.date || nowIso(),
    meetingId: input.meetingId || "",
    triggerText: compact(input.triggerText || "", 800),
    confidence: input.confidence == null ? null : Number(input.confidence),
    sourceQaEventId: input.sourceQaEventId || "",
    sourceTimestamp: input.sourceTimestamp || "",
    project: input.project || "",
    status: input.status || "active",
    sources: Array.isArray(input.sources) ? input.sources.slice(0, 10) : [],
    relatedJira: Array.isArray(input.relatedJira) ? input.relatedJira : jiraKeys(`${input.triggerText || ""} ${decision}`),
    relatedConfluence: Array.isArray(input.relatedConfluence) ? input.relatedConfluence : [],
    created_at: nowIso(),
  };
  data.decisions = [record, ...(data.decisions || [])].slice(0, 500);
  data.generated_at = nowIso();
  writeJsonAtomic(decisionMemoryFile, data);
  return record;
}

function derivedDecisionRecords() {
  const records = [];
  for (const note of readRecentMeetingNotes(80)) {
    const sourceText = [
      section(note.body, "Even Brain"),
      section(note.body, "Resumo & Decisoes"),
      note.body,
    ].filter(Boolean).join("\n");
    const decisions = extractDecisions(sourceText);
    for (const decision of decisions) {
      records.push({
        topic: compact(note.title, 80),
        date: note.metadata.started_at || note.metadata.even_brain_processed_at || note.modified_at.slice(0, 10),
        decision,
        reason: "",
        people: [],
        sources: [{ type: "meeting", path: note.path, title: note.title }],
        relatedJira: jiraKeys(decision),
        relatedConfluence: [],
        project: note.metadata.project || "",
        status: "active",
        replacedBy: null,
      });
    }
  }
  const seen = new Set();
  return records.filter((record) => {
    const key = normalizeText(`${record.date} ${record.decision}`);
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

function listDecisions(options = {}) {
  const query = options.query || "";
  const terms = keywords(query);
  const all = [...explicitDecisionRecords(options), ...derivedDecisionRecords()];
  return all
    .map((decision) => ({
      ...decision,
      id: decision.id || hashId("dec", `${decision.date}|${decision.topic}|${decision.decision}`),
      score: terms.length ? scoreText([decision.topic, decision.decision, decision.reason, decision.project].join(" "), terms) : 1,
    }))
    .filter((decision) => !terms.length || decision.score > 0)
    .sort((a, b) => String(b.date || "").localeCompare(String(a.date || "")) || b.score - a.score)
    .slice(0, Number(options.limit || 40));
}

function jiraKeys(text) {
  return [...new Set(String(text || "").match(/\b[A-Z][A-Z0-9]+-\d+\b/g) || [])];
}

function loadActionsSafe(options = {}) {
  try {
    return listActions({ status: null, includeInlineTasks: options.includeInlineTasks === true })
      .map((action) => {
        const api = actionToApi(action);
        return {
          ...api,
          due: api.dueDate,
          source_meeting: api.meetingId,
          todoist_task_id: api.todoistTaskId,
          todoist_url: api.todoistUrl,
          file: action.relativePath || (action.file ? path.relative(ROOT, action.file).replace(/\\/g, "/") : ""),
        };
      })
      .filter((action) => !["done", "ignored"].includes(action.status));
  } catch {
    return [];
  }
}

function businessOverview(options = {}) {
  const brief = buildMeetingBrief(options.meetingId || null, { cacheTtlMs: options.cacheTtlMs });
  const nextEvent = findMeeting(options.meetingId || null);
  const actions = loadActionsSafe();
  const actionSummary = summarizeActions(actions);
  const decisions = listDecisions({ limit: 5 });
  let qaEvents = [];
  try {
    const qaState = readJson(path.join(CONFIG_DIR, "qa-copilot-state.json"), { events: [] });
    qaEvents = Array.isArray(qaState.events) ? qaState.events : [];
  } catch { qaEvents = []; }
  const openQuestions = qaEvents.filter((event) => event.type === "OPEN_QUESTION" && !["dismissed", "expired"].includes(event.status)).slice(0, 5);
  const documentationGaps = qaEvents.filter((event) => ["REQUIREMENT", "DECISION", "CONTRADICTION"].includes(event.type) && !event.savedDecisionId).slice(0, 5);
  const jira = jiraFocus();
  const actionAttention = Number(actionSummary.open || 0) + Number(actionSummary.blocked || 0) + Number(actionSummary.overdue || 0);
  const jiraAttention = Number(jira.counts?.needs_my_attention || 0) + Number(jira.counts?.blocked || 0) + Number(jira.counts?.due_soon || 0);
  return {
    ok: true,
    generatedAt: nowIso(),
    nextMeeting: nextEvent ? {
      id: meetingKey(nextEvent), title: nextEvent.title || "Meeting", date: nextEvent.date || "",
      start_time: nextEvent.start_time || "", end_time: nextEvent.end_time || "",
      brief: brief?.ok ? compactMeetingBrief(brief) : null,
    } : null,
    needsAttention: {
      total: actionAttention + jiraAttention,
      actions: actionAttention,
      jira: jiraAttention,
      actionSummary,
      jiraCounts: jira.counts,
      staleTodoist: todoistHealth(options).stale === true,
    },
    currentQaCue: qaEvents.find((event) => event.status === "ready") || null,
    recentDecisions: decisions,
    openQuestions,
    documentationGaps,
    connectorHealth: {
      provider: { status: "healthy_local", local: true },
      notebooklm: options.notebookHealth || { status: "best_effort", ready: null },
      todoist: todoistHealth(options), jira: jira.health, confluence: confluenceHealth(),
    },
  };
}

function loadJiraCache() {
  const cache = readJson(JIRA_CACHE_FILE, { issues: [], synced_at: null });
  return {
    issues: Array.isArray(cache.issues) ? cache.issues : [],
    synced_at: cache.synced_at || cache.last_sync_at || null,
    file: JIRA_CACHE_FILE,
  };
}

function loadConfluenceCache() {
  const cache = readJson(CONFLUENCE_CACHE_FILE, { pages: [], synced_at: null });
  const exported = relatedDocuments(["confluence"], { limit: 20 })
    .filter((doc) => /confluence/i.test([doc.source, doc.path, doc.type, doc.status].join(" ")));
  return {
    pages: Array.isArray(cache.pages) && cache.pages.length ? cache.pages : exported,
    synced_at: cache.synced_at || cache.last_sync_at || null,
    file: CONFLUENCE_CACHE_FILE,
  };
}

function jiraHealth() {
  const service = getDefaultConfigService();
  const baseUrl = service.get("integrations.businessWorkspace.jiraBaseUrl", "");
  const tokenConfigured = service.secretStatus("integrations.jira.api_token").configured;
  const emailConfigured = Boolean(service.get("integrations.businessWorkspace.jiraEmail", ""));
  const cache = loadJiraCache();
  const configured = Boolean(baseUrl && tokenConfigured && emailConfigured);
  return {
    ok: configured || cache.issues.length > 0,
    status: configured ? "configured_not_synced" : (cache.issues.length ? "cache_only" : "configuration_missing"),
    configured,
    base_url_configured: Boolean(baseUrl),
    auth_configured: tokenConfigured && emailConfigured,
    cache_file: JIRA_CACHE_FILE,
    cached_issues: cache.issues.length,
    last_successful_sync_at: cache.synced_at,
  };
}

function confluenceHealth() {
  const service = getDefaultConfigService();
  const baseUrl = service.get("integrations.businessWorkspace.confluenceBaseUrl", "");
  const tokenConfigured = service.secretStatus("integrations.confluence.api_token").configured;
  const emailConfigured = Boolean(service.get("integrations.businessWorkspace.confluenceEmail", ""));
  const cache = loadConfluenceCache();
  const configured = Boolean(baseUrl && tokenConfigured && emailConfigured);
  return {
    ok: configured || cache.pages.length > 0,
    status: configured ? "configured_not_synced" : (cache.pages.length ? "local_export_cache" : "configuration_missing"),
    configured,
    base_url_configured: Boolean(baseUrl),
    auth_configured: tokenConfigured && emailConfigured,
    cache_file: CONFLUENCE_CACHE_FILE,
    cached_pages: cache.pages.length,
    last_successful_sync_at: cache.synced_at,
  };
}

function jiraFocus(options = {}) {
  const cache = loadJiraCache();
  const now = Date.now();
  const issues = cache.issues.map((issue) => ({
    key: issue.key || issue.id || "",
    summary: issue.summary || issue.fields?.summary || "",
    status: issue.status || issue.fields?.status?.name || "",
    assignee: issue.assignee || issue.fields?.assignee?.displayName || "",
    updated: issue.updated || issue.fields?.updated || "",
    due: issue.due || issue.fields?.duedate || "",
    priority: issue.priority || issue.fields?.priority?.name || "",
    labels: issue.labels || issue.fields?.labels || [],
    url: issue.url || "",
  })).filter((issue) => issue.key || issue.summary);
  const dueSoon = issues.filter((issue) => {
    if (!issue.due) return false;
    const due = new Date(`${issue.due}T23:59:59`).getTime();
    return Number.isFinite(due) && due >= now && due <= now + 7 * 86400000;
  });
  const blocked = issues.filter((issue) => /block|imped|blocked/i.test([issue.status, issue.summary, issue.labels.join(" ")].join(" ")));
  const updated = issues.filter((issue) => {
    if (!issue.updated) return false;
    const t = new Date(issue.updated).getTime();
    return Number.isFinite(t) && now - t <= 7 * 86400000;
  });
  const needsMe = issues.filter((issue) => /me|primaryuser|primaryuser|primaryuser/i.test(issue.assignee) || /waiting|review|to do|open/i.test(issue.status)).slice(0, 20);
  return {
    ok: jiraHealth().ok,
    health: jiraHealth(),
    generated_at: nowIso(),
    stale: !cache.synced_at,
    views: {
      needs_my_attention: needsMe,
      blocked,
      due_soon: dueSoon,
      recently_updated: updated,
      waiting_for_response: issues.filter((issue) => /waiting|response|answer/i.test([issue.status, issue.summary].join(" "))),
      watched: issues.filter((issue) => issue.watched === true || /watched/i.test(issue.labels.join(" "))),
    },
    counts: {
      needs_my_attention: needsMe.length,
      blocked: blocked.length,
      due_soon: dueSoon.length,
      recently_updated: updated.length,
    },
  };
}

function actionReconciliation(options = {}) {
  const actions = loadActionsSafe({ includeInlineTasks: options.includeInlineTasks === true });
  const jira = loadJiraCache().issues;
  const todoist = readTodoistCache(options);
  const todoistTexts = new Set((todoist.tasks || []).map((task) => normalizeText(task.content || task.summary || task.title)));
  const jiraTexts = new Set(jira.map((issue) => normalizeText(`${issue.key || ""} ${issue.summary || issue.fields?.summary || ""}`)));
  const rows = actions.map((action) => {
    const key = normalizeText(action.title);
    const inTodoist = Boolean(action.todoist_task_id) || todoistTexts.has(key);
    const inJira = [...jiraTexts].some((text) => text.includes(key) || key.includes(text));
    return { ...action, inTodoist, inJira, duplicate: inTodoist || inJira };
  });
  return {
    detected: rows.length,
    already_in_jira: rows.filter((row) => row.inJira).length,
    already_in_todoist: rows.filter((row) => row.inTodoist).length,
    new: rows.filter((row) => !row.duplicate),
    rows,
  };
}

function buildMeetingBrief(meetingId = null, options = {}) {
  const cache = readJson(MEETING_BRIEF_CACHE, { briefs: {} });
  const event = options.event || findMeeting(meetingId);
  if (!event) {
    return {
      ok: false,
      status: "no_meeting",
      meetingId: meetingId || null,
      title: "",
      generatedAt: nowIso(),
    };
  }
  const key = meetingKey(event);
  const cached = cache.briefs?.[key];
  const cacheTtlMs = Number(options.cacheTtlMs || 15 * 60 * 1000);
  if (!options.force && cached && Date.now() - new Date(cached.generatedAt).getTime() < cacheTtlMs) {
    return { ...cached, ok: true, status: "cached" };
  }

  const queryParts = [
    event.title,
    event.description,
    event.summary,
    Array.isArray(event.attendees) ? event.attendees.map((a) => a.email || a.name || a).join(" ") : "",
  ];
  const docs = relatedDocuments(queryParts, { limit: 10 });
  const decisions = listDecisions({ query: queryParts.join(" "), limit: 5 });
  const actions = loadActionsSafe()
    .map((action) => ({ action, score: scoreText([action.title, action.project, action.source_meeting].join(" "), keywords(...queryParts)) }))
    .filter((item) => item.score > 0 && meaningfulOverlap(item.action, queryParts))
    .sort((a, b) => b.score - a.score)
    .slice(0, 8)
    .map((item) => item.action);
  const issueKeys = [...new Set([...jiraKeys(queryParts.join(" ")), ...docs.flatMap((doc) => jiraKeys(`${doc.title} ${doc.snippet}`))])];
  const jiraIssues = loadJiraCache().issues
    .filter((issue) => issueKeys.includes(issue.key) || scoreText(`${issue.key} ${issue.summary || issue.fields?.summary || ""}`, keywords(...queryParts)) > 0)
    .slice(0, 8)
    .map((issue) => ({ key: issue.key, summary: issue.summary || issue.fields?.summary || "", status: issue.status || issue.fields?.status?.name || "" }));

  const objective = compact(event.description || event.summary || `Align next decisions and actions for ${event.title || "this meeting"}.`, 180);
  const myPoints = [
    jiraIssues.length ? "Confirm Jira owner/status for the blocking items." : null,
    actions.length ? "Close or reassign open actions." : null,
    decisions.length ? "Validate whether prior decisions still hold." : null,
    "Capture decisions, owners, and next steps explicitly.",
  ].filter(Boolean).slice(0, 5);
  const openQuestions = [
    jiraIssues.length ? "Which issues changed since the last discussion?" : null,
    "What decision is required today?",
    "Who owns the next action and by when?",
  ].filter(Boolean).slice(0, 5);
  const brief = {
    ok: true,
    status: "generated",
    meetingId: key,
    title: event.title || "Meeting",
    start: [event.date, event.start_time].filter(Boolean).join(" "),
    end: event.end_time || "",
    objective,
    participants: Array.isArray(event.attendees) ? event.attendees.slice(0, 12) : [],
    context: docs.slice(0, 5).map((doc) => compact(`${doc.title}${doc.project ? ` (${doc.project})` : ""}`, 110)),
    myPoints,
    openQuestions,
    relatedIssues: jiraIssues,
    relatedDocuments: docs.slice(0, 8),
    previousDecisions: decisions.slice(0, 5),
    openActions: actions,
    generatedAt: nowIso(),
    sources: {
      calendar: true,
      vault: docs.length,
      jira_cache: jiraIssues.length,
      confluence_cache: docs.filter((doc) => /confluence/i.test(`${doc.source} ${doc.path}`)).length,
      actions: actions.length,
      decisions: decisions.length,
      todoist_cache: readTodoistCache(options).counts || null,
    },
  };
  cache.briefs = { ...(cache.briefs || {}), [key]: brief };
  writeJsonAtomic(MEETING_BRIEF_CACHE, cache);
  return brief;
}

function compactMeetingBrief(brief) {
  if (!brief || brief.ok === false) {
    return { title: "MEETING", lines: ["No meeting brief cached."], sections: [] };
  }
  return {
    title: compact(String(brief.title || "MEETING").toUpperCase(), 22),
    lines: [
      "OBJECTIVE",
      compact(brief.objective, 70),
      "CONTEXT",
      ...(brief.context || []).slice(0, 3).map((item) => `- ${compact(item, 44)}`),
      "MY POINTS",
      ...(brief.myPoints || []).slice(0, 3).map((item, index) => `${index + 1}. ${compact(item, 44)}`),
    ],
    sections: [
      { title: "OBJECTIVE", body: compact(brief.objective, 140) },
      { title: "CONTEXT", body: (brief.context || []).slice(0, 4).join("\n") },
      { title: "MY POINTS", body: (brief.myPoints || []).slice(0, 4).map((item, i) => `${i + 1}. ${item}`).join("\n") },
      { title: "QUESTIONS", body: (brief.openQuestions || []).slice(0, 4).join("\n") },
    ],
  };
}

function meetingDebrief(input = {}) {
  const sourceText = String(input.transcript || input.text || "").trim();
  const decisions = extractDecisions(sourceText).map((decision) => ({ decision, confidence: "medium" }));
  const actions = extractExplicitActions(sourceText).map((action) => ({
    title: action.title,
    owner: action.owner || "",
    suggestedTargets: ["Todoist", "Jira", "Ignore"],
  }));
  const questions = sourceText.split(/(?<=[?])\s+/).filter((part) => /\?$/.test(part.trim())).slice(0, 10);
  const risks = sourceText.split(/\r?\n|(?<=[.!?])\s+/).filter((line) => /\b(risk|risco|block|bloque|depend|issue|problema)\b/i.test(line)).slice(0, 8);
  return {
    ok: true,
    meetingId: input.meetingId || null,
    title: input.title || "",
    generated_at: nowIso(),
    summary: compact(sourceText, 700) || "No transcript text supplied.",
    decisions,
    actionItems: actions,
    openQuestions: questions,
    risks,
    dependencies: risks.filter((line) => /\bdepend/i.test(line)),
    requirementChanges: sourceText ? requirementFactory({ sourceText, title: input.title }).functionalRequirements : [],
    relatedJira: jiraKeys(sourceText),
    relatedConfluence: relatedDocuments([sourceText], { limit: 4 }).filter((doc) => /confluence/i.test(`${doc.source} ${doc.path}`)),
    contradictions: contradictionCheck(sourceText),
    reconciliation: actionReconciliation(),
  };
}

function contradictionCheck(sourceText, options = {}) {
  const terms = keywords(sourceText).slice(0, 8);
  if (!terms.length) return [];
  const active = listDecisions({ query: terms.join(" "), limit: 10 }).filter((decision) => decision.status === "active");
  return active
    .filter((decision) => /\b(no|not|never|nao|não|sem|without)\b/i.test(sourceText) && !/\b(no|not|never|nao|não|sem|without)\b/i.test(decision.decision))
    .map((decision) => ({
      possibleContradictionWith: decision.id,
      decision: decision.decision,
      source: decision.sources?.[0] || null,
      confidence: "low",
    }));
}

const DOC_TEMPLATES = {
  functional_specification: [
    "Context", "Objective", "Current Behavior", "Problem", "Proposed Solution",
    "Functional Requirements", "Business Rules", "Acceptance Criteria",
    "Dependencies", "Risks", "Open Questions", "Out of Scope",
  ],
  meeting_notes: ["Purpose", "Participants", "Context", "Discussion", "Decisions", "Actions", "Open Questions", "Next Steps"],
  decision_record: ["Topic", "Context", "Decision", "Reason", "Alternatives", "Consequences", "Related Jira", "Related Confluence", "Source Meetings"],
  solution_proposal: ["Context", "Problem", "Options", "Recommendation", "Impacts", "Risks", "Open Questions", "Next Steps"],
  investigation: ["Context", "Findings", "Evidence", "Impact", "Recommendation", "Open Questions", "Next Steps"],
  user_story: ["Context", "User Story", "Acceptance Criteria", "Business Rules", "Dependencies", "Open Questions"],
  release_notes: ["Summary", "Changes", "Impacts", "Known Issues", "Rollout Notes"],
};

function confluenceComposer(input = {}) {
  const sourceType = input.sourceType || "free_text";
  const documentType = normalizeText(input.documentType || "functional_specification").replace(/\s+/g, "_");
  const sections = DOC_TEMPLATES[documentType] || DOC_TEMPLATES.functional_specification;
  const sourceText = String(input.sourceText || input.text || "").trim();
  const brief = input.meetingId || sourceType === "current_meeting" ? buildMeetingBrief(input.meetingId) : null;
  const title = input.title || brief?.title || "Confluence draft";
  const docs = relatedDocuments([title, sourceText], { limit: 6 });
  const decisions = listDecisions({ query: `${title} ${sourceText}`, limit: 4 });
  const requirements = requirementFactory({ sourceText: sourceText || brief?.objective || "", title });
  const generatedSections = {};
  for (const sectionName of sections) {
    const key = normalizeText(sectionName).replace(/\s+/g, "_");
    if (/context/i.test(sectionName)) {
      generatedSections[key] = [
        brief?.objective,
        ...(brief?.context || []),
        ...docs.slice(0, 3).map((doc) => `${doc.title}: ${doc.snippet}`),
      ].filter(Boolean).join("\n");
    } else if (/decision/i.test(sectionName)) {
      generatedSections[key] = decisions.length ? decisions.map((d) => `- ${d.decision}`).join("\n") : "- No explicit decision captured yet.";
    } else if (/action|next/i.test(sectionName)) {
      generatedSections[key] = actionReconciliation().new.slice(0, 8).map((a) => `- ${a.title}`).join("\n") || "- No new actions detected.";
    } else if (/acceptance/i.test(sectionName)) {
      generatedSections[key] = requirements.acceptanceCriteria.map((ac) => `- ${ac}`).join("\n");
    } else if (/functional requirement/i.test(sectionName)) {
      generatedSections[key] = requirements.functionalRequirements.map((fr) => `- ${fr.id}: ${fr.text}`).join("\n");
    } else {
      generatedSections[key] = sourceText ? compact(sourceText, 900) : "_To be completed during review._";
    }
  }
  const markdown = [`# ${title}`, ""]
    .concat(sections.flatMap((sectionName) => {
      const key = normalizeText(sectionName).replace(/\s+/g, "_");
      return [`## ${sectionName}`, "", generatedSections[key] || "_To be completed._", ""];
    }))
    .join("\n");
  const health = confluenceHealth();
  return {
    ok: true,
    status: "draft_ready",
    title,
    sourceType,
    documentType,
    sections: generatedSections,
    sectionOrder: sections,
    markdown,
    relatedDocuments: docs,
    health,
    actions: {
      copy_for_confluence: true,
      create_draft: health.configured,
      compare_existing: health.ok,
      update_selected_page: health.configured,
      direct_publish_default: false,
    },
    message: health.configured
      ? "Confluence credentials appear configured, but create/update still requires explicit user action."
      : "Confluence is not configured for live writes. Draft content is local/copy-only.",
  };
}

function requirementFactory(input = {}) {
  const sourceText = String(input.sourceText || input.text || "").trim();
  const title = input.title || "Requirement draft";
  const sentences = sourceText.split(/\r?\n|(?<=[.!?])\s+/).map((s) => s.trim()).filter(Boolean);
  const requirementSentences = sentences.filter((line) => /\b(must|should|shall|needs to|precisa|deve|requirement|acceptance|criteri|rule|business)\b/i.test(line));
  const functionalRequirements = (requirementSentences.length ? requirementSentences : sentences.slice(0, 5))
    .slice(0, 12)
    .map((text, index) => ({ id: `FR-${String(index + 1).padStart(3, "0")}`, text: compact(text, 220), sources: input.sources || [] }));
  const businessRules = sentences
    .filter((line) => /\b(rule|regra|only if|unless|sempre|nunca|never|only)\b/i.test(line))
    .slice(0, 8)
    .map((text, index) => ({ id: `BR-${String(index + 1).padStart(3, "0")}`, text: compact(text, 220) }));
  const acceptanceCriteria = functionalRequirements.slice(0, 8).map((fr, index) => `AC-${String(index + 1).padStart(3, "0")}: Given the relevant context, when ${fr.text}, then the expected behavior is validated.`);
  return {
    ok: true,
    title,
    generated_at: nowIso(),
    businessObjective: input.objective || compact(sourceText, 220) || `Clarify business outcome for ${title}.`,
    context: compact(sourceText, 900),
    functionalRequirements,
    businessRules,
    acceptanceCriteria,
    dependencies: sentences.filter((line) => /\b(depend|blocked|requires|dependency|depende)\b/i.test(line)).slice(0, 8),
    openQuestions: sentences.filter((line) => /\?$/.test(line)).slice(0, 8),
    risks: sentences.filter((line) => /\b(risk|risco|problem|issue|impact)\b/i.test(line)).slice(0, 8),
    outOfScope: [],
    contradictions: contradictionCheck(sourceText),
    traceability: functionalRequirements.map((fr) => ({ id: fr.id, source: fr.sources?.[0] || input.source || "provided_text" })),
  };
}

function unifiedWorkSearch(query, options = {}) {
  const t0 = Date.now();
  const clean = String(query || "").trim();
  const mode = normalizeText(options.mode || "auto");
  const terms = keywords(clean);
  const sources = [];
  const decisions = mode === "auto" || /decision|decis|why|quando|decid/i.test(clean) || mode === "decisions"
    ? listDecisions({ query: clean, limit: 6 }) : [];
  const docs = mode === "auto" || /vault|confluence|doc|checkout|atlas|pesquisa|search/i.test(clean) || mode === "vault" || mode === "confluence"
    ? relatedDocuments([clean], { limit: 8 }) : [];
  const actions = mode === "auto" || /action|todo|tarefa|todoist/i.test(clean) || mode === "todoist"
    ? loadActionsSafe().filter((action) => scoreText([action.title, action.project, action.source].join(" "), terms) > 0).slice(0, 8) : [];
  const meetings = mode === "auto" || /meeting|reuniao|calendar|agenda/i.test(clean) || mode === "meetings"
    ? readRecentMeetingNotes(60).filter((note) => scoreText(`${note.title} ${note.body}`, terms) > 0).slice(0, 6) : [];
  const jira = mode === "auto" || /jira|issue|blocked|rollout/i.test(clean) || mode === "jira"
    ? loadJiraCache().issues.filter((issue) => scoreText(`${issue.key} ${issue.summary || issue.fields?.summary || ""}`, terms) > 0).slice(0, 8) : [];

  decisions.forEach((item) => sources.push({ type: "decision", title: item.topic, text: item.decision, ref: item.sources?.[0]?.path || item.id }));
  docs.forEach((item) => sources.push({ type: /confluence/i.test(`${item.source} ${item.path}`) ? "confluence" : "vault", title: item.title, text: item.snippet, ref: item.path }));
  actions.forEach((item) => sources.push({ type: item.todoist_task_id ? "todoist_action" : "action", title: item.title, text: item.project || item.source, ref: item.file }));
  meetings.forEach((item) => sources.push({ type: "meeting", title: item.title, text: compact(item.body, 180), ref: item.path }));
  jira.forEach((item) => sources.push({ type: "jira", title: `${item.key || ""} ${item.summary || item.fields?.summary || ""}`.trim(), text: item.status || item.fields?.status?.name || "", ref: item.url || item.key }));

  const answer = sources.length
    ? [
      `Found ${sources.length} relevant work item(s).`,
      ...sources.slice(0, 5).map((source, index) => `${index + 1}. [${source.type}] ${compact(source.title, 90)}${source.text ? ` - ${compact(source.text, 120)}` : ""}`),
    ].join("\n")
    : "No local work context found. External Jira/Confluence search is unavailable until adapters are configured and synced.";

  return {
    ok: true,
    query: clean,
    mode,
    answer,
    shortAnswer: compact(answer.split("\n")[0], 180),
    sources,
    routing: {
      decisions: decisions.length,
      vault: docs.filter((doc) => !/confluence/i.test(`${doc.source} ${doc.path}`)).length,
      confluence: docs.filter((doc) => /confluence/i.test(`${doc.source} ${doc.path}`)).length,
      actions: actions.length,
      meetings: meetings.length,
      jira: jira.length,
    },
    latencyMs: { total: Date.now() - t0 },
  };
}

function approvalFile(options = {}) { return options.root ? path.join(path.resolve(options.root), "99_Config", "approval-queue.json") : APPROVAL_QUEUE_FILE; }

function approvalQueue(options = {}) {
  const data = readJson(approvalFile(options), { approvals: [] });
  return {
    ok: true,
    approvals: (data.approvals || []).filter((item) => item.status !== "approved" && item.status !== "rejected"),
    generated_at: data.generated_at || null,
  };
}

function createApproval(input = {}, options = {}) {
  const file = approvalFile(options);
  const data = readJson(file, { approvals: [] });
  const existing = (data.approvals || []).find((item) => item.id === input.id);
  if (existing) return existing;
  const approval = {
    id: input.id || hashId("appr", `${Date.now()}|${input.type}|${input.title}`),
    type: input.type || "manual",
    title: input.title || "Approval",
    summary: compact(input.summary || input.title || "", 260),
    payload: input.payload || {},
    source: input.source || "business_workspace",
    status: "pending",
    created_at: nowIso(),
  };
  data.approvals = [approval, ...(data.approvals || [])].slice(0, 200);
  data.generated_at = nowIso();
  writeJsonAtomic(file, data);
  return approval;
}

function updateApproval(id, status, options = {}) {
  const file = approvalFile(options);
  const data = readJson(file, { approvals: [] });
  const item = (data.approvals || []).find((approval) => approval.id === id);
  if (!item) return null;
  item.status = status;
  item.updated_at = nowIso();
  data.generated_at = nowIso();
  writeJsonAtomic(file, data);
  return item;
}

function businessWorkspace(options = {}) {
  const brief = buildMeetingBrief(options.meetingId);
  const workspace = {
    ok: true,
    generated_at: nowIso(),
    architecture: {
      display_critical: "local_state_or_cache",
      fast_path: ["G2 navigation", "transcript partials", "cached cockpit endpoints"],
      slow_path: ["AI synthesis", "NotebookLM", "external provider sync", "requirements generation"],
    },
    modules: {
      overview: businessOverview({ meetingId: options.meetingId, notebookHealth: options.notebookHealth }),
      meetingBrief: brief,
      meetingLiveAssist: {
        status: "available",
        fastPathProtected: true,
        cues: ["questions", "actions", "concepts"],
      },
      meetingDebrief: { status: "available", reviewRequired: true },
      confluenceComposer: { status: "draft_only_until_configured", health: confluenceHealth() },
      jiraFocus: jiraFocus(),
      requirementsFactory: { status: "available", aiOptional: true },
      decisionMemory: { status: "available", count: listDecisions().length },
      actionReconciliation: actionReconciliation(),
      unifiedWorkSearch: { status: "available", modes: ["auto", "personal", "vault", "notebooklm", "jira", "confluence", "meetings", "decisions", "calendar", "todoist", "checkout", "atlas", "full_search"] },
      approvalQueue: approvalQueue(),
      todoistActionBridge: { status: todoistHealth(options).status, health: todoistHealth(options) },
    },
    health: {
      todoist: todoistHealth(options),
      jira: jiraHealth(),
      confluence: confluenceHealth(),
    },
    g2Compact: {
      meetingBrief: compactMeetingBrief(brief),
      jiraFocus: jiraFocus().counts,
      decisions: listDecisions({ limit: 3 }),
      actions: actionReconciliation().new.slice(0, 3),
    },
  };
  if (options.write !== false) writeJsonAtomic(BUSINESS_CACHE, workspace);
  return workspace;
}

module.exports = {
  relatedDocuments,
  actionReconciliation,
  approvalQueue,
  buildMeetingBrief,
  businessWorkspace,
  businessOverview,
  compactMeetingBrief,
  confluenceComposer,
  confluenceHealth,
  createApproval,
  jiraFocus,
  jiraHealth,
  listDecisions,
  meetingDebrief,
  requirementFactory,
  saveDecision,
  relatedDocuments,
  unifiedWorkSearch,
  updateApproval,
};

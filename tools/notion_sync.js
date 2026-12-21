"use strict";

/**
 * The user's own Notion as the place to plan the day (2026-12-19).
 *
 * Activities go BOTH ways: status, title, due date and priority changed in
 * Notion are read back first, then the vault is written out. A row with status
 * "Sugerida" is a suggestion: moving it to "Aberta" accepts it, "Ignorada"
 * dismisses it. A row the user adds becomes an action. What the user writes in
 * "O que fiz", in "Link" and inside an activity's page is theirs: it is never
 * overwritten. Meetings stay a one-way copy of the vault.
 *
 * Layout under the page the user shares with the integration:
 *   the page itself — live views: to do today, suggestions, by priority,
 *               reminders, notes and ideas, calendar.
 *   Hoje      — a page rewritten on every run: today's agenda with each
 *               meeting's prep, the daily draft, what is due.
 *   Atividades — database, one row per action or suggestion.
 *   Notas e Ideias — database, the user's alone; nothing here reads or writes it.
 *   Reuniões  — database, one page per meeting note: summary, decisions and
 *               actions on top, the full transcript in a collapsed toggle.
 *
 *   node tools/notion_sync.js setup <page URL or id>   create the databases once
 *   node tools/notion_sync.js run [--days N]            sync (default: 45 days)
 *   node tools/notion_sync.js status
 *
 * The token is the "Internal Integration Secret" of an integration the user
 * creates in their own Notion; it lives in the SecretStore under
 * integrations.notion.api_token, never in the vault. Behind a TLS-inspecting proxy
 * Node needs NODE_USE_SYSTEM_CA=1 (set by tools/run_notion_sync.ps1).
 */

const fs = require("fs");
const os = require("os");
const path = require("path");
const https = require("https");
const crypto = require("crypto");
const { createAction, listActions, parseFrontmatter, updateAction } = require("./actions_manager");
const suggestions = require("./action_suggestions");

const API_HOST = "api.notion.com";
const NOTION_VERSION = "2022-06-28";
const VIEWS_VERSION = "2026-12-01"; // views exist only in newer API versions
const MIN_REQUEST_GAP_MS = 350; // Notion allows ~3 requests/s per integration
const TEXT_LIMIT = 1900; // Notion's hard limit is 2000 characters per text object
const APPEND_BATCH = 100; // and 100 blocks per append
const DEFAULT_DAYS = 45;
const POSTPROCESS_START = "<!-- even-brain:postprocess:start -->";
const POSTPROCESS_END = "<!-- even-brain:postprocess:end -->";

// Sections of a meeting note that are capture telemetry, not meeting content.
const SKIPPED_SECTIONS = new Set(["diagnostico da captura"]);

const SCHEMA = 2;
const STATUS_LABELS = { open: "Aberta", in_progress: "Em andamento", blocked: "Bloqueada", done: "Feita", ignored: "Ignorada" };
const SUGGESTED = "Sugerida";
const STATUS_IDS = Object.fromEntries(Object.entries(STATUS_LABELS).map(([id, label]) => [label, id]));

function defaultStateFile() {
  return path.join(os.homedir(), ".openclaw", "notion-sync-state.json");
}

function readState(file = defaultStateFile()) {
  try {
    const parsed = JSON.parse(fs.readFileSync(file, "utf8"));
    return { actions: {}, meetings: {}, ...parsed };
  } catch {
    return { actions: {}, meetings: {} };
  }
}

function writeState(state, file = defaultStateFile()) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify(state, null, 2)}\n`, "utf8");
  fs.renameSync(tmp, file);
}

/**
 * Which token the stored database ids belong to. Ids from one Notion account
 * must never receive content under another account's token: when the token
 * changes, the state is not reused and setup has to run again.
 */
function tokenFingerprint(token) {
  return crypto.createHash("sha256").update(String(token || "")).digest("hex").slice(0, 16);
}

/** True when Notion says the page is gone: deleted (404) or archived (400). */
function isGone(error) {
  return error.statusCode === 404 || (error.statusCode === 400 && /archiv/i.test(error.message || ""));
}

const LOCK_STALE_MS = 30 * 60 * 1000;

/**
 * One run at a time. The scheduled task ignores overlapping starts, but a
 * manual run next to it would create every new page twice.
 */
function acquireLock(stateFile) {
  const lockFile = `${stateFile}.lock`;
  fs.mkdirSync(path.dirname(lockFile), { recursive: true });
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      fs.writeFileSync(lockFile, String(process.pid), { flag: "wx" });
      return () => { try { fs.unlinkSync(lockFile); } catch { /* already gone */ } };
    } catch (error) {
      if (error.code !== "EEXIST") throw error;
      let age = 0;
      try { age = Date.now() - fs.statSync(lockFile).mtimeMs; } catch { continue; }
      if (age < LOCK_STALE_MS) return null;
      try { fs.unlinkSync(lockFile); } catch { /* raced with its owner */ }
    }
  }
  return null;
}

function getNotionToken() {
  try {
    return require("./config/config_service").getDefaultConfigService().getSecret("integrations.notion.api_token");
  } catch {
    return null;
  }
}

/** Accepts a Notion URL, a dashed or an undashed id; returns the dashed id. */
function parseNotionId(value) {
  const match = String(value || "").replace(/-/g, "").match(/([0-9a-f]{32})(?![0-9a-f])/i);
  if (!match) return "";
  const hex = match[1].toLowerCase();
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

// ---------------------------------------------------------------------------
// HTTP client.
// ---------------------------------------------------------------------------

function createNotionClient(token, options = {}) {
  const sleep = options.sleep || ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
  let lastRequestAt = 0;

  function rawRequest(method, apiPath, body, version) {
    return new Promise((resolve, reject) => {
      const payload = body ? JSON.stringify(body) : null;
      const req = https.request({
        host: API_HOST,
        path: `/v1${apiPath}`,
        method,
        timeout: 30000,
        headers: {
          Authorization: `Bearer ${token}`,
          "Notion-Version": version || NOTION_VERSION,
          "Content-Type": "application/json",
          ...(payload ? { "Content-Length": Buffer.byteLength(payload) } : {}),
        },
      }, (res) => {
        let data = "";
        res.setEncoding("utf8");
        res.on("data", (chunk) => { data += chunk; });
        res.on("end", () => {
          let json = null;
          try { json = data ? JSON.parse(data) : {}; } catch { /* non-JSON error page */ }
          if (res.statusCode >= 200 && res.statusCode < 300) return resolve(json);
          const error = new Error(`Notion HTTP ${res.statusCode}: ${json?.message || data.slice(0, 200)}`);
          error.statusCode = res.statusCode;
          error.notionCode = json?.code || "";
          error.retryAfterMs = Number(res.headers["retry-after"]) * 1000 || 0;
          reject(error);
        });
      });
      req.on("timeout", () => req.destroy(new Error("Notion request timeout")));
      req.on("error", reject);
      if (payload) req.write(payload);
      req.end();
    });
  }

  async function request(method, apiPath, body, version) {
    for (let attempt = 1; ; attempt += 1) {
      const wait = lastRequestAt + MIN_REQUEST_GAP_MS - Date.now();
      if (wait > 0) await sleep(wait);
      lastRequestAt = Date.now();
      try {
        return await (options.transport || rawRequest)(method, apiPath, body, version);
      } catch (error) {
        const retryable = error.statusCode === 429 || error.statusCode >= 500 || !error.statusCode;
        if (!retryable || attempt >= 4) throw error;
        await sleep(error.retryAfterMs || 1000 * 2 ** attempt);
      }
    }
  }

  return { request };
}

// ---------------------------------------------------------------------------
// Markdown -> Notion blocks.
// ---------------------------------------------------------------------------

function chunkText(text, limit = TEXT_LIMIT) {
  const clean = String(text || "");
  if (clean.length <= limit) return [clean];
  const chunks = [];
  let rest = clean;
  while (rest.length > limit) {
    let cut = rest.lastIndexOf(" ", limit);
    if (cut < limit * 0.6) cut = limit;
    chunks.push(rest.slice(0, cut));
    rest = rest.slice(cut).trimStart();
  }
  if (rest) chunks.push(rest);
  return chunks;
}

/** Obsidian wikilinks become their visible text; the vault path means nothing in Notion. */
function stripWikilinks(text) {
  return String(text || "").replace(/\[\[([^\]|]+)(?:\|([^\]]+))?\]\]/g, (_, target, alias) => alias || path.basename(target));
}

/** `**bold**` is the only inline markup the meeting notes use. */
function richText(text) {
  const clean = stripWikilinks(text);
  const parts = clean.split("**");
  const out = [];
  parts.forEach((part, index) => {
    if (!part) return;
    for (const chunk of chunkText(part)) {
      out.push({ type: "text", text: { content: chunk }, ...(index % 2 === 1 ? { annotations: { bold: true } } : {}) });
    }
  });
  // Notion rejects rich_text arrays longer than 100 items.
  return out.length ? out.slice(0, 100) : [{ type: "text", text: { content: "" } }];
}

function textBlock(type, text) {
  return { object: "block", type, [type]: { rich_text: richText(text) } };
}

function markdownToBlocks(markdown) {
  const blocks = [];
  const lines = String(markdown || "").replace(/<!--[\s\S]*?-->/g, "").split(/\r?\n/);
  let code = null;
  for (const line of lines) {
    if (/^```/.test(line.trim())) {
      if (code) {
        for (const chunk of chunkText(code.join("\n"))) {
          blocks.push({ object: "block", type: "code", code: { language: "plain text", rich_text: [{ type: "text", text: { content: chunk } }] } });
        }
        code = null;
      } else {
        code = [];
      }
      continue;
    }
    if (code) { code.push(line); continue; }
    const trimmed = line.trim();
    if (!trimmed) continue;
    let match;
    if ((match = trimmed.match(/^(#{1,3})\s+(.*)$/))) {
      blocks.push(textBlock(`heading_${match[1].length}`, match[2]));
    } else if ((match = trimmed.match(/^[-*]\s+(.*)$/))) {
      // A long bullet is split; only the first part keeps the bullet.
      const [first, ...rest] = chunkText(match[1]);
      blocks.push(textBlock("bulleted_list_item", first));
      for (const chunk of rest) blocks.push(textBlock("paragraph", chunk));
    } else if ((match = trimmed.match(/^>\s?(.*)$/))) {
      blocks.push(textBlock("quote", match[1]));
    } else {
      for (const chunk of chunkText(trimmed)) blocks.push(textBlock("paragraph", chunk));
    }
  }
  if (code && code.length) blocks.push(textBlock("paragraph", code.join("\n")));
  return blocks;
}

// ---------------------------------------------------------------------------
// Meeting note -> Notion page.
// ---------------------------------------------------------------------------

function normalizeHeading(value) {
  return String(value || "").normalize("NFD").replace(/[̀-ͯ]/g, "").toLowerCase().trim();
}

/** Split a markdown body into its `## ` sections, keeping their order. */
function splitSections(body) {
  const sections = [];
  let current = { heading: "", lines: [] };
  for (const line of String(body || "").split(/\r?\n/)) {
    const match = line.match(/^##\s+(.*)$/);
    if (match) {
      sections.push(current);
      current = { heading: match[1].trim(), lines: [] };
    } else {
      current.lines.push(line);
    }
  }
  sections.push(current);
  return sections.filter((section) => section.heading || section.lines.join("").trim());
}

/**
 * Reorder a meeting note for reading on a phone: the Even Brain summary block
 * first, then the remaining sections, the transcript last and collapsed.
 */
function meetingNoteToNotion(content) {
  const { metadata, body } = parseFrontmatter(String(content || "").replace(/^﻿/, ""));
  let summary = "";
  let rest = body;
  const start = body.indexOf(POSTPROCESS_START);
  const end = body.indexOf(POSTPROCESS_END);
  if (start >= 0 && end > start) {
    summary = body.slice(start + POSTPROCESS_START.length, end);
    rest = body.slice(0, start) + body.slice(end + POSTPROCESS_END.length);
  }
  summary = summary
    .replace(/^##\s+Even Brain\s*$/m, "")
    .replace(/^Processado em:.*$/m, "");

  const sections = splitSections(rest.replace(/^#\s+.*$/m, ""));
  let transcript = [];
  const others = [];
  for (const section of sections) {
    const key = normalizeHeading(section.heading);
    if (SKIPPED_SECTIONS.has(key)) continue;
    if (key.startsWith("transcricao")) { transcript = section.lines; continue; }
    if (key.startsWith("traducao") && /desativada/i.test(section.lines.join(" "))) continue;
    others.push(section);
  }

  const blocks = markdownToBlocks(summary);
  for (const section of others) {
    if (section.heading) blocks.push(textBlock("heading_2", section.heading));
    blocks.push(...markdownToBlocks(section.lines.join("\n")));
  }
  const transcriptBlocks = markdownToBlocks(transcript.join("\n")).map((block) => (
    block.type.startsWith("heading_") ? textBlock("paragraph", block[block.type].rich_text.map((t) => t.text.content).join("")) : block
  ));
  return { metadata, blocks, transcriptBlocks };
}

function selectName(value) {
  // Select option names cannot contain commas and are capped at 100 characters.
  const clean = String(value || "").replace(/,/g, " ").replace(/\s+/g, " ").trim().slice(0, 100);
  return clean ? { name: clean } : null;
}

function dateValue(value) {
  const raw = String(value || "").trim();
  if (/^\d{4}-\d{2}-\d{2}$/.test(raw)) return { start: raw };
  const ms = Date.parse(raw);
  return Number.isFinite(ms) ? { start: new Date(ms).toISOString() } : null;
}

function plainRich(value) {
  return { rich_text: [{ type: "text", text: { content: String(value || "").slice(0, TEXT_LIMIT) } }] };
}

function meetingProperties(metadata, relFile) {
  const quality = selectName(metadata.even_brain_transcript_quality || metadata.quality);
  const date = dateValue(metadata.started_at || metadata.exported_at);
  return {
    Name: { title: [{ type: "text", text: { content: String(metadata.title || path.basename(relFile, ".md")).slice(0, TEXT_LIMIT) } }] },
    Data: { date },
    Resumo: plainRich(metadata.description || ""),
    Qualidade: { select: quality },
    "Ações": { number: Number(metadata.even_brain_action_count || 0) },
    Arquivo: plainRich(relFile),
  };
}

/** Someone else's commitment from a meeting (tag set by meeting_postprocess). */
function isWaiting(action) {
  const tags = Array.isArray(action.metadata.tags) ? action.metadata.tags : String(action.metadata.tags || "").split(",");
  return tags.some((tag) => String(tag).trim().toLowerCase() === "aguardando");
}

/** Which day bucket a due date falls in. Kept by each run, so a view can filter on it. */
function whenLabel(date, today = parisNow().date) {
  if (!date) return "Sem data";
  return date < today ? "Atrasada" : date === today ? "Hoje" : "Próxima";
}

function actionProperties(action, meetingPageId, today) {
  const m = action.metadata;
  const due = dateValue(m.due_date || m.due);
  const props = {
    Name: { title: [{ type: "text", text: { content: String(m.title || "").slice(0, TEXT_LIMIT) } }] },
    Status: { select: { name: STATUS_LABELS[m.status] || STATUS_LABELS.open } },
    Prioridade: { select: selectName(m.priority) },
    Projeto: { select: selectName(m.project) },
    "Responsável": plainRich(/^(vazio|""|responsável não mencionado)$/i.test(String(m.owner || "").trim()) ? "" : m.owner),
    Prazo: { date: due },
    Quando: { select: { name: whenLabel(String(due?.start || "").slice(0, 10), today) } },
    Origem: { select: selectName(m.source) },
    Tipo: { select: { name: isWaiting(action) ? "Aguardando" : suggestions.isReminder(action) ? "Lembrete" : "Ação" } },
    "Porquê": plainRich(String(m.completed_evidence ? `Fechada porque disseste: "${m.completed_evidence}"` : m.description || "").slice(0, TEXT_LIMIT)),
    Ticket: plainRich(m.jira_key || ""),
    Criada: { date: dateValue(m.created_at) },
    ID: plainRich(m.id || path.basename(action.file || "", ".md")),
  };
  props["Reunião"] = { relation: meetingPageId ? [{ id: meetingPageId }] : [] };
  return props;
}

function suggestionProperties(item, meetingPageId, today) {
  const label = item.status === "done" ? STATUS_LABELS.done : item.status === "suggested" ? SUGGESTED : STATUS_LABELS.ignored;
  const why = [item.description, item.evidence ? `"${item.evidence}"` : "", item.source_title ? `(${item.source_title})` : "",
    item.status === "done" && item.resolution ? `Fechada porque disseste: "${item.resolution}"` : ""].filter(Boolean).join(" ");
  return {
    Name: { title: [{ type: "text", text: { content: item.title.slice(0, TEXT_LIMIT) } }] },
    Status: { select: { name: label } },
    Prioridade: { select: selectName(item.priority) },
    Projeto: { select: selectName(item.project) },
    Prazo: { date: dateValue(item.date) },
    Quando: { select: { name: whenLabel(item.date, today) } },
    Origem: { select: selectName(item.source) },
    Tipo: { select: { name: item.kind === "reminder" ? "Lembrete" : "Ação" } },
    "Porquê": plainRich(why.slice(0, TEXT_LIMIT)),
    Criada: { date: dateValue(item.created_at) },
    ID: plainRich(item.id),
    "Reunião": { relation: meetingPageId ? [{ id: meetingPageId }] : [] },
  };
}

/** A new activity's page: its context, then room for the user. Written once. */
function activityBody(description, link) {
  return [
    ...(description ? markdownToBlocks(description) : []),
    textBlock("heading_3", "O que eu fiz"), textBlock("bulleted_list_item", ""),
    textBlock("heading_3", "Links e notas"), textBlock("bulleted_list_item", link || ""),
  ];
}

/** The fields the user may edit in Notion, as read from a row. */
function editableFields(properties = {}) {
  const text = (list) => (list || []).map((part) => part.plain_text ?? part.text?.content ?? "").join("").trim();
  return {
    title: text(properties.Name?.title),
    status: properties.Status?.select?.name || "",
    due: String(properties.Prazo?.date?.start || "").slice(0, 10),
    priority: properties.Prioridade?.select?.name || "",
  };
}

// ---------------------------------------------------------------------------
// Setup: the two databases and the "Hoje" page under the shared page.
// ---------------------------------------------------------------------------

// `save` runs after every create, so a run killed half-way resumes instead of
// creating a second set of databases.
async function setup(client, parentInput, state, options = {}) {
  const save = options.save || (() => {});
  const parentId = parseNotionId(parentInput);
  if (!parentId) throw new Error("Página inválida: cole o link (ou id) da página do Notion compartilhada com a integração.");
  await client.request("GET", `/pages/${parentId}`); // fails clearly when the page is not shared
  const fingerprint = options.token ? tokenFingerprint(options.token) : state.tokenFingerprint;
  // Another page or another account: start over rather than write into the
  // databases the old state points at.
  if ((state.parentPage && state.parentPage !== parentId) || (state.tokenFingerprint && state.tokenFingerprint !== fingerprint)) {
    for (const key of Object.keys(state)) delete state[key];
    Object.assign(state, { actions: {}, meetings: {} });
  }
  state.parentPage = parentId;
  state.tokenFingerprint = fingerprint;
  save(state);
  const parent = { type: "page_id", page_id: parentId };
  if (!state.meetingsDb) {
    const db = await client.request("POST", "/databases", {
      parent,
      title: [{ type: "text", text: { content: "Reuniões" } }],
      icon: { type: "emoji", emoji: "🎙️" },
      properties: {
        Name: { title: {} },
        Data: { date: {} },
        Resumo: { rich_text: {} },
        Qualidade: { select: {} },
        "Ações": { number: {} },
        Arquivo: { rich_text: {} },
      },
    });
    state.meetingsDb = db.id;
    save(state);
  }
  if (!state.actionsDb) {
    const db = await client.request("POST", "/databases", {
      parent,
      title: [{ type: "text", text: { content: "Atividades" } }],
      icon: { type: "emoji", emoji: "✅" },
      properties: {
        Name: { title: {} },
        Status: { select: { options: STATUS_OPTIONS } },
        Prioridade: { select: { options: [
          { name: "P1", color: "red" }, { name: "P2", color: "orange" }, { name: "P3", color: "default" }, { name: "P4", color: "gray" },
        ] } },
        Projeto: { select: {} },
        "Responsável": { rich_text: {} },
        Prazo: { date: {} },
        Origem: { select: {} },
        Tipo: { select: { options: [{ name: "Ação", color: "blue" }, { name: "Lembrete", color: "purple" }, { name: "Aguardando", color: "yellow" }] } },
        ...NEW_PROPERTIES,
        Ticket: { rich_text: {} },
        Criada: { date: {} },
        ID: { rich_text: {} },
        "Reunião": { relation: { database_id: state.meetingsDb, single_property: {} } },
      },
    });
    state.actionsDb = db.id;
    state.schema = SCHEMA;
    save(state);
  }
  await upgradeSchema(client, state, save);
  if (!state.todayPage) {
    const page = await client.request("POST", "/pages", {
      parent,
      icon: { type: "emoji", emoji: "📌" },
      properties: { title: { title: [{ type: "text", text: { content: "Hoje" } }] } },
    });
    state.todayPage = page.id;
    save(state);
  }
  await createHomeViews(client, state, save);
  return state;
}

const STATUS_OPTIONS = [
  { name: SUGGESTED, color: "yellow" }, { name: "Aberta", color: "blue" }, { name: "Em andamento", color: "purple" },
  { name: "Bloqueada", color: "red" }, { name: "Feita", color: "green" }, { name: "Ignorada", color: "gray" },
];
const NEW_PROPERTIES = {
  Quando: { select: { options: [
    { name: "Atrasada", color: "red" }, { name: "Hoje", color: "orange" }, { name: "Próxima", color: "blue" }, { name: "Sem data", color: "gray" },
  ] } },
  "Porquê": { rich_text: {} },
  "O que fiz": { rich_text: {} },
  Link: { url: {} },
};

/** Databases made before the two-way sync get the new columns; nothing is removed. */
async function upgradeSchema(client, state, save = () => {}) {
  if (state.schema !== SCHEMA) {
    await client.request("PATCH", `/databases/${state.actionsDb}`, {
      title: [{ type: "text", text: { content: "Atividades" } }], properties: NEW_PROPERTIES,
    });
    state.schema = SCHEMA;
    save(state);
  }
  if (!state.notesDb && state.parentPage) {
    const db = await client.request("POST", "/databases", {
      parent: { type: "page_id", page_id: state.parentPage },
      title: [{ type: "text", text: { content: "Notas e Ideias" } }],
      icon: { type: "emoji", emoji: "📝" },
      properties: { Name: { title: {} }, Data: { created_time: {} }, Assunto: { multi_select: {} }, Link: { url: {} } },
    });
    state.notesDb = db.id;
    save(state);
  }
}

// The planner page: the views the user had in the old one, on live data. A row
// is ticked, moved or dated right there, and the next run brings it back.
const OPEN_FILTER = { or: ["Aberta", "Em andamento", "Bloqueada"].map((name) => ({ property: "Status", select: { equals: name } })) };
const BY_DATE = [{ property: "Prazo", direction: "ascending" }, { property: "Prioridade", direction: "ascending" }];
const HOME_VIEWS = [
  { key: "today", heading: "📌 À fazer hoje", db: "actionsDb", type: "table", sorts: BY_DATE,
    filter: { and: [OPEN_FILTER, { or: ["Hoje", "Atrasada"].map((name) => ({ property: "Quando", select: { equals: name } })) }] } },
  { key: "suggested", heading: "💡 Atividades que surgiram (mude para Aberta ou Ignorada)", db: "actionsDb", type: "table", sorts: BY_DATE,
    filter: { property: "Status", select: { equals: SUGGESTED } } },
  { key: "priority", heading: "📋 Próximas, por prioridade", db: "actionsDb", type: "board", group: "Prioridade", sorts: BY_DATE, filter: OPEN_FILTER },
  { key: "calendar", heading: "📅 Agenda de atividades", db: "actionsDb", type: "calendar", date: "Prazo", filter: { property: "Status", select: { does_not_equal: "Ignorada" } } },
  { key: "reminders", heading: "⏰ Lembretes", db: "actionsDb", type: "table", sorts: BY_DATE,
    filter: { and: [OPEN_FILTER, { property: "Tipo", select: { equals: "Lembrete" } }] } },
  { key: "notes", heading: "📝 Notas e Ideias", db: "notesDb", type: "table" },
  { key: "done", heading: "✅ O que já fiz", db: "actionsDb", type: "table", sorts: [{ property: "Prazo", direction: "descending" }],
    filter: { property: "Status", select: { equals: "Feita" } } },
];

/**
 * Each view is created once and then belongs to the user, who may restyle or
 * delete it. Views need a newer API than the rest of this file; if Notion
 * refuses one, the databases still work and the reason is kept for `status`.
 */
async function createHomeViews(client, state, save = () => {}) {
  state.views = state.views || {};
  const sources = {};
  async function source(dbId) {
    if (sources[dbId]) return sources[dbId];
    const db = await client.request("GET", `/databases/${dbId}`, undefined, VIEWS_VERSION);
    const id = db.data_sources?.[0]?.id;
    if (!id) throw new Error("data source not found");
    const schema = await client.request("GET", `/data_sources/${id}`, undefined, VIEWS_VERSION);
    sources[dbId] = { id, properties: schema.properties || {} };
    return sources[dbId];
  }
  delete state.viewsError;
  for (const view of HOME_VIEWS) {
    if (state.views[view.key] || !state[view.db]) continue;
    let headingId = "";
    try {
      const { id: dataSourceId, properties } = await source(state[view.db]);
      const heading = await client.request("PATCH", `/blocks/${state.parentPage}/children`, { children: [textBlock("heading_2", view.heading)] });
      headingId = heading.results?.[0]?.id || "";
      const configuration = view.type === "calendar"
        ? { type: "calendar", date_property_id: properties[view.date]?.id }
        : view.type === "board"
          ? { type: "board", group_by: { type: "select", property_id: properties[view.group]?.id, group_by: "group", sort: { type: "manual" } } }
          : null;
      const created = await client.request("POST", "/views", {
        create_database: {
          parent: { type: "page_id", page_id: state.parentPage },
          ...(headingId ? { position: { type: "after_block", block_id: headingId } } : {}),
        },
        data_source_id: dataSourceId,
        name: view.heading,
        type: view.type,
        ...(view.filter ? { filter: view.filter } : {}),
        ...(view.sorts ? { sorts: view.sorts } : {}),
        ...(configuration ? { configuration } : {}),
      }, VIEWS_VERSION);
      state.views[view.key] = created.id || true;
      save(state);
    } catch (error) {
      if (error.statusCode === 401) throw error;
      state.viewsError = `${view.key}: ${error.message}`.slice(0, 300);
      // A heading with nothing under it only confuses.
      if (headingId) await client.request("DELETE", `/blocks/${headingId}`).catch(() => {});
    }
  }
  save(state);
}

// ---------------------------------------------------------------------------
// Pull: what the user changed in Notion since the last run.
// ---------------------------------------------------------------------------

async function closeInTodoist(taskId) {
  if (!taskId || String(taskId).startsWith("tmp-")) return;
  try { await require("./todoist_manager").closeTodoistTask(taskId); } catch (error) { console.error(`[notion] Todoist did not close: ${error.message}`); }
}

async function applyRow(row, state, root, context) {
  const { byPage, actionsById, now, stats } = context;
  const fields = editableFields(row.properties);
  const id = byPage.get(row.id);
  if (!id) {
    // No ID and not ours: the user typed a new activity. One already marked
    // done, ignored or still untitled is not imported.
    const ownId = (row.properties?.ID?.rich_text || []).map((part) => part.plain_text ?? part.text?.content ?? "").join("").trim();
    if (ownId || !fields.title || !["", "Aberta", "Em andamento", "Bloqueada"].includes(fields.status)) return;
    const created = createAction({
      title: fields.title, priority: fields.priority, due: fields.due, status: STATUS_IDS[fields.status] || "open",
      project: row.properties?.Projeto?.select?.name || "", source: "notion", source_notion_id: row.id,
      tags: ["notion", ...(row.properties?.Tipo?.select?.name === "Lembrete" ? [suggestions.REMINDER_TAG] : [])],
      created_at: new Date(now).toISOString(),
    }, { root });
    state.actions[created.metadata.id] = { pageId: row.id, hash: "", pushed: fields };
    stats.imported += 1;
    return;
  }
  const before = state.actions[id].pushed;
  if (!before) return; // written by an older version: this run's push records it
  const changed = Object.keys(fields).filter((key) => fields[key] !== before[key] && !(key === "title" && !fields.title));
  if (!changed.length) return;
  const has = (key) => changed.includes(key);
  // The row now shows the user's values; pushing must compare against those.
  const entry = { ...state.actions[id], pushed: fields, hash: "" };

  if (id.startsWith("sug-")) {
    const choices = {
      ...(has("title") ? { title: fields.title } : {}), ...(has("due") ? { date: fields.due } : {}), ...(has("priority") ? { priority: fields.priority } : {}),
    };
    const status = STATUS_IDS[fields.status];
    if (!has("status") || !status) {
      suggestions.edit(id, choices, { root, now });
      state.actions[id] = entry;
    } else {
      const decision = status === "done" ? "done" : status === "ignored" ? "ignore" : "accept";
      const result = suggestions.decide(id, decision, { ...choices, root, now, by: "notion" });
      state.actions[id] = entry;
      if (result.action) {
        if (status !== "open") updateAction(result.action.file, { status }, { root });
        state.actions[result.action.metadata.id] = entry;
        delete state.actions[id];
      }
    }
    stats.pulled += 1;
    return;
  }
  const action = actionsById.get(id);
  if (!action) return;
  const change = {};
  if (has("title")) change.title = fields.title;
  if (has("due")) change.due = fields.due;
  if (has("priority") && fields.priority) change.priority = fields.priority;
  if (has("status")) {
    change.status = fields.status === SUGGESTED ? "open" : STATUS_IDS[fields.status] || "open";
    change.completed_at = change.status === "done" ? row.last_edited_time || new Date(now).toISOString() : "";
  }
  updateAction(action.file, change, { root });
  state.actions[id] = entry;
  stats.pulled += 1;
  if (["done", "ignored"].includes(change.status)) await closeInTodoist(action.metadata.todoist_task_id);
}

async function pullChanges(client, state, root, options = {}) {
  const now = options.now || Date.now();
  const stats = { pulled: 0, imported: 0, failed: 0 };
  const actions = listActions({ root, includeInlineTasks: false });
  const actionsById = new Map(actions.map((action) => [String(action.metadata.id || ""), action]));
  const byPage = new Map(Object.entries(state.actions).map(([id, entry]) => [entry.pageId, id]));
  const context = { byPage, actionsById, now, stats };

  // Ticks on the "Hoje" page, before it is rewritten.
  if (state.todayPage) {
    for (const block of await listBlocks(client, state.todayPage)) {
      if (block.type !== "to_do" || block.to_do?.checked !== true) continue;
      const pageId = (block.to_do.rich_text || []).map((part) => part.mention?.page?.id).find(Boolean);
      const action = actionsById.get(byPage.get(pageId));
      if (!action || ["done", "ignored"].includes(action.metadata.status)) continue;
      updateAction(action.file, { status: "done", completed_at: new Date(now).toISOString() }, { root });
      action.metadata.status = "done";
      await closeInTodoist(action.metadata.todoist_task_id);
      stats.pulled += 1;
    }
  }

  const since = state.lastPullAt ? new Date(Date.parse(state.lastPullAt) - 2 * 60000).toISOString() : "";
  let cursor = "";
  do {
    const page = await client.request("POST", `/databases/${state.actionsDb}/query`, {
      page_size: 100,
      ...(since ? { filter: { timestamp: "last_edited_time", last_edited_time: { on_or_after: since } } } : {}),
      ...(cursor ? { start_cursor: cursor } : {}),
    });
    for (const row of page.results || []) {
      try { await applyRow(row, state, root, context); } catch (error) {
        stats.failed += 1;
        stats.lastError = `${row.id}: ${error.message}`;
        // Not read yet, so this run must not push over it either.
        const id = byPage.get(row.id);
        if (id) context.skip = (context.skip || new Set()).add(id);
      }
    }
    cursor = page.has_more ? page.next_cursor : "";
  } while (cursor);
  // A row that failed must be read again, so the window only moves on success.
  if (!stats.failed) state.lastPullAt = new Date(now).toISOString();
  return { ...stats, skip: context.skip };
}

// ---------------------------------------------------------------------------
// Sync.
// ---------------------------------------------------------------------------

function hash(value) {
  return crypto.createHash("sha1").update(typeof value === "string" ? value : JSON.stringify(value)).digest("hex");
}

async function listBlocks(client, blockId) {
  const blocks = [];
  let cursor = "";
  do {
    const page = await client.request("GET", `/blocks/${blockId}/children?page_size=100${cursor ? `&start_cursor=${cursor}` : ""}`);
    blocks.push(...(page.results || []));
    cursor = page.has_more ? page.next_cursor : "";
  } while (cursor);
  return blocks;
}

async function listChildren(client, blockId) {
  return (await listBlocks(client, blockId)).map((block) => block.id);
}

async function appendBlocks(client, blockId, blocks) {
  let last = null;
  for (let i = 0; i < blocks.length; i += APPEND_BATCH) {
    last = await client.request("PATCH", `/blocks/${blockId}/children`, { children: blocks.slice(i, i + APPEND_BATCH) });
  }
  return last;
}

/** Replace a page's body. Deleting a toggle removes its children in one call. */
async function replacePageBody(client, pageId, blocks, transcriptBlocks = []) {
  for (const id of await listChildren(client, pageId)) {
    await client.request("DELETE", `/blocks/${id}`);
  }
  await appendBlocks(client, pageId, blocks);
  if (transcriptBlocks.length) {
    const toggle = await client.request("PATCH", `/blocks/${pageId}/children`, {
      children: [{ object: "block", type: "heading_2", heading_2: { rich_text: richText("Transcrição completa"), is_toggleable: true } }],
    });
    const toggleId = toggle?.results?.[0]?.id;
    if (toggleId) await appendBlocks(client, toggleId, transcriptBlocks);
  }
}

function meetingFiles(root, days, now = Date.now()) {
  const dir = path.join(root, "20_Trabalho", "Reunioes");
  let names = [];
  try { names = fs.readdirSync(dir); } catch { return []; }
  const cutoff = new Date(now - days * 86400000).toISOString().slice(0, 10);
  return names
    .filter((name) => /^\d{4}-\d{2}-\d{2}.*\.md$/.test(name) && name.slice(0, 10) >= cutoff)
    .sort()
    .map((name) => path.join(dir, name));
}

async function syncMeetings(client, state, root, options = {}) {
  const stats = { created: 0, updated: 0, unchanged: 0, failed: 0 };
  for (const file of meetingFiles(root, options.days || DEFAULT_DAYS, options.now)) {
    const rel = path.relative(root, file).replace(/\\/g, "/");
    try {
      const content = fs.readFileSync(file, "utf8");
      const { metadata, blocks, transcriptBlocks } = meetingNoteToNotion(content);
      // A note still being summarised would be mirrored half-done.
      if (String(metadata.even_brain_processing) === "true") continue;
      const contentHash = hash(content);
      const known = state.meetings[rel];
      if (known && known.hash === contentHash) { stats.unchanged += 1; continue; }
      let pageId = known?.pageId;
      if (pageId) {
        await client.request("PATCH", `/pages/${pageId}`, { properties: meetingProperties(metadata, rel) });
        stats.updated += 1;
      } else {
        const page = await client.request("POST", "/pages", {
          parent: { database_id: state.meetingsDb },
          icon: { type: "emoji", emoji: "🎙️" },
          properties: meetingProperties(metadata, rel),
        });
        pageId = page.id;
        stats.created += 1;
      }
      await replacePageBody(client, pageId, blocks, transcriptBlocks);
      state.meetings[rel] = { pageId, hash: contentHash, title: metadata.title || "", started_at: metadata.started_at || "" };
      if (options.saveState) options.saveState(state);
    } catch (error) {
      stats.failed += 1;
      stats.lastError = `${rel}: ${error.message}`;
      if (error.statusCode === 401) throw error; // a bad token fails every call; stop now
      // Deleted or archived in Notion: forget it, and the next run creates it again.
      if (isGone(error)) delete state.meetings[rel];
    }
  }
  return stats;
}

/** Deleted in Notion means "I do not want this": ignored here, not created again. */
function dropDeletedRow(id, action, root, options = {}) {
  if (id.startsWith("sug-")) suggestions.decide(id, "ignore", { root, by: "notion", now: options.now });
  else if (action && !["done", "ignored"].includes(action.metadata.status)) {
    updateAction(action.file, { status: "ignored", archived_reason: "deleted_in_notion", archived_at: new Date(options.now || Date.now()).toISOString() }, { root });
  }
}

async function syncActions(client, state, root, options = {}) {
  const stats = { created: 0, updated: 0, unchanged: 0, failed: 0 };
  const actions = (options.actions || listActions({ root, includeInlineTasks: false }))
    .filter((action) => action.file && String(action.metadata.source || "") !== "vault_task");
  const today = parisNow(options.now).date;
  const store = suggestions.readStore(root);
  const rows = [];
  for (const item of store.items) {
    const known = state.actions[item.id];
    if (item.status === "accepted") {
      // Accepted on the dashboard or the glasses: the same row is now the action.
      if (known && item.action_id && !state.actions[item.action_id]) state.actions[item.action_id] = { ...known, hash: "" };
      delete state.actions[item.id];
      continue;
    }
    if (item.status !== "suggested" && !known) continue;
    const meetingPageId = state.meetings[item.source_note]?.pageId || "";
    rows.push({ id: item.id, properties: suggestionProperties(item, meetingPageId, today), body: () => activityBody(item.description, item.source_url) });
  }
  for (const action of actions) {
    const id = String(action.metadata.id || path.basename(action.file, ".md"));
    const known = state.actions[id];
    // Closed actions are only mirrored when Notion already has them, so their
    // status flips there; the closed backlog is not imported.
    if (["done", "ignored"].includes(action.metadata.status) && !known) continue;
    const meetingRel = String(action.metadata.source_meeting || "").replace(/\\/g, "/");
    const meetingPageId = state.meetings[meetingRel]?.pageId || "";
    rows.push({ id, properties: actionProperties(action, meetingPageId, today), body: () => activityBody(action.metadata.description, "") });
  }
  const actionsById = new Map(actions.map((action) => [String(action.metadata.id || ""), action]));
  for (const { id, properties, body } of rows) {
    if (options.skip?.has(id)) continue;
    const known = state.actions[id];
    const pushed = editableFields(properties);
    const propsHash = hash(properties);
    if (known && known.hash === propsHash) { stats.unchanged += 1; continue; }
    try {
      if (known?.pageId) {
        // The user may have edited this row since the pull a moment ago (or
        // since the last run, if only its "Quando" moved). Theirs is read by
        // the next pull; writing now would erase it.
        const live = known.pushed ? await client.request("GET", `/pages/${known.pageId}`) : null;
        if (live?.archived || live?.in_trash) {
          dropDeletedRow(id, actionsById.get(id), root, options);
          delete state.actions[id];
          stats.deleted = (stats.deleted || 0) + 1;
          continue;
        }
        if (live?.properties && JSON.stringify(editableFields(live.properties)) !== JSON.stringify(known.pushed)) {
          stats.unchanged += 1;
          continue;
        }
        await client.request("PATCH", `/pages/${known.pageId}`, { properties });
        state.actions[id] = { pageId: known.pageId, hash: propsHash, pushed };
        stats.updated += 1;
      } else {
        const page = await client.request("POST", "/pages", { parent: { database_id: state.actionsDb }, properties, children: body() });
        state.actions[id] = { pageId: page.id, hash: propsHash, pushed };
        stats.created += 1;
      }
      if (options.saveState && (stats.created + stats.updated) % 25 === 0) options.saveState(state);
    } catch (error) {
      stats.failed += 1;
      stats.lastError = `${id}: ${error.message}`;
      if (error.statusCode === 401) throw error;
      if (isGone(error)) delete state.actions[id];
    }
  }
  return stats;
}

// ---------------------------------------------------------------------------
// "Hoje" page.
// ---------------------------------------------------------------------------

function parisNow(now = Date.now()) {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: require("./user_timezone").userTimezone(), year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hour12: false,
  }).formatToParts(new Date(now));
  const get = (type) => parts.find((p) => p.type === type)?.value;
  return { date: `${get("year")}-${get("month")}-${get("day")}`, time: `${get("hour")}:${get("minute")}` };
}

function loadTodayAgenda(root, date) {
  try {
    const { loadDefaultMeetings } = require("./calendar_manager");
    const data = loadDefaultMeetings();
    return (data?.meetings || [])
      .filter((meeting) => meeting.date === date)
      .sort((a, b) => String(a.start_time).localeCompare(String(b.start_time)));
  } catch {
    return [];
  }
}

/**
 * Per-meeting preparation and the spoken daily draft, from the notes
 * daily_brief.js writes. Optional: a failure here leaves the page as before.
 */
function loadDayContext(root, date, agenda, actions) {
  try {
    const brief = require("./daily_brief");
    const notes = brief.listMeetingNotes(root, { to: date });
    const { items } = brief.prepareAgenda({ date, agenda, notes, actions: [...actions, ...brief.waitingFromNotes(notes)] });
    const dir = path.join(root, "20_Trabalho", "Briefings");
    // The draft written last evening is dated today; after 18:00 a newer one,
    // dated the next workday, replaces it.
    const drafts = fs.existsSync(dir)
      ? fs.readdirSync(dir).filter((name) => /^\d{4}-\d{2}-\d{2}-daily-rascunho\.md$/.test(name) && name.slice(0, 10) >= date).sort()
      : [];
    const latest = drafts[drafts.length - 1];
    let standupText = "";
    if (latest) {
      const text = fs.readFileSync(path.join(dir, latest), "utf8");
      standupText = (text.match(/## Fala pronta\s*\n+([^\n#][^\n]*)/) || [])[1]?.trim() || "";
    }
    return { prep: items, standupText };
  } catch {
    return { prep: [], standupText: "" };
  }
}

function pageMention(pageId, fallback) {
  return pageId
    ? { type: "mention", mention: { type: "page", page: { id: pageId } } }
    : { type: "text", text: { content: fallback } };
}

/** Pure: the blocks of the "Hoje" page. Kept free of I/O so it can be tested. */
function buildTodayBlocks({ now = Date.now(), agenda = [], actions = [], state, prep = [], standupText = "" }) {
  const { date, time } = parisNow(now);
  const blocks = [];
  blocks.push({
    object: "block", type: "callout",
    callout: { icon: { type: "emoji", emoji: "🧠" }, rich_text: richText(`Atualizado ${date} às ${time} (Paris). Marque uma caixa e a atividade fecha também no Even Brain.`) },
  });

  if (standupText) {
    blocks.push(textBlock("heading_2", "Fala para a daily"));
    blocks.push(textBlock("quote", standupText));
  }

  blocks.push(textBlock("heading_2", "Agenda de hoje"));
  if (!agenda.length) blocks.push(textBlock("paragraph", "Nenhuma reunião na agenda."));
  for (const meeting of agenda) {
    blocks.push(textBlock("bulleted_list_item", `${meeting.start_time || "?"}–${meeting.end_time || "?"}  ${meeting.title || "(sem título)"}`));
    // daily_brief.prepareAgenda: the last meeting of the same series and what
    // is still open from it — what to reread in the minute before joining.
    const item = prep.find((p) => p.event.start_time === meeting.start_time && p.event.title === meeting.title);
    if (!item) continue;
    if (item.last) {
      const when = `${item.last.date.slice(8, 10)}/${item.last.date.slice(5, 7)}`;
      blocks.push(textBlock("paragraph", `↳ Última vez (${when}): ${item.last.title}${item.last.summary ? ` — ${item.last.summary}` : ""}`));
    }
    for (const a of item.mine.slice(0, 4)) blocks.push(textBlock("paragraph", `↳ Sua ação aberta: ${a.metadata.title}`));
    for (const a of item.waiting.slice(0, 4)) blocks.push(textBlock("paragraph", `↳ Cobrar: ${a.metadata.title}${a.metadata.owner ? ` — ${a.metadata.owner}` : ""}`));
    if (item.tickets.length) blocks.push(textBlock("paragraph", `↳ Tickets: ${item.tickets.join(", ")}`));
  }

  const allOpen = actions.filter((a) => a.metadata.status === "open");
  const open = allOpen.filter((a) => !isWaiting(a));
  const waiting = allOpen.filter(isWaiting);
  const urgent = open.filter((a) => /^P[12]$/.test(String(a.metadata.priority || "")));
  const dueSoon = open.filter((a) => {
    const due = String(a.metadata.due_date || a.metadata.due || "").slice(0, 10);
    return /^\d{4}-\d{2}-\d{2}$/.test(due) && due <= date;
  });
  const recent = open
    .filter((a) => now - Date.parse(a.metadata.created_at || 0) < 2 * 86400000)
    .filter((a) => a.metadata.source_meeting);
  const recentWaiting = waiting.filter((a) => now - Date.parse(a.metadata.created_at || 0) < 7 * 86400000);
  const actionLine = (a) => {
    const id = String(a.metadata.id || path.basename(a.file || "", ".md"));
    const owner = String(a.metadata.owner || "").trim();
    const suffix = owner && !/^(vazio|responsável não mencionado)$/i.test(owner) ? ` — ${owner}` : "";
    return {
      object: "block", type: "to_do",
      to_do: { checked: false, rich_text: [pageMention(state.actions[id]?.pageId, a.metadata.title), { type: "text", text: { content: suffix } }] },
    };
  };
  const unique = (list) => [...new Map(list.map((a) => [a.file, a])).values()];

  blocks.push(textBlock("heading_2", "Vence hoje ou atrasada"));
  const due = unique(dueSoon).slice(0, 15);
  if (!due.length) blocks.push(textBlock("paragraph", "Nada vencendo."));
  due.forEach((a) => blocks.push(actionLine(a)));

  blocks.push(textBlock("heading_2", "Prioridade alta (P1/P2)"));
  const pri = unique(urgent).slice(0, 15);
  if (!pri.length) blocks.push(textBlock("paragraph", "Nenhuma ação P1/P2 aberta."));
  pri.forEach((a) => blocks.push(actionLine(a)));

  blocks.push(textBlock("heading_2", "Minhas ações das reuniões (últimas 48h)"));
  const fresh = unique(recent).slice(0, 20);
  if (!fresh.length) blocks.push(textBlock("paragraph", "Nenhuma ação nova de reunião."));
  fresh.forEach((a) => blocks.push(actionLine(a)));

  blocks.push(textBlock("heading_2", "Aguardando outros (últimos 7 dias)"));
  const pending = unique(recentWaiting).slice(0, 20);
  if (!pending.length) blocks.push(textBlock("paragraph", "Ninguém te deve nada desta semana."));
  pending.forEach((a) => blocks.push(actionLine(a)));

  blocks.push(textBlock("heading_2", "Últimas reuniões"));
  const latest = Object.entries(state.meetings || {})
    .sort((a, b) => String(b[1].started_at).localeCompare(String(a[1].started_at)))
    .slice(0, 6);
  if (!latest.length) blocks.push(textBlock("paragraph", "Nenhuma reunião sincronizada ainda."));
  for (const [rel, meeting] of latest) {
    blocks.push({ object: "block", type: "bulleted_list_item", bulleted_list_item: { rich_text: [pageMention(meeting.pageId, meeting.title || rel)] } });
  }
  blocks.push(textBlock("paragraph", `${open.length} ações suas abertas e ${waiting.length} aguardando outros — veja a base Atividades.`));
  return blocks;
}

async function syncTodayPage(client, state, root, options = {}) {
  if (!state.todayPage) return { skipped: true };
  const actions = options.actions || listActions({ root, includeInlineTasks: false });
  const date = parisNow(options.now).date;
  const agenda = loadTodayAgenda(root, date);
  const { prep, standupText } = loadDayContext(root, date, agenda, actions);
  const blocks = buildTodayBlocks({ now: options.now, agenda, actions, state, prep, standupText });
  // The timestamp line changes every run; hash the rest so a quiet half hour
  // does not rewrite the page.
  const contentHash = hash(blocks.slice(1));
  if (state.todayHash === contentHash && options.force !== true) return { unchanged: true };
  await replacePageBody(client, state.todayPage, blocks);
  state.todayHash = contentHash;
  return { updated: true };
}

async function runSync(options = {}) {
  const root = options.root || require("./runtime_paths").vaultRoot();
  const stateFile = options.stateFile || defaultStateFile();
  const state = options.state || readState(stateFile);
  const token = options.token !== undefined ? options.token : getNotionToken();
  if (!token) return { ok: false, reason: "missing_token" };
  if (!state.actionsDb || !state.meetingsDb) return { ok: false, reason: "not_set_up" };
  if (state.tokenFingerprint && state.tokenFingerprint !== tokenFingerprint(token)) {
    return { ok: false, reason: "token_changed", hint: "O token mudou: rode `notion_sync.js setup <página>` de novo." };
  }
  const release = options.lock === false ? () => {} : acquireLock(stateFile);
  if (!release) return { ok: false, reason: "already_running" };
  try {
    const client = options.client || createNotionClient(token);
    const saveState = (value) => writeState(value, stateFile);
    await upgradeSchema(client, state, saveState);
    const { skip, ...pulled } = await pullChanges(client, state, root, options);
    saveState(state);
    // Read again: the pull may have closed, dated or created actions.
    const actions = listActions({ root, includeInlineTasks: false });
    const meetings = await syncMeetings(client, state, root, { ...options, saveState });
    saveState(state);
    const actionStats = await syncActions(client, state, root, { ...options, actions, saveState, skip });
    saveState(state);
    const today = await syncTodayPage(client, state, root, { ...options, actions });
    state.lastRunAt = new Date().toISOString();
    state.lastResult = { pulled, meetings, actions: actionStats, today };
    saveState(state);
    const failed = pulled.failed + meetings.failed + actionStats.failed;
    return { ok: failed === 0, pulled, meetings, actions: actionStats, today };
  } finally {
    release();
  }
}

if (require.main === module) {
  const [command = "run", ...args] = process.argv.slice(2);
  const daysArg = args.indexOf("--days");
  const days = daysArg >= 0 ? Number(args[daysArg + 1]) || DEFAULT_DAYS : DEFAULT_DAYS;
  (async () => {
    if (command === "status") {
      const state = readState();
      console.log(JSON.stringify({
        token: Boolean(getNotionToken()),
        set_up: Boolean(state.actionsDb && state.meetingsDb),
        today_page: state.todayPage ? `https://www.notion.so/${state.todayPage.replace(/-/g, "")}` : null,
        meetings: Object.keys(state.meetings || {}).length,
        actions: Object.keys(state.actions || {}).length,
        views: Object.keys(state.views || {}).length,
        views_error: state.viewsError || null,
        last_run_at: state.lastRunAt || null,
        last_result: state.lastResult || null,
      }, null, 2));
      return;
    }
    const token = getNotionToken();
    if (!token) {
      console.error("Token do Notion ausente: salve o Internal Integration Secret em Configurações → Secrets → Notion.");
      process.exitCode = 2;
      return;
    }
    if (command === "setup") {
      const state = readState();
      await setup(createNotionClient(token), args[0], state, { token, save: (value) => writeState(value) });
      writeState(state);
      console.log(JSON.stringify({ ok: true, today_page: `https://www.notion.so/${state.todayPage.replace(/-/g, "")}` }, null, 2));
      return;
    }
    const result = await runSync({ days, token, force: args.includes("--force") });
    console.log(JSON.stringify(result, null, 2));
    if (!result.ok) process.exitCode = 1;
  })().catch((error) => {
    console.error(JSON.stringify({ error: error.message }));
    process.exitCode = 1;
  });
}

module.exports = {
  actionProperties,
  buildTodayBlocks,
  chunkText,
  createNotionClient,
  markdownToBlocks,
  meetingNoteToNotion,
  meetingProperties,
  parseNotionId,
  pullChanges,
  richText,
  runSync,
  setup,
  syncActions,
  syncMeetings,
};

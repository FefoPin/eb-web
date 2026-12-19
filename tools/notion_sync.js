"use strict";

/**
 * Mirror the vault into the user's own Notion, so meetings and actions can be
 * followed from the phone.
 *
 * The vault stays the source of truth (workflows/agente_analise_sistemas.md
 * §2.2): this is a one-way copy. Edits made in Notion are not read back; the
 * next run overwrites the properties it owns.
 *
 * Layout under the page the user shares with the integration:
 *   Hoje      — a page rewritten on every run: today's agenda, urgent actions,
 *               the latest meetings. This is the page the phone shortcut opens.
 *   Ações     — database, one row per action file in 80_Acoes.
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
const { listActions, parseFrontmatter } = require("./actions_manager");

const API_HOST = "api.notion.com";
const NOTION_VERSION = "2022-06-28";
const MIN_REQUEST_GAP_MS = 350; // Notion allows ~3 requests/s per integration
const TEXT_LIMIT = 1900; // Notion's hard limit is 2000 characters per text object
const APPEND_BATCH = 100; // and 100 blocks per append
const DEFAULT_DAYS = 45;
const POSTPROCESS_START = "<!-- even-brain:postprocess:start -->";
const POSTPROCESS_END = "<!-- even-brain:postprocess:end -->";

// Sections of a meeting note that are capture telemetry, not meeting content.
const SKIPPED_SECTIONS = new Set(["diagnostico da captura"]);

const STATUS_LABELS = { open: "Aberta", done: "Feita", ignored: "Ignorada" };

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

  function rawRequest(method, apiPath, body) {
    return new Promise((resolve, reject) => {
      const payload = body ? JSON.stringify(body) : null;
      const req = https.request({
        host: API_HOST,
        path: `/v1${apiPath}`,
        method,
        timeout: 30000,
        headers: {
          Authorization: `Bearer ${token}`,
          "Notion-Version": NOTION_VERSION,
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

  async function request(method, apiPath, body) {
    for (let attempt = 1; ; attempt += 1) {
      const wait = lastRequestAt + MIN_REQUEST_GAP_MS - Date.now();
      if (wait > 0) await sleep(wait);
      lastRequestAt = Date.now();
      try {
        return await (options.transport || rawRequest)(method, apiPath, body);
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

function actionProperties(action, meetingPageId) {
  const m = action.metadata;
  const props = {
    Name: { title: [{ type: "text", text: { content: String(m.title || "").slice(0, TEXT_LIMIT) } }] },
    Status: { select: { name: STATUS_LABELS[m.status] || STATUS_LABELS.open } },
    Prioridade: { select: selectName(m.priority) },
    Projeto: { select: selectName(m.project) },
    "Responsável": plainRich(/^(vazio|""|responsável não mencionado)$/i.test(String(m.owner || "").trim()) ? "" : m.owner),
    Prazo: { date: dateValue(m.due_date || m.due) },
    Origem: { select: selectName(m.source) },
    Tipo: { select: { name: isWaiting(action) ? "Aguardando" : "Minha" } },
    Ticket: plainRich(m.jira_key || ""),
    Criada: { date: dateValue(m.created_at) },
    ID: plainRich(m.id || path.basename(action.file || "", ".md")),
  };
  props["Reunião"] = { relation: meetingPageId ? [{ id: meetingPageId }] : [] };
  return props;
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
      title: [{ type: "text", text: { content: "Ações" } }],
      icon: { type: "emoji", emoji: "✅" },
      properties: {
        Name: { title: {} },
        Status: { select: { options: [
          { name: "Aberta", color: "blue" }, { name: "Feita", color: "green" }, { name: "Ignorada", color: "gray" },
        ] } },
        Prioridade: { select: { options: [
          { name: "P1", color: "red" }, { name: "P2", color: "orange" }, { name: "P3", color: "default" }, { name: "P4", color: "gray" },
        ] } },
        Projeto: { select: {} },
        "Responsável": { rich_text: {} },
        Prazo: { date: {} },
        Origem: { select: {} },
        Tipo: { select: { options: [{ name: "Minha", color: "purple" }, { name: "Aguardando", color: "yellow" }] } },
        Ticket: { rich_text: {} },
        Criada: { date: {} },
        ID: { rich_text: {} },
        "Reunião": { relation: { database_id: state.meetingsDb, single_property: {} } },
      },
    });
    state.actionsDb = db.id;
    save(state);
  }
  if (!state.todayPage) {
    const page = await client.request("POST", "/pages", {
      parent,
      icon: { type: "emoji", emoji: "📌" },
      properties: { title: { title: [{ type: "text", text: { content: "Hoje" } }] } },
    });
    state.todayPage = page.id;
    save(state);
  }
  return state;
}

// ---------------------------------------------------------------------------
// Sync.
// ---------------------------------------------------------------------------

function hash(value) {
  return crypto.createHash("sha1").update(typeof value === "string" ? value : JSON.stringify(value)).digest("hex");
}

async function listChildren(client, blockId) {
  const ids = [];
  let cursor = "";
  do {
    const page = await client.request("GET", `/blocks/${blockId}/children?page_size=100${cursor ? `&start_cursor=${cursor}` : ""}`);
    for (const block of page.results || []) ids.push(block.id);
    cursor = page.has_more ? page.next_cursor : "";
  } while (cursor);
  return ids;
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

async function syncActions(client, state, root, options = {}) {
  const stats = { created: 0, updated: 0, unchanged: 0, failed: 0 };
  const actions = (options.actions || listActions({ root, includeInlineTasks: false }))
    .filter((action) => action.file && String(action.metadata.source || "") !== "vault_task");
  for (const action of actions) {
    const id = String(action.metadata.id || path.basename(action.file, ".md"));
    const known = state.actions[id];
    // Closed actions are only mirrored when Notion already has them, so their
    // status flips there; the closed backlog is not imported.
    if (action.metadata.status !== "open" && !known) continue;
    const meetingRel = String(action.metadata.source_meeting || "").replace(/\\/g, "/");
    const meetingPageId = state.meetings[meetingRel]?.pageId || "";
    const properties = actionProperties(action, meetingPageId);
    const propsHash = hash(properties);
    if (known && known.hash === propsHash) { stats.unchanged += 1; continue; }
    try {
      if (known?.pageId) {
        await client.request("PATCH", `/pages/${known.pageId}`, { properties });
        state.actions[id] = { pageId: known.pageId, hash: propsHash };
        stats.updated += 1;
      } else {
        const page = await client.request("POST", "/pages", { parent: { database_id: state.actionsDb }, properties });
        state.actions[id] = { pageId: page.id, hash: propsHash };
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
    timeZone: "Europe/Paris", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hour12: false,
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
    const { items } = brief.prepareAgenda({ date, agenda, notes, actions });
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
    callout: { icon: { type: "emoji", emoji: "🧠" }, rich_text: richText(`Atualizado ${date} às ${time} (Paris). Cópia do Even Brain; edite no vault.`) },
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
    .filter((a) => String(a.metadata.source) === "meeting");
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
  blocks.push(textBlock("paragraph", `${open.length} ações suas abertas e ${waiting.length} aguardando outros — veja a base Ações.`));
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
    const actions = listActions({ root, includeInlineTasks: false });
    const meetings = await syncMeetings(client, state, root, { ...options, saveState });
    saveState(state);
    const actionStats = await syncActions(client, state, root, { ...options, actions, saveState });
    saveState(state);
    const today = await syncTodayPage(client, state, root, { ...options, actions });
    state.lastRunAt = new Date().toISOString();
    state.lastResult = { meetings, actions: actionStats, today };
    saveState(state);
    const failed = meetings.failed + actionStats.failed;
    return { ok: failed === 0, meetings, actions: actionStats, today };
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
  richText,
  runSync,
  setup,
  syncActions,
  syncMeetings,
};

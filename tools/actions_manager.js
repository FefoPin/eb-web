const fs = require("fs");
const os = require("os");
const path = require("path");
const { createNoteCache } = require("./note_cache");
const crypto = require("crypto");
const { wallClock } = require("./user_timezone");

// Generic on purpose. These seed `99_Config/actions.yaml` on the first run of a
// NEW vault only; an existing vault keeps the list it already wrote. They used
// to be the maintainer's own projects (his employer, products, and a family
// member's name), which a stranger's fresh install then showed in its
// project picker.
const DEFAULT_ACTION_PROJECTS = [
  "Work",
  "Personal",
  "Career",
  "Finance / Taxes",
  "Family",
  "Home / Admin",
  "Health",
  "Travel",
  "Learning",
];

const DEFAULT_PRIORITIES = [
  { id: "P1", label: "P1 - Urgent", todoist: 4 },
  { id: "P2", label: "P2 - High", todoist: 3 },
  { id: "P3", label: "P3 - Normal", todoist: 2 },
  { id: "P4", label: "P4 - Low", todoist: 1 },
];

function vaultPath() {
  return require("./runtime_paths").vaultRoot();
}

function actionsDir(root = vaultPath()) {
  return path.join(root, "80_Acoes");
}

function actionsConfigFile(root = vaultPath()) {
  return path.join(root, "99_Config", "actions.yaml");
}

function slugify(value) {
  return String(value || "")
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 70) || "acao";
}

// yamlValue() escapes backslashes and quotes when writing a quoted scalar, so
// reading has to undo it. It did not, which made every read -> write cycle
// double the backslashes in a title: 1, 2, 4, 8 ... One capture-derived action
// note reached 113 MB of nothing but "\" before this was found.
function unescapeQuotedScalar(value) {
  return value.replace(/\\(["\\])/g, "$1");
}

function parseScalar(value) {
  const trimmed = String(value || "").trim();
  if (trimmed === "true") return true;
  if (trimmed === "false") return false;
  if (trimmed === "null") return null;
  if (trimmed.startsWith("[") && trimmed.endsWith("]")) {
    const inner = trimmed.slice(1, -1);
    // Split on commas that separate items, not on commas inside a quoted item.
    const items = inner.match(/"(?:\\.|[^"\\])*"|[^,]+/g) || [];
    return items
      .map((item) => {
        const value = item.trim();
        return /^"[\s\S]*"$/.test(value)
          ? unescapeQuotedScalar(value.slice(1, -1))
          : value.replace(/^['"]|['"]$/g, "");
      })
      .filter(Boolean);
  }
  const wasQuoted = /^"[\s\S]*"$/.test(trimmed);
  const unquoted = trimmed.replace(/^['"]|['"]$/g, "");
  return wasQuoted ? unescapeQuotedScalar(unquoted) : unquoted;
}

function parseFrontmatter(text) {
  const match = String(text || "").match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n?/);
  if (!match) return { metadata: {}, body: String(text || "") };
  const metadata = {};
  for (const line of match[1].split(/\r?\n/)) {
    const parts = line.match(/^([A-Za-z0-9_-]+):\s*(.*)$/);
    if (parts) metadata[parts[1]] = parseScalar(parts[2]);
  }
  return { metadata, body: String(text || "").slice(match[0].length) };
}

// A frontmatter scalar is a title, a project, a date — never a novel. Capping
// it is a cheap backstop: even if some future round-trip bug reappears, a note
// can no longer grow without bound the way the 113 MB one did.
const MAX_SCALAR_LENGTH = 2000;

function escapeQuotedScalar(value) {
  return String(value).replace(/\\/g, "\\\\").replace(/"/g, '\\"');
}

function yamlValue(value) {
  if (value == null) return "";
  if (Array.isArray(value)) {
    return `[${value.map((item) => `"${escapeQuotedScalar(String(item).slice(0, MAX_SCALAR_LENGTH))}"`).join(", ")}]`;
  }
  if (typeof value === "boolean" || typeof value === "number") return String(value);
  const str = String(value).slice(0, MAX_SCALAR_LENGTH);
  // A value holding a quote or a backslash must be quoted too. It was not, so
  // such a title was written bare and the reader then ate its trailing quote —
  // silent corruption on every save.
  if (!str || /["\\:#\[\]{}\n\r]|^\s|\s$/.test(str)) return `"${escapeQuotedScalar(str)}"`;
  return str;
}

function defaultActionConfig() {
  return {
    projects: DEFAULT_ACTION_PROJECTS.slice(),
    priorities: DEFAULT_PRIORITIES.map((item) => ({ ...item })),
    default_project: "Personal",
    default_priority: "P3",
    todoist_sync_enabled: true,
    todoist_project_mappings: {},
    project_aliases: {
      Pessoal: "Personal",
      Trabalho: "Work",
    },
    retry_policy: {
      max_attempts: 5,
      base_delay_minutes: 5,
      max_delay_minutes: 240,
    },
    // Limits on the bulk resend (brain_sync), not on the sync of a freshly
    // created action. Without it, the first run after an outage pushes the
    // whole backlog — hundreds of stale or machine-extracted actions — at once.
    todoist_bulk_sync: {
      max_age_days: 7,
      excluded_sources: "capture",
    },
    default_filter: "open",
  };
}

function writeDefaultActionConfig(file, config = defaultActionConfig()) {
  const lines = [
    "# Even Brain action configuration",
    "projects:",
    ...config.projects.map((project) => `  - ${yamlValue(project)}`),
    "",
    "priorities:",
    ...config.priorities.flatMap((priority) => [
      `  ${priority.id}:`,
      `    label: ${yamlValue(priority.label)}`,
      `    todoist: ${priority.todoist}`,
    ]),
    "",
    `default_project: ${yamlValue(config.default_project)}`,
    `default_priority: ${yamlValue(config.default_priority)}`,
    `todoist_sync_enabled: ${config.todoist_sync_enabled ? "true" : "false"}`,
    "",
    "todoist_project_mappings:",
    ...Object.entries(config.todoist_project_mappings || {}).map(([project, id]) => `  ${yamlValue(project)}: ${yamlValue(id)}`),
    "",
    "project_aliases:",
    ...Object.entries(config.project_aliases || {}).map(([alias, project]) => `  ${yamlValue(alias)}: ${yamlValue(project)}`),
    "",
    "retry_policy:",
    `  max_attempts: ${config.retry_policy.max_attempts}`,
    `  base_delay_minutes: ${config.retry_policy.base_delay_minutes}`,
    `  max_delay_minutes: ${config.retry_policy.max_delay_minutes}`,
    "",
    "todoist_bulk_sync:",
    `  max_age_days: ${config.todoist_bulk_sync.max_age_days}`,
    `  excluded_sources: ${yamlValue(config.todoist_bulk_sync.excluded_sources)}`,
    "",
    `default_filter: ${yamlValue(config.default_filter)}`,
    "",
  ];
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, lines.join("\n"), "utf8");
}

function parseActionConfigYaml(text) {
  const config = defaultActionConfig();
  const lines = String(text || "").split(/\r?\n/);
  let section = null;
  let currentPriority = null;
  config.projects = [];
  config.priorities = [];
  config.todoist_project_mappings = {};
  config.project_aliases = {};

  for (const raw of lines) {
    const line = raw.replace(/\s+#.*$/, "");
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const top = trimmed.match(/^([A-Za-z0-9_-]+):\s*(.*)$/);
    if (top && !line.startsWith(" ")) {
      section = top[1];
      currentPriority = null;
      const value = parseScalar(top[2]);
      if (section === "default_project") config.default_project = value;
      else if (section === "default_priority") config.default_priority = value;
      else if (section === "todoist_sync_enabled") config.todoist_sync_enabled = value !== false && value !== "false";
      else if (section === "default_filter") config.default_filter = value;
      continue;
    }
    if (section === "projects") {
      const item = trimmed.match(/^-\s*(.+)$/);
      if (item) config.projects.push(parseScalar(item[1]));
      continue;
    }
    if (section === "priorities") {
      const pri = line.match(/^\s{2}([A-Za-z0-9_-]+):\s*$/);
      if (pri) {
        currentPriority = { id: pri[1], label: pri[1], todoist: 1 };
        config.priorities.push(currentPriority);
        continue;
      }
      const attr = line.match(/^\s{4}([A-Za-z0-9_-]+):\s*(.*)$/);
      if (attr && currentPriority) {
        currentPriority[attr[1]] = attr[1] === "todoist" ? Number(attr[2]) : parseScalar(attr[2]);
      }
      continue;
    }
    if (section === "todoist_project_mappings" || section === "project_aliases") {
      const map = line.match(/^\s{2}(.+?):\s*(.*)$/);
      if (map) config[section][parseScalar(map[1])] = parseScalar(map[2]);
      continue;
    }
    if (section === "retry_policy") {
      const attr = line.match(/^\s{2}([A-Za-z0-9_-]+):\s*(.*)$/);
      if (attr) config.retry_policy[attr[1]] = Number(attr[2]);
    }
    if (section === "todoist_bulk_sync") {
      const attr = line.match(/^\s{2}([A-Za-z0-9_-]+):\s*(.*)$/);
      if (attr) config.todoist_bulk_sync[attr[1]] = attr[1] === "max_age_days" ? Number(attr[2]) : parseScalar(attr[2]);
    }
  }

  if (!config.projects.length) config.projects = DEFAULT_ACTION_PROJECTS.slice();
  if (!config.priorities.length) config.priorities = DEFAULT_PRIORITIES.map((item) => ({ ...item }));
  return config;
}

function readActionConfig(options = {}) {
  const root = options.root || vaultPath();
  const file = actionsConfigFile(root);
  if (!fs.existsSync(file)) writeDefaultActionConfig(file);
  try {
    return parseActionConfigYaml(fs.readFileSync(file, "utf8").replace(/^\uFEFF/, ""));
  } catch {
    return defaultActionConfig();
  }
}

function normalizePriority(value, config = defaultActionConfig()) {
  const raw = String(value || config.default_priority || "P3").trim();
  const compact = raw.toUpperCase().replace(/\s+/g, "");
  if (/^P[1-4]$/.test(compact)) return compact;
  const lower = raw.toLowerCase();
  if (["urgent", "highest", "urgente", "p0"].includes(lower)) return "P1";
  if (["high", "alta", "p2", "medium-high", "média alta", "media alta"].includes(lower)) return "P2";
  if (["medium", "normal", "media", "média"].includes(lower)) return "P3";
  if (["low", "baixa"].includes(lower)) return "P4";
  return config.default_priority || "P3";
}

function priorityInfo(value, config = defaultActionConfig()) {
  const id = normalizePriority(value, config);
  return (config.priorities || DEFAULT_PRIORITIES).find((item) => item.id === id)
    || DEFAULT_PRIORITIES.find((item) => item.id === id)
    || DEFAULT_PRIORITIES[2];
}

function normalizeStatus(value) {
  const lower = String(value || "open").toLowerCase().trim();
  if (["done", "completed", "complete", "closed", "fechado", "concluido", "concluído"].includes(lower)) return "done";
  if (["cancelled", "canceled", "cancelado", "ignored", "ignorado"].includes(lower)) return "ignored";
  if (["in_progress", "in progress", "doing", "em andamento", "andamento"].includes(lower)) return "in_progress";
  if (lower === "pending") return "open";
  if (["waiting", "blocked", "bloqueado"].includes(lower)) return "blocked";
  return "open";
}

function normalizeProject(value, config = defaultActionConfig()) {
  const raw = String(value || config.default_project || "Personal").trim();
  const aliases = config.project_aliases || {};
  const direct = aliases[raw];
  if (direct) return direct;
  const normalized = raw.normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase();
  const match = Object.entries(aliases).find(([alias]) => alias.normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase() === normalized);
  return match?.[1] || raw;
}

function normalizeDueDate(value) {
  const raw = String(value || "").trim();
  if (!raw) return "";
  const lower = raw.toLowerCase();
  // The user's day, not UTC's: in Brazil "hoje" at 21:30 is already tomorrow in UTC.
  const today = wallClock(Date.now()).date;
  if (lower === "today" || lower === "hoje") return today;
  if (lower === "tomorrow" || lower === "amanha" || lower === "amanhã") {
    return new Date(Date.parse(`${today}T12:00:00Z`) + 86400000).toISOString().slice(0, 10);
  }
  const dateOnly = raw.match(/^(\d{4}-\d{2}-\d{2})$/);
  if (dateOnly) return dateOnly[1];
  const dateTime = raw.match(/^(\d{4}-\d{2}-\d{2})[T\s](\d{2}:\d{2}(?::\d{2})?)(Z|[+-]\d{2}:?\d{2})?$/);
  if (dateTime) return raw;
  return raw;
}

function normalizeActionMetadata(metadata, config = defaultActionConfig()) {
  const now = new Date().toISOString();
  const title = String(metadata.title || "").trim();
  const due = normalizeDueDate(metadata.due_date || metadata.due || metadata.dueDate || "");
  const priority = normalizePriority(metadata.priority, config);
  return {
    ...metadata,
    id: metadata.id || `act-${now.replace(/[-:.TZ]/g, "").slice(0, 14)}-${crypto.randomBytes(3).toString("hex")}`,
    title,
    type: metadata.type || "action",
    status: normalizeStatus(metadata.status),
    project: normalizeProject(metadata.project, config),
    priority,
    due,
    due_date: due,
    source: metadata.source || "manual",
    source_id: metadata.source_id || metadata.sourceId || "",
    source_meeting: metadata.source_meeting || metadata.sourceMeeting || metadata.sourceMeetingId || metadata.source_meeting_id || "",
    source_meeting_id: metadata.source_meeting_id || metadata.sourceMeetingId || metadata.source_meeting || "",
    meeting_id: metadata.meeting_id || metadata.meetingId || metadata.source_meeting_id || metadata.sourceMeetingId || "",
    source_notion_id: metadata.source_notion_id || metadata.sourceNotionId || "",
    jira_key: metadata.jira_key || metadata.jiraKey || "",
    confluence_page_id: metadata.confluence_page_id || metadata.confluencePageId || "",
    confidence: metadata.confidence === "" || metadata.confidence == null ? null : Number(metadata.confidence),
    todoist_task_id: metadata.todoist_task_id || metadata.todoistTaskId || "",
    todoist_url: metadata.todoist_url || metadata.todoistUrl || "",
    todoist_sync_status: metadata.todoist_sync_status || (metadata.todoist_task_id ? "synced" : "pending"),
    todoist_last_error: metadata.todoist_last_error || "",
    todoist_last_sync_at: metadata.todoist_last_sync_at || "",
    todoist_sync_attempts: Number(metadata.todoist_sync_attempts || 0),
    todoist_next_retry_at: metadata.todoist_next_retry_at || "",
  };
}

function serializeAction(metadata, body) {
  const ordered = [
    "id", "title", "description", "type", "status", "owner", "project", "priority", "due", "due_date",
    "source", "source_meeting", "google_calendar_event_id",
    "source_id", "source_meeting_id", "meeting_id", "source_notion_id", "jira_key", "confluence_page_id", "confidence",
    "todoist_task_id", "todoist_url", "todoist_sync_status", "todoist_last_sync_at",
    "todoist_last_error", "todoist_sync_attempts", "todoist_next_retry_at", "created_at", "updated_at",
    "completed_at", "tags",
  ];
  const keys = [...ordered, ...Object.keys(metadata).filter((key) => !ordered.includes(key)).sort()];
  const lines = ["---"];
  for (const key of keys) {
    if (Object.prototype.hasOwnProperty.call(metadata, key)) {
      lines.push(`${key}: ${yamlValue(metadata[key])}`);
    }
  }
  lines.push("---", "", String(body || "").trim(), "");
  return lines.join("\n");
}

function uniqueFilePath(dir, createdAt, title) {
  const day = createdAt.slice(0, 10);
  const base = `${day}-${slugify(title)}`;
  let candidate = path.join(dir, `${base}.md`);
  let i = 2;
  while (fs.existsSync(candidate)) {
    candidate = path.join(dir, `${base}-${i}.md`);
    i += 1;
  }
  return candidate;
}

function normalizeTags(tags) {
  const base = Array.isArray(tags) ? tags : String(tags || "").split(",");
  return [...new Set(base.map((tag) => String(tag).trim()).filter(Boolean))];
}

function createAction(input, options = {}) {
  const title = String(input.title || input.content || "").trim();
  if (!title) throw new Error("Action title is required");
  const root = options.root || vaultPath();
  const config = readActionConfig({ root });
  const dir = actionsDir(root);
  fs.mkdirSync(dir, { recursive: true });
  const now = input.created_at || new Date().toISOString();
  const id = input.id || `act-${now.replace(/[-:.TZ]/g, "").slice(0, 14)}-${crypto.randomBytes(3).toString("hex")}`;
  const description = String(input.description || input.notes || input.body || "").trim();
  const metadata = normalizeActionMetadata({
    id,
    title,
    description,
    type: "action",
    status: input.status || "open",
    owner: input.owner || "",
    project: normalizeProject(input.project, config),
    priority: input.priority || input.priorityId || config.default_priority || "P3",
    due: input.due || input.dueDate || input.due_date || "",
    source: input.source || "manual",
    source_id: input.source_id || input.sourceId || "",
    source_meeting: input.source_meeting || input.sourceMeeting || "",
    source_meeting_id: input.source_meeting_id || input.sourceMeetingId || input.source_meeting || input.sourceMeeting || "",
    meeting_id: input.meeting_id || input.meetingId || input.source_meeting_id || input.sourceMeetingId || "",
    source_notion_id: input.source_notion_id || input.sourceNotionId || "",
    jira_key: input.jira_key || input.jiraKey || "",
    confluence_page_id: input.confluence_page_id || input.confluencePageId || "",
    confidence: input.confidence == null ? null : Number(input.confidence),
    google_calendar_event_id: input.google_calendar_event_id || input.googleCalendarEventId || "",
    todoist_task_id: input.todoist_task_id || input.todoistTaskId || "",
    todoist_url: input.todoist_url || input.todoistUrl || "",
    todoist_sync_status: input.todoist_sync_status || (input.todoist_task_id || input.todoistTaskId ? "synced" : "pending"),
    created_at: now,
    updated_at: now,
    tags: normalizeTags(["action", ...normalizeTags(input.tags)]),
  }, config);
  const notes = description;
  const body = notes || `# ${title}\n\n- Status: ${metadata.status}`;
  const file = input.file ? path.resolve(root, input.file) : uniqueFilePath(dir, now, title);
  fs.writeFileSync(file, serializeAction(metadata, body), "utf8");
  return { file, relativePath: path.relative(root, file).replace(/\\/g, "/"), metadata, body };
}

function inferRootForFile(file) {
  let current = path.resolve(path.dirname(file));
  while (current && current !== path.dirname(current)) {
    if (fs.existsSync(path.join(current, "99_Config"))) return current;
    current = path.dirname(current);
  }
  return vaultPath();
}

function readActionFile(file, options = {}) {
  const raw = fs.readFileSync(file, "utf8").replace(/^\uFEFF/, "");
  const { metadata, body } = parseFrontmatter(raw);
  const root = options.root || inferRootForFile(file);
  const config = readActionConfig({ root });
  return { file, metadata: normalizeActionMetadata(metadata, config), body };
}

function walkMarkdownFiles(currentDir, files = []) {
  if (!fs.existsSync(currentDir)) return files;
  const entries = fs.readdirSync(currentDir, { withFileTypes: true });
  for (const entry of entries) {
    const full = path.join(currentDir, entry.name);
    if (entry.isDirectory()) {
      const lower = entry.name.toLowerCase();
      if (
        lower === "node_modules" ||
        lower === ".git" ||
        lower === ".obsidian" ||
        lower === "deploy" ||
        lower === "workflows" ||
        lower === "remote-relay" ||
        lower === "ocuclaw-relay" ||
        lower === "meeting-relay" ||
        lower === "meeting-hub-app"
      ) {
        continue;
      }
      walkMarkdownFiles(full, files);
    } else if (entry.isFile() && entry.name.toLowerCase().endsWith(".md")) {
      files.push(full);
    }
  }
  return files;
}

function scanInlineTasks(root = vaultPath()) {
  const allMd = walkMarkdownFiles(root);
  const tasks = [];
  
  for (const file of allMd) {
    if (file.includes(`${path.sep}80_Acoes${path.sep}`)) {
      continue;
    }
    
    let content = "";
    try {
      content = fs.readFileSync(file, "utf8");
    } catch (e) {
      continue;
    }
    
    const { metadata } = parseFrontmatter(content);
    const projectName = metadata.project || path.basename(path.dirname(file));

    const lines = content.split(/\r?\n/);
    lines.forEach((line, idx) => {
      const isTask = line.trim().startsWith("- [ ]") || line.trim().startsWith("- [x]");
      if (!isTask) return;
      
      const isAction = line.includes("#action") || metadata.type === "action";
      if (!isAction) return;

      const checked = line.trim().startsWith("- [x]");
      const status = checked ? "done" : "open";
      
      const dueMatch = line.match(/📅\s*(\d{4}-\d{2}-\d{2})/);
      const due = dueMatch ? dueMatch[1] : "";
      
      let priority = "P3";
      if (line.includes("🔺")) priority = "high";
      if (line.includes("⏳")) priority = "medium";
      if (line.includes("🔽")) priority = "low";

      priority = normalizePriority(priority);

      let title = line.replace(/^-\s*\[[ x]\]\s*/i, "")
                      .replace(/#action/g, "")
                      .replace(/📅\s*\d{4}-\d{2}-\d{2}/g, "")
                      .replace(/[🔺⏳🔽]/g, "")
                      .trim();

      const fileId = path.relative(root, file).replace(/\\/g, "/");
      const hash = crypto.createHash("sha1").update(`${fileId}:${idx}:${line}`).digest("hex").slice(0, 10);
      const id = `task-${hash}`;

      tasks.push({
        file,
        relativePath: fileId,
        metadata: {
          id,
          title,
          type: "action",
          status,
          owner: metadata.owner || "",
          project: projectName,
          priority,
          due,
          due_date: due,
          source: "vault_task",
          line_number: idx + 1,
          todoist_task_id: "",
          todoist_sync_status: "unsupported",
          created_at: metadata.created_at || new Date(fs.statSync(file).mtime).toISOString(),
        },
        body: `Localizado em: ${fileId}:${idx + 1}`
      });
    });
  }
  
  return tasks;
}

function walkActions(root = vaultPath()) {
  const dir = actionsDir(root);
  if (!fs.existsSync(dir)) return [];
  const files = [];
  function walk(current) {
    for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
      const full = path.join(current, entry.name);
      if (entry.isDirectory()) walk(full);
      // README.md documents the folder; it is not an action, and treating it as
      // one made it show up in the action list and fail Todoist sync forever.
      else if (entry.isFile() && entry.name.toLowerCase().endsWith(".md") && entry.name.toLowerCase() !== "readme.md") files.push(full);
    }
  }
  walk(dir);
  return files;
}

function actionSortScore(action) {
  const status = normalizeStatus(action.metadata.status);
  const due = action.metadata.due_date || action.metadata.due || "";
  const dueTime = due && /^\d{4}-\d{2}-\d{2}/.test(due) ? new Date(`${due.slice(0, 10)}T23:59:59`).getTime() : Infinity;
  const overdue = Number.isFinite(dueTime) && dueTime < Date.now();
  const priorityRank = { P1: 0, P2: 1, P3: 2, P4: 3 }[normalizePriority(action.metadata.priority)] ?? 2;
  const created = new Date(action.metadata.created_at || 0).getTime() || 0;
  if (status === "done" || status === "cancelled") return [1, dueTime, priorityRank, -created];
  return [0, overdue ? 0 : 1, priorityRank, dueTime, -created];
}

function compareActions(a, b) {
  const left = actionSortScore(a);
  const right = actionSortScore(b);
  for (let i = 0; i < Math.max(left.length, right.length); i += 1) {
    if (left[i] < right[i]) return -1;
    if (left[i] > right[i]) return 1;
  }
  return 0;
}

function actionToApi(action) {
  const metadata = action.metadata || action;
  return {
    id: metadata.id || "",
    file: action.file || metadata.file || "",
    relativePath: action.relativePath || metadata.relativePath || "",
    title: metadata.title || "",
    description: metadata.description || action.body || "",
    project: metadata.project || "",
    priority: metadata.priority || "P3",
    dueDate: metadata.due_date || metadata.due || metadata.dueDate || "",
    owner: metadata.owner || "",
    status: normalizeStatus(metadata.status),
    source: metadata.source || "manual",
    sourceId: metadata.source_id || metadata.sourceId || "",
    meetingId: metadata.meeting_id || metadata.meetingId || metadata.source_meeting_id || metadata.source_meeting || "",
    jiraKey: metadata.jira_key || metadata.jiraKey || "",
    todoistTaskId: metadata.todoist_task_id || metadata.todoistTaskId || "",
    todoistUrl: metadata.todoist_url || metadata.todoistUrl || "",
    todoistSyncStatus: metadata.todoist_sync_status || metadata.todoistSyncStatus || "pending",
    confluencePageId: metadata.confluence_page_id || metadata.confluencePageId || "",
    confidence: metadata.confidence == null ? null : Number(metadata.confidence),
    createdAt: metadata.created_at || metadata.createdAt || "",
    updatedAt: metadata.updated_at || metadata.updatedAt || metadata.created_at || metadata.createdAt || "",
    completedAt: metadata.completed_at || metadata.completedAt || "",
  };
}

function summarizeActions(actions, now = new Date()) {
  const today = now.toISOString().slice(0, 10);
  const rows = actions.map(actionToApi);
  const active = rows.filter((row) => !["done", "ignored"].includes(row.status));
  return {
    open: active.length,
    dueToday: active.filter((row) => String(row.dueDate).slice(0, 10) === today).length,
    overdue: active.filter((row) => /^\d{4}-\d{2}-\d{2}/.test(row.dueDate) && row.dueDate.slice(0, 10) < today).length,
    blocked: active.filter((row) => row.status === "blocked").length,
    inProgress: active.filter((row) => row.status === "in_progress").length,
    pendingTodoistSync: active.filter((row) => !row.todoistTaskId && row.todoistSyncStatus === "pending").length,
    qaPendingApproval: 0,
  };
}

// A closed note reopened by hand shows up within minutes; open ones, and any
// change made by this process, at once.
const parsedActions = createNoteCache({
  parse: (text, config) => {
    const { metadata, body } = parseFrontmatter(text);
    return { metadata: normalizeActionMetadata(metadata, config), body };
  },
  alwaysCheck: (action) => !["done", "ignored"].includes(action.metadata.status),
});

function listActions(options = {}) {
  const root = options.root || vaultPath();
  const files = walkActions(root);
  const config = readActionConfig({ root });
  // The day is part of the key because "due: tomorrow" is read relative to it.
  const configKey = `${new Date().toDateString()}|${JSON.stringify(config)}`;
  const present = new Set(files);
  const folder = actionsDir(root) + path.sep;
  for (const file of parsedActions.files()) if (file.startsWith(folder) && !present.has(file)) parsedActions.forget(file);
  const fileActions = files
    .map((file) => {
      const { metadata, body } = parsedActions.get(file, configKey, config);
      // A copy, so a caller changing what it got cannot change the next answer.
      return { file, metadata: structuredClone(metadata), body };
    })
    .filter((action) => (action.metadata.type === "action" || action.file.includes(`${path.sep}80_Acoes${path.sep}`))
      && path.basename(action.file).toLowerCase() !== "readme.md"
      && String(action.metadata.title || "").trim());
  
  const inlineTasks = options.includeInlineTasks === false ? [] : scanInlineTasks(root);
  const merged = [...fileActions, ...inlineTasks];
  
  return merged
    .filter((action) => !options.status || action.metadata.status === options.status)
    .sort(compareActions);
}

function updateAction(file, patch, options = {}) {
  const root = options.root || vaultPath();
  const config = readActionConfig({ root });
  const absolute = path.isAbsolute(file) ? file : path.join(root, file);
  const current = readActionFile(absolute, { root });
  const normalizedPatch = {
    ...patch,
    due: patch.dueDate || patch.due_date || patch.due,
    due_date: patch.dueDate || patch.due_date || patch.due,
    source_meeting_id: patch.sourceMeetingId || patch.source_meeting_id,
    meeting_id: patch.meetingId || patch.meeting_id,
    source_notion_id: patch.sourceNotionId || patch.source_notion_id,
    source_id: patch.sourceId || patch.source_id,
    jira_key: patch.jiraKey || patch.jira_key,
    confluence_page_id: patch.confluencePageId || patch.confluence_page_id,
    todoist_task_id: patch.todoistTaskId || patch.todoist_task_id,
    todoist_url: patch.todoistUrl || patch.todoist_url,
  };
  Object.keys(normalizedPatch).forEach((key) => normalizedPatch[key] === undefined && delete normalizedPatch[key]);
  const metadata = normalizeActionMetadata({
    ...current.metadata,
    ...normalizedPatch,
    updated_at: normalizedPatch.updated_at || new Date().toISOString(),
  }, config);
  if (normalizedPatch.tags) metadata.tags = normalizeTags(normalizedPatch.tags);
  const body = Object.prototype.hasOwnProperty.call(patch, "description")
    ? String(patch.description || "").trim()
    : current.body;
  fs.writeFileSync(absolute, serializeAction(metadata, body), "utf8");
  parsedActions.forget(path.normalize(absolute));
  return { file: absolute, relativePath: path.relative(root, absolute).replace(/\\/g, "/"), metadata, body };
}

function completeAction(fileOrId, options = {}) {
  const root = options.root || vaultPath();
  
  if (String(fileOrId).startsWith("task-")) {
    const all = listActions(options);
    const matched = all.find((a) => a.metadata.id === fileOrId);
    if (!matched) throw new Error(`Task with id ${fileOrId} not found`);
    
    const absolutePath = matched.file;
    const lineNum = matched.metadata.line_number;
    
    const content = fs.readFileSync(absolutePath, "utf8");
    const lines = content.split(/\r?\n/);
    
    if (lineNum <= lines.length) {
      const originalLine = lines[lineNum - 1];
      if (originalLine.trim().startsWith("- [ ]")) {
        lines[lineNum - 1] = originalLine.replace("- [ ]", "- [x]");
        fs.writeFileSync(absolutePath, lines.join("\n"), "utf8");
        matched.metadata.status = "done";
        return matched;
      }
    }
    return matched;
  }
  if (String(fileOrId).startsWith("act-")) {
    const matched = listActions({ ...options, root, status: null, includeInlineTasks: false })
      .find((a) => a.metadata.id === fileOrId);
    if (!matched) throw new Error(`Action with id ${fileOrId} not found`);
    return updateAction(matched.file, {
      status: "done",
      completed_at: options.completed_at || new Date().toISOString(),
    }, { ...options, root });
  }
  
  const absolute = path.isAbsolute(fileOrId) ? fileOrId : path.resolve(root, fileOrId);
  return updateAction(absolute, {
    status: "done",
    completed_at: options.completed_at || new Date().toISOString(),
  }, options);
}

function findActionById(id, options = {}) {
  if (!id) return null;
  return listActions({ ...options, status: null, includeInlineTasks: false })
    .find((action) => String(action.metadata.id || "") === String(id)) || null;
}

function findActionByTodoistId(todoistTaskId, options = {}) {
  if (!todoistTaskId) return null;
  return listActions(options).find((action) => String(action.metadata.todoist_task_id || "") === String(todoistTaskId)) || null;
}

function runCli(argv) {
  const [command, ...args] = argv.slice(2);
  if (command === "add") {
    const title = args.join(" ");
    const action = createAction({ title, source: "cli" });
    console.log(JSON.stringify(action, null, 2));
    return;
  }
  if (command === "list") {
    const status = args.includes("--all") ? null : "open";
    const actions = listActions({ status }).map((action) => ({
      file: action.file,
      title: action.metadata.title,
      status: action.metadata.status,
      todoist_task_id: action.metadata.todoist_task_id || "",
    }));
    console.log(JSON.stringify(actions, null, 2));
    return;
  }
  console.error("Usage: actions_manager.js add <title>|list [--all]");
  process.exitCode = 2;
}

if (require.main === module) runCli(process.argv);

module.exports = {
  actionToApi,
  actionsDir,
  actionsConfigFile,
  completeAction,
  createAction,
  defaultActionConfig,
  parseActionConfigYaml,
  findActionById,
  findActionByTodoistId,
  inferRootForFile,
  listActions,
  normalizeActionMetadata,
  normalizeDueDate,
  normalizePriority,
  normalizeProject,
  normalizeStatus,
  parseFrontmatter,
  yamlValue,
  priorityInfo,
  readActionConfig,
  readActionFile,
  serializeAction,
  slugify,
  summarizeActions,
  updateAction,
  vaultPath,
};

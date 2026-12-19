const fs = require("fs");
const path = require("path");
const https = require("https");
const { getDefaultConfigService } = require("./config/config_service");
const {
  createAction,
  findActionById,
  listActions,
  normalizePriority,
  priorityInfo,
  readActionConfig,
  readActionFile,
  updateAction,
} = require("./actions_manager");

const API_HOST = "api.todoist.com";
const API_BASE = "/api/v1";
const DEFAULT_TIMEOUT_MS = 20000;
const DEFAULT_AUTO_REFRESH_MS = 5 * 60 * 1000;
let todoistRefreshInFlight = null;

function repoRoot() {
  return require("./runtime_paths").vaultRoot();
}

function configDir(root = repoRoot()) {
  return path.join(root, "99_Config");
}

function cacheFile(root = repoRoot()) {
  return path.join(configDir(root), "todoist-cache.json");
}

function readJson(file, fallback = null) {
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

function classifyTodoistError(error) {
  if (!error) return "unknown";
  if (error.code === "TODOIST_MISSING_TOKEN") return "configuration_missing";
  if (error.statusCode === 401) return "authentication_expired";
  if (error.statusCode === 403) return "permission_denied";
  if (error.statusCode === 404) return "not_found";
  if (error.statusCode === 429) return "rate_limited";
  if (error.statusCode >= 500) return "api_unavailable";
  if (/timeout/i.test(String(error.message || ""))) return "api_unavailable";
  if (/ENOTFOUND|ECONN|EAI_AGAIN/i.test(String(error.message || ""))) return "api_unavailable";
  return "error";
}

function safeTodoistError(error) {
  const state = classifyTodoistError(error);
  return {
    state,
    statusCode: error?.statusCode || null,
    code: error?.code || null,
    message: state === "authentication_expired"
      ? "Todoist authentication expired or token invalid"
      : (state === "configuration_missing"
        ? "Todoist token not configured"
        : String(error?.message || "Todoist request failed").replace(/Bearer\s+[A-Za-z0-9._-]+/g, "Bearer [redacted]").slice(0, 500)),
  };
}

function getTodoistToken() {
  try { return getDefaultConfigService().getSecret("integrations.todoist.api_token"); }
  catch { return null; }
}

function effectiveToken(options = {}) {
  return Object.prototype.hasOwnProperty.call(options, "token") ? options.token : getTodoistToken();
}

function todoistRequest(method, apiPath, body, options = {}) {
  const token = effectiveToken(options);
  if (!token) {
    const error = new Error("Todoist token not configured");
    error.code = "TODOIST_MISSING_TOKEN";
    throw error;
  }
  const payload = body == null ? null : (options.form
    ? new URLSearchParams(Object.entries(body).map(([key, value]) => [key, String(value)])).toString()
    : JSON.stringify(body));
  return new Promise((resolve, reject) => {
    const req = https.request({
      hostname: API_HOST,
      port: 443,
      path: `${API_BASE}${apiPath}`,
      method,
      headers: {
        "Authorization": `Bearer ${token}`,
        "User-Agent": "Even-Brain/1.0",
        ...(payload ? {
          "Content-Type": options.form ? "application/x-www-form-urlencoded" : "application/json",
          "Content-Length": Buffer.byteLength(payload),
        } : {}),
      },
      timeout: options.timeoutMs || DEFAULT_TIMEOUT_MS,
    }, (res) => {
      let data = "";
      res.on("data", (chunk) => { data += chunk; });
      res.on("end", () => {
        if (res.statusCode >= 200 && res.statusCode < 300) {
          if (!data.trim() || data.trim() === "null") return resolve(null);
          try { return resolve(JSON.parse(data)); } catch (e) { return reject(e); }
        }
        const err = new Error(`Todoist HTTP ${res.statusCode}: ${data}`);
        err.statusCode = res.statusCode;
        err.responseBody = data;
        try {
          err.responseJson = data.trim() ? JSON.parse(data) : null;
          err.todoistErrorTag = err.responseJson?.error_tag || null;
          err.retryAfter = err.responseJson?.error_extra?.retry_after || Number(res.headers["retry-after"] || 0) || null;
        } catch {}
        reject(err);
      });
    });
    req.on("error", reject);
    req.on("timeout", () => {
      req.destroy(new Error("Todoist request timeout"));
    });
    if (payload) req.write(payload);
    req.end();
  });
}

function mergeTodoistSyncItems(previousTasks = [], changedItems = [], fullSync = false) {
  const byId = new Map((fullSync ? [] : previousTasks).map((item) => [String(item.id), item]));
  for (const item of changedItems || []) {
    const id = String(item?.id || "");
    if (!id) continue;
    if (item.is_deleted === true || item.checked === true) byId.delete(id);
    else byId.set(id, { ...(byId.get(id) || {}), ...item });
  }
  return [...byId.values()];
}

function todoistTaskDueDate(task) {
  return String(task?.due?.date || task?.due_date || task?.deadline?.date || "").slice(0, 10);
}

async function syncTodoistItems(syncToken = "*", options = {}) {
  return todoistRequest("POST", "/sync", {
    sync_token: syncToken || "*",
    resource_types: JSON.stringify(["items"]),
  }, { ...options, form: true });
}

function priorityToTodoist(priority, options = {}) {
  const config = readActionConfig(options);
  return Number(priorityInfo(normalizePriority(priority, config), config).todoist || 2);
}

function labelsForAction(action) {
  const tags = Array.isArray(action.metadata.tags) ? action.metadata.tags : [];
  return [...new Set(["g2", "vault", ...tags].map((tag) => String(tag).trim()).filter(Boolean))];
}

function actionMarker(action) {
  const id = action.metadata.id || path.basename(action.file || "", ".md");
  return `Even Brain Action ID: ${id}`;
}

// Due dates on meeting-derived actions are free text an LLM pulled out of a
// transcript: "segunda-feira", "A partir de sexta-feira", "Q4", "vazio". Passing
// those straight through as due_string made Todoist answer HTTP 400 "Invalid
// date format" forever, and the retry loop re-sent the same bad input.
// Resolve what we can to a real date here, and send no due for the rest.
const WEEKDAY_WORDS = new Map([
  ["domingo", 0], ["sunday", 0],
  ["segunda", 1], ["segunda-feira", 1], ["monday", 1],
  ["terca", 2], ["terça", 2], ["terca-feira", 2], ["terça-feira", 2], ["tuesday", 2],
  ["quarta", 3], ["quarta-feira", 3], ["wednesday", 3],
  ["quinta", 4], ["quinta-feira", 4], ["thursday", 4],
  ["sexta", 5], ["sexta-feira", 5], ["friday", 5],
  ["sabado", 6], ["sábado", 6], ["saturday", 6],
]);

// Words that mean "no date" despite being non-empty.
const EMPTY_DUE_WORDS = new Set(["vazio", "empty", "none", "nenhum", "n/a", "na", "-", "sem data", "null", "undefined"]);

function isoDate(date) {
  const pad = (n) => String(n).padStart(2, "0");
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

/**
 * Resolve a due value to an ISO date Todoist accepts, or null when the text is
 * not a date at all. Deliberately conservative: a wrong date is worse than none.
 */
function normalizeDue(due, now = new Date()) {
  const raw = String(due == null ? "" : due).trim();
  if (!raw) return { kind: "empty" };
  if (/^\d{4}-\d{2}-\d{2}$/.test(raw)) return { kind: "date", date: raw };
  if (/^\d{4}-\d{2}-\d{2}[T\s]\d{2}:\d{2}/.test(raw)) return { kind: "datetime", datetime: raw.replace(" ", "T") };

  const value = raw.toLowerCase().replace(/\s+/g, " ").trim();
  if (EMPTY_DUE_WORDS.has(value)) return { kind: "empty" };

  if (/^(hoje|today)$/.test(value)) return { kind: "date", date: isoDate(now) };
  if (/^(amanh[ãa]|tomorrow)$/.test(value)) {
    const next = new Date(now);
    next.setDate(next.getDate() + 1);
    return { kind: "date", date: isoDate(next) };
  }
  if (/^(pr[óo]xima semana|semana que vem|next week)$/.test(value)) {
    const next = new Date(now);
    next.setDate(next.getDate() + 7);
    return { kind: "date", date: isoDate(next) };
  }

  // A bare weekday, optionally prefixed ("próxima segunda", "next friday").
  const weekdayMatch = value.match(/^(?:pr[óo]xim[ao]\s+|next\s+|na\s+|no\s+)?([a-zà-ú-]+)$/);
  const weekday = weekdayMatch ? WEEKDAY_WORDS.get(weekdayMatch[1]) : undefined;
  if (weekday !== undefined) {
    const next = new Date(now);
    const delta = ((weekday - next.getDay()) + 7) % 7 || 7; // always the next one
    next.setDate(next.getDate() + delta);
    return { kind: "date", date: isoDate(next) };
  }

  // "Q4", "A partir de sexta-feira", "quando o cliente responder" — not a date.
  return { kind: "unschedulable", text: raw };
}

function duePayload(due, now = new Date()) {
  const resolved = normalizeDue(due, now);
  if (resolved.kind === "date") return { due_date: resolved.date };
  if (resolved.kind === "datetime") return { due_datetime: resolved.datetime };
  // Both empty and unschedulable clear the due rather than send text Todoist
  // will reject. The original wording stays in the action note either way.
  return { due_string: null, due_date: null, due_datetime: null };
}

function resolveTodoistProjectId(project, options = {}) {
  const config = readActionConfig(options);
  const mappings = config.todoist_project_mappings || {};
  return mappings[project] || mappings[String(project || "").trim()] || "";
}

function actionToTodoistPayload(action, options = {}) {
  const rel = action.relativePath || action.file;
  const description = [
    actionMarker(action),
    "",
    action.body && action.body.trim() ? action.body.trim().slice(0, 3000) : "",
    "",
    `Vault: ${rel}`,
    action.metadata.source_meeting ? `Meeting: ${action.metadata.source_meeting}` : "",
    action.metadata.google_calendar_event_id ? `Google Calendar event: ${action.metadata.google_calendar_event_id}` : "",
  ].filter(Boolean).join("\n");

  const payload = {
    content: action.metadata.title,
    description,
    labels: labelsForAction(action),
    priority: priorityToTodoist(action.metadata.priority, options),
    ...duePayload(action.metadata.due_date || action.metadata.due),
  };
  const projectId = action.metadata.todoist_project_id || resolveTodoistProjectId(action.metadata.project, options);
  if (projectId) payload.project_id = projectId;
  return payload;
}

function todoistTaskMatchesAction(task, action) {
  const marker = actionMarker(action);
  return String(task.description || "").includes(marker)
    || (String(task.content || "") === String(action.metadata.title || "") && String(task.description || "").includes(action.metadata.id || ""));
}

async function findExistingTodoistTaskForAction(action, options = {}) {
  const cached = readTodoistCache(options);
  const cachedMatch = [...(cached.tasks || []), ...(cached.today || [])].find((task) => todoistTaskMatchesAction(task, action));
  if (cachedMatch) return cachedMatch;
  if (!effectiveToken(options)) return null;
  const live = await listTodoistTasks(null, options).catch(() => null);
  return (live?.tasks || []).find((task) => todoistTaskMatchesAction(task, action)) || null;
}

function retryState(error, action, options = {}) {
  const config = readActionConfig(options);
  const retry = config.retry_policy || {};
  const attempts = Number(action.metadata.todoist_sync_attempts || 0) + 1;
  const base = Number(retry.base_delay_minutes || 5);
  const max = Number(retry.max_delay_minutes || 240);
  const delayMinutes = Math.min(max, base * Math.max(1, 2 ** Math.min(attempts - 1, 6)));
  const next = new Date(Date.now() + delayMinutes * 60000).toISOString();
  const safe = safeTodoistError(error);
  return {
    todoist_sync_status: safe.state === "configuration_missing" ? "pending" : "error",
    todoist_last_error: safe.message,
    todoist_sync_attempts: attempts,
    todoist_next_retry_at: next,
  };
}

function shouldSkipTodoistRetry(action) {
  const next = action.metadata.todoist_next_retry_at;
  if (!next) return false;
  const when = new Date(next).getTime();
  return Number.isFinite(when) && when > Date.now();
}

function markTodoistSync(action, patch, options = {}) {
  if (!action.file || String(action.metadata.source || "") === "vault_task") return action;
  return updateAction(action.file, patch, options);
}

async function createTodoistTaskForAction(actionOrFile, options = {}) {
  const action = typeof actionOrFile === "string" ? readActionFile(actionOrFile, options) : actionOrFile;
  if (!effectiveToken(options)) {
    return { synced: false, reason: "missing_token", action };
  }
  const existing = await findExistingTodoistTaskForAction(action, options);
  if (existing?.id) return { synced: true, deduped: true, task: existing, action };
  const created = await todoistRequest("POST", "/tasks", actionToTodoistPayload(action, options), options);
  return { synced: true, task: created, action };
}

async function syncActionFileToTodoist(file, options = {}) {
  const action = readActionFile(file, options);
  if (String(action.metadata.status || "open") === "done") {
    if (action.metadata.todoist_task_id) {
      try {
        await closeTodoistTask(action.metadata.todoist_task_id, options);
        const updated = markTodoistSync(action, {
          todoist_sync_status: "synced",
          todoist_last_sync_at: new Date().toISOString(),
          todoist_last_error: "",
          todoist_sync_attempts: 0,
          todoist_next_retry_at: "",
        }, options);
        return { synced: true, completed: true, action: updated };
      } catch (error) {
        if (error.statusCode === 404) {
          const updated = markTodoistSync(action, {
            todoist_sync_status: "not_found",
            todoist_last_error: safeTodoistError(error).message,
          }, options);
          return { synced: false, reason: "not_found", action: updated };
        }
        const updated = markTodoistSync(action, retryState(error, action, options), options);
        return { synced: false, reason: "error", error: safeTodoistError(error).message, action: updated };
      }
    }
    return { synced: false, reason: "already_done", action };
  }

  if (!effectiveToken(options)) {
    const updated = markTodoistSync(action, {
      todoist_sync_status: "pending",
      todoist_last_error: "Todoist token not configured",
    }, options);
    return { synced: false, reason: "missing_token", action: updated };
  }

  if (shouldSkipTodoistRetry(action) && !options.force) {
    return { synced: false, reason: "backoff", action };
  }

  if (action.metadata.todoist_task_id) {
    if (String(action.metadata.todoist_task_id).startsWith("tmp-")) {
      const updated = markTodoistSync(action, {
        todoist_sync_status: "pending",
        todoist_last_error: "Todoist temporary task id has not synced yet",
      }, options);
      return { synced: false, reason: "temporary_task_id", action: updated };
    }
    try {
      const task = await todoistRequest("POST", `/tasks/${encodeURIComponent(action.metadata.todoist_task_id)}`, actionToTodoistPayload(action, options), options);
      const updated = markTodoistSync(action, {
        todoist_sync_status: "synced",
        todoist_last_sync_at: new Date().toISOString(),
        todoist_last_error: "",
        todoist_sync_attempts: 0,
        todoist_next_retry_at: "",
        todoist_url: task?.url || action.metadata.todoist_url || "",
      }, options);
      return { synced: true, updated: true, task, action: updated };
    } catch (error) {
      if (error.statusCode === 404) {
        const updated = markTodoistSync(action, {
          todoist_sync_status: "not_found",
          todoist_last_error: safeTodoistError(error).message,
        }, options);
        return { synced: false, reason: "not_found", action: updated };
      }
      const updated = markTodoistSync(action, retryState(error, action, options), options);
      return { synced: false, reason: "error", error: safeTodoistError(error).message, action: updated };
    }
  }

  try {
    const result = await createTodoistTaskForAction(action, options);
    if (result.task?.id) {
      const updated = updateAction(file, {
        todoist_task_id: result.task.id,
        todoist_url: result.task.url || `https://todoist.com/showTask?id=${result.task.id}`,
        todoist_sync_status: "synced",
        todoist_last_sync_at: new Date().toISOString(),
        todoist_last_error: "",
        todoist_sync_attempts: 0,
        todoist_next_retry_at: "",
      }, options);
      return { ...result, action: updated };
    }
    return result;
  } catch (error) {
    const updated = markTodoistSync(action, retryState(error, action, options), options);
    return { synced: false, reason: "error", error: safeTodoistError(error).message, action: updated };
  }
}

// Whether the bulk resend may push this never-synced action. Actions already
// in Todoist always pass, so edits and completions keep flowing; only the
// backlog that never made it is held back. Nothing is written to the skipped
// files: they stay exactly as they are, and raising max_age_days releases them.
function bulkSyncSkipReason(action, config, now = Date.now()) {
  if (action.metadata.todoist_task_id) return "";
  // Someone else's commitment from a meeting: tracked in the vault, not a task
  // in the user's own Todoist.
  const tags = Array.isArray(action.metadata.tags) ? action.metadata.tags : String(action.metadata.tags || "").split(",");
  if (tags.map((tag) => String(tag).trim().toLowerCase()).includes("aguardando")) return "waiting_on_others";
  const policy = config.todoist_bulk_sync || {};
  const excluded = String(policy.excluded_sources || "")
    .split(",").map((item) => item.trim().toLowerCase()).filter(Boolean);
  if (excluded.includes(String(action.metadata.source || "").toLowerCase())) return "excluded_source";
  const maxAgeDays = Number(policy.max_age_days);
  if (Number.isFinite(maxAgeDays) && maxAgeDays > 0) {
    let created = new Date(action.metadata.created_at || "").getTime();
    // Older formats have no created_at; the file's age is the next best proof.
    if (!Number.isFinite(created) && action.file) {
      try { created = fs.statSync(action.file).mtimeMs; } catch { /* unreadable: treat as old */ }
    }
    if (!Number.isFinite(created) || now - created > maxAgeDays * 86400000) return "backlog_too_old";
  }
  return "";
}

/**
 * Todoist is where the user ticks tasks off; the vault never heard about it, so
 * the daily and weekly drafts reported "0 concluídas" while 16 were done. An
 * open action whose task is no longer among Todoist's active tasks was closed
 * there, and becomes done here.
 *
 * Only from a fresh, successful cache, and only for links older than that
 * cache: a task created after the last read is absent from it without being
 * closed.
 */
function reconcileCompletedFromTodoist(options = {}) {
  const root = options.root || repoRoot();
  const cache = options.cache || readJson(cacheFile(root), null);
  if (!cache?.ok || cache.stale || !Array.isArray(cache.tasks) || !cache.last_successful_sync_at) {
    return { reconciled: [], skipped: "cache_not_fresh" };
  }
  const cacheTime = Date.parse(cache.last_successful_sync_at);
  const active = new Set(cache.tasks.map((task) => String(task.id)));
  const reconciled = [];
  // The very first pass finds tasks closed weeks ago; stamping them with today
  // would put a backlog of old work into today's daily draft. Their real date
  // is unknown, so the first pass leaves completed_at empty. After that, a
  // closure is seen within one Brain Sync interval and its date is right.
  const markerFile = path.join(configDir(root), "todoist-reconcile.json");
  const firstPass = !readJson(markerFile, null)?.last_run_at;
  for (const action of listActions({ root, includeInlineTasks: false })) {
    const m = action.metadata;
    const taskId = String(m.todoist_task_id || "");
    if (!taskId || taskId.startsWith("tmp-") || active.has(taskId)) continue;
    if (!["open", "in_progress", "blocked"].includes(String(m.status || "open"))) continue;
    const linkedAt = Date.parse(m.todoist_last_sync_at || m.created_at || "");
    if (!Number.isFinite(linkedAt) || linkedAt >= cacheTime) continue;
    if (options.write !== false) {
      updateAction(action.file, {
        status: "done",
        completed_at: firstPass ? "" : cache.last_successful_sync_at,
        todoist_sync_status: "completed_in_todoist",
      }, { root });
    }
    reconciled.push({ file: action.file, title: m.title, todoist_task_id: taskId });
  }
  if (options.write !== false) writeJsonAtomic(markerFile, { last_run_at: cache.last_successful_sync_at });
  return { reconciled, firstPass };
}

async function syncOpenActionsToTodoist(options = {}) {
  const actions = listActions({ ...options, status: "open" });
  const config = readActionConfig(options);
  const results = [];
  for (const action of actions) {
    // vault_task actions are synthesized in-memory from inline #action checkboxes
    // in vault notes — they have no dedicated 80_Acoes/ file, so we cannot safely
    // write todoist_task_id back without corrupting the source note.
    if (action.metadata.source === "vault_task") {
      results.push({ synced: false, reason: "vault_task_not_supported", action });
      continue;
    }
    const skip = bulkSyncSkipReason(action, config);
    if (skip) {
      results.push({ synced: false, reason: skip, action });
      continue;
    }
    results.push(await syncActionFileToTodoist(action.file, options).catch((error) => ({
      synced: false,
      reason: error.code || "error",
      error: error.message,
      action,
    })));
  }
  return results;
}

async function listTodoistTasks(filter = null, options = {}) {
  if (!effectiveToken(options)) return { synced: false, reason: "missing_token", tasks: [] };
  if (filter) {
    const response = await todoistRequest("GET", `/tasks/filter?query=${encodeURIComponent(filter)}&limit=100`, null, options);
    return { synced: true, tasks: response?.results || [], next_cursor: response?.next_cursor || null };
  }
  const response = await todoistRequest("GET", "/tasks?limit=100", null, options);
  return { synced: true, tasks: response?.results || [], next_cursor: response?.next_cursor || null };
}

async function closeTodoistTask(taskId, options = {}) {
  if (!taskId) throw new Error("Todoist task id is required");
  if (String(taskId).startsWith("tmp-")) {
    const error = new Error("Todoist temporary task id has not synced yet");
    error.code = "TODOIST_TEMPORARY_ID";
    throw error;
  }
  return todoistRequest("POST", `/tasks/${encodeURIComponent(taskId)}/close`, null, options);
}

function createLocalActionAndMaybeTodoist(input, options = {}) {
  const action = createAction(input, options);
  return syncActionFileToTodoist(action.file, options).then((todoist) => ({ action, todoist }));
}

async function refreshTodoistCacheOnce(options = {}) {
  const root = options.root || repoRoot();
  const started = Date.now();
  const previous = readJson(cacheFile(root), null);
  if (!effectiveToken(options)) {
    const state = {
      ok: false,
      status: "configuration_missing",
      configured: false,
      last_successful_sync_at: previous?.last_successful_sync_at || null,
      last_attempt_at: new Date().toISOString(),
      stale: true,
      tasks: previous?.tasks || [],
      today: previous?.today || [],
      error: "Todoist token not configured",
      sync_token: previous?.sync_token || null,
      sync_mode: previous?.sync_mode || null,
      latencyMs: { total: Date.now() - started },
    };
    writeJsonAtomic(cacheFile(root), state);
    return state;
  }

  try {
    let sync;
    try { sync = await syncTodoistItems(previous?.sync_token || "*", options); }
    catch (error) {
      if (previous?.sync_token && error.statusCode === 400) sync = await syncTodoistItems("*", options);
      else throw error;
    }
    const tasks = mergeTodoistSyncItems(previous?.tasks || [], sync?.items || [], sync?.full_sync === true);
    const todayDate = new Date().toISOString().slice(0, 10);
    const todayTasks = tasks.filter((task) => todoistTaskDueDate(task) === todayDate);
    const state = {
      ok: true,
      status: "connected",
      configured: true,
      last_successful_sync_at: new Date().toISOString(),
      last_attempt_at: new Date().toISOString(),
      stale: false,
      tasks,
      today: todayTasks,
      counts: {
        active: tasks.length,
        today: todayTasks.length,
      },
      sync_token: sync?.sync_token || previous?.sync_token || null,
      sync_mode: sync?.full_sync === true ? "full" : "incremental",
      latencyMs: { total: Date.now() - started },
    };
    writeJsonAtomic(cacheFile(root), state);
    return state;
  } catch (error) {
    const safe = safeTodoistError(error);
    const state = {
      ok: false,
      status: safe.state,
      configured: safe.state !== "configuration_missing",
      last_successful_sync_at: previous?.last_successful_sync_at || null,
      last_attempt_at: new Date().toISOString(),
      stale: Boolean(previous?.last_successful_sync_at),
      tasks: previous?.tasks || [],
      today: previous?.today || [],
      counts: previous?.counts || { active: previous?.tasks?.length || 0, today: previous?.today?.length || 0 },
      error: safe.message,
      // A transient network/certificate failure must not discard the incremental
      // cursor. Keeping it avoids an unnecessary full read after connectivity
      // recovers and preserves the last known-good Todoist view.
      sync_token: previous?.sync_token || null,
      sync_mode: previous?.sync_mode || null,
      latencyMs: { total: Date.now() - started },
    };
    writeJsonAtomic(cacheFile(root), state);
    return state;
  }
}

function refreshTodoistCache(options = {}) {
  if (todoistRefreshInFlight && options.forceNew !== true) return todoistRefreshInFlight;
  const runOptions = { ...options };
  delete runOptions.forceNew;
  todoistRefreshInFlight = refreshTodoistCacheOnce(runOptions)
    .finally(() => { todoistRefreshInFlight = null; });
  return todoistRefreshInFlight;
}

function startTodoistAutoRefresh(options = {}) {
  const intervalMs = Math.max(15000, Number(options.intervalMs || process.env.G2_TODOIST_REFRESH_MS || DEFAULT_AUTO_REFRESH_MS));
  let stopped = false;
  const tick = () => {
    if (stopped) return Promise.resolve(null);
    return refreshTodoistCache({ ...options, reason: "auto_refresh" }).catch(() => null);
  };
  void tick();
  const timer = setInterval(() => { void tick(); }, intervalMs);
  if (typeof timer.unref === "function") timer.unref();
  return {
    intervalMs,
    stop() {
      stopped = true;
      clearInterval(timer);
    },
    refreshNow: tick,
  };
}

function todoistHealth(options = {}) {
  const root = options.root || repoRoot();
  const cached = readJson(cacheFile(root), null);
  const configured = Boolean(effectiveToken(options));
  if (!cached) {
    return {
      ok: false,
      status: configured ? "not_synced" : "configuration_missing",
      configured,
      last_successful_sync_at: null,
      last_attempt_at: null,
      stale: false,
      counts: { active: 0, today: 0 },
      cache_file: cacheFile(root),
    };
  }
  const ageMs = cached.last_successful_sync_at ? Date.now() - new Date(cached.last_successful_sync_at).getTime() : null;
  const delayed = ageMs != null && ageMs > Number(options.staleAfterMs || 6 * 60 * 60 * 1000);
  return {
    ok: cached.ok === true && !delayed,
    status: delayed && cached.ok ? "sync_delayed" : (cached.status || "unknown"),
    configured,
    last_successful_sync_at: cached.last_successful_sync_at || null,
    last_attempt_at: cached.last_attempt_at || null,
    stale: cached.stale === true || delayed,
    counts: cached.counts || { active: cached.tasks?.length || 0, today: cached.today?.length || 0 },
    cache_file: cacheFile(root),
    error: cached.error || null,
    latencyMs: cached.latencyMs || null,
  };
}

function readTodoistCache(options = {}) {
  const root = options.root || repoRoot();
  return readJson(cacheFile(root), {
    ok: false,
    status: "not_synced",
    tasks: [],
    today: [],
    counts: { active: 0, today: 0 },
    cache_file: cacheFile(root),
  });
}

async function runCli(argv) {
  const [command, ...args] = argv.slice(2);
  if (command === "sync") {
    console.log(JSON.stringify(await syncOpenActionsToTodoist(), null, 2));
    return;
  }
  if (command === "cache") {
    console.log(JSON.stringify(await refreshTodoistCache(), null, 2));
    return;
  }
  if (command === "health") {
    console.log(JSON.stringify(todoistHealth(), null, 2));
    return;
  }
  if (command === "list") {
    console.log(JSON.stringify(await listTodoistTasks(args.join(" ") || null), null, 2));
    return;
  }
  if (command === "add") {
    console.log(JSON.stringify(await createLocalActionAndMaybeTodoist({ title: args.join(" "), source: "cli", tags: ["todoist"] }), null, 2));
    return;
  }
  console.error("Usage: todoist_manager.js sync|list [filter]|add <title>");
  process.exitCode = 2;
}

if (require.main === module) runCli(process.argv).catch((error) => {
  console.error(error.message);
  process.exitCode = 1;
});

module.exports = {
  actionToTodoistPayload,
  actionMarker,
  bulkSyncSkipReason,
  closeTodoistTask,
  createLocalActionAndMaybeTodoist,
  createTodoistTaskForAction,
  duePayload,
  normalizeDue,
  findExistingTodoistTaskForAction,
  getTodoistToken,
  labelsForAction,
  listTodoistTasks,
  priorityToTodoist,
  readTodoistCache,
  reconcileCompletedFromTodoist,
  refreshTodoistCache,
  mergeTodoistSyncItems,
  syncTodoistItems,
  startTodoistAutoRefresh,
  resolveTodoistProjectId,
  effectiveToken,
  todoistHealth,
  syncActionFileToTodoist,
  syncOpenActionsToTodoist,
  todoistRequest,
  safeTodoistError,
};

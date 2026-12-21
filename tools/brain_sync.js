const fs = require("fs");
const path = require("path");
const { listActions, vaultPath } = require("./actions_manager");
const { processPendingMeetings } = require("./meeting_postprocess");
const { reconcileCompletedFromTodoist, refreshTodoistCache, syncOpenActionsToTodoist, todoistHealth } = require("./todoist_manager");
const { syncGoogleCalendar } = require("./google_calendar_sync");
const { syncGmailCloudflareAlerts } = require("./gmail_monitor");
const { audit: auditCloudflare } = require("./cloudflare_usage_audit");
const { indexVault } = require("./knowledge_vault");

function configDir(root) {
  return path.join(root, "99_Config");
}

function stateFile(root) {
  return path.join(configDir(root), "brain-sync-state.json");
}

function logFile(root) {
  return path.join(configDir(root), "brain-sync-log.md");
}

function readState(root = vaultPath()) {
  const file = stateFile(root);
  if (!fs.existsSync(file)) {
    return { last_run_at: null, runs: [] };
  }
  try {
    return JSON.parse(fs.readFileSync(file, "utf8"));
  } catch {
    return { last_run_at: null, runs: [] };
  }
}

function writeState(root, run) {
  fs.mkdirSync(configDir(root), { recursive: true });
  const previous = readState(root);
  const state = {
    last_run_at: run.finished_at,
    last_status: run.status,
    runs: [run, ...(previous.runs || [])].slice(0, 50),
  };
  fs.writeFileSync(stateFile(root), `${JSON.stringify(state, null, 2)}\n`, "utf8");
  return state;
}

function appendLog(root, run) {
  fs.mkdirSync(configDir(root), { recursive: true });
  const lines = [
    `## ${run.finished_at} - ${run.status}`,
    "",
    `- Reunioes processadas: ${run.meetings.processed}`,
    `- Acoes sugeridas de reunioes: ${run.meetings.actions_created}`,
    `- Google Calendar: ${run.google_calendar.synced ? `${run.google_calendar.meetings} eventos` : run.google_calendar.reason}`,
    `- Gmail Cloudflare: ${run.gmail_cloudflare.synced ? `${run.gmail_cloudflare.alerts} alertas, ${run.gmail_cloudflare.actions_created} acoes novas` : run.gmail_cloudflare.reason}`,
    `- Acoes abertas no vault: ${run.actions.open}`,
    `- Todoist: ${run.todoist.synced} sincronizadas, ${run.todoist.pending} pendentes, ${run.todoist.held || 0} retidas (backlog), ${run.todoist.errors} erros, ${run.todoist.completed_in_todoist || 0} concluídas lá`,
    `- Vault index: ${run.vault_index.documents} documentos`,
    `- Cloudflare risk: ${run.cloudflare.durable_object_risk}`,
    "",
  ];
  if (run.cloudflare.findings.length) {
    lines.push("### Cloudflare Findings", "");
    for (const finding of run.cloudflare.findings.slice(0, 6)) {
      lines.push(`- ${finding.severity}: ${finding.issue} (${path.relative(root, finding.file).replace(/\\/g, "/")})`);
    }
    lines.push("");
  }
  fs.appendFileSync(logFile(root), `${lines.join("\n")}\n`, "utf8");
}

function summarizeTodoist(results) {
  const states = results.reduce((acc, item) => {
    const reason = item.reason || (item.synced ? "synced" : "unknown");
    acc[reason] = (acc[reason] || 0) + 1;
    return acc;
  }, {});
  // Deliberate non-syncs are not errors: backoff waits for the retry time, and
  // the bulk policy holds the old/excluded backlog back on purpose.
  const held = new Set(["backlog_too_old", "excluded_source", "waiting_on_others"]);
  const notErrors = new Set(["missing_token", "already_done", "backoff", "vault_task_not_supported", ...held]);
  return {
    synced: results.filter((item) => item.synced).length,
    pending: results.filter((item) => item.reason === "missing_token").length,
    held: results.filter((item) => held.has(item.reason)).length,
    errors: results.filter((item) => !item.synced && item.reason && !notErrors.has(item.reason)).length,
    states,
  };
}

async function runBrainSync(options = {}) {
  const root = options.root || vaultPath();
  const startedAt = new Date().toISOString();
  const errors = [];

  const googleCalendar = await syncGoogleCalendar({ ...options, root }).catch((error) => {
    errors.push(`google_calendar: ${error.message}`);
    return { synced: false, reason: error.code || "error", meetings: [] };
  });

  const gmailCloudflare = await syncGmailCloudflareAlerts({ ...options, root }).catch((error) => {
    errors.push(`gmail_cloudflare: ${error.message}`);
    return { synced: false, reason: error.code || "error", alerts: [], created: [] };
  });

  const meetings = await processPendingMeetings({ ...options, root }).catch((error) => {
    errors.push(`meeting_postprocess: ${error.message}`);
    return [];
  });

  const todoistResults = await syncOpenActionsToTodoist({ ...options, root }).catch((error) => {
    errors.push(`todoist: ${error.message}`);
    return [];
  });
  const todoistCache = await refreshTodoistCache({ ...options, root, timeoutMs: options.todoistTimeoutMs || 12000 }).catch((error) => {
    errors.push(`todoist_cache: ${error.message}`);
    return { ok: false, status: error.code || "error", error: error.message };
  });
  let todoistCompleted = [];
  try {
    todoistCompleted = reconcileCompletedFromTodoist({ root, cache: todoistCache }).reconciled;
  } catch (error) {
    errors.push(`todoist_reconcile: ${error.message}`);
  }

  let indexSummary = { documents: 0, generated_at: null, skipped: true };
  if (options.index !== false) {
    try {
      const index = indexVault(root);
      indexSummary = {
        documents: Array.isArray(index.documents) ? index.documents.length : 0,
        generated_at: index.generated_at || null,
        skipped: false,
      };
    } catch (error) {
      errors.push(`indexVault: ${error.message}`);
    }
  }

  const cloudflare = auditCloudflare({ root });
  const openActions = listActions({ root, status: "open" });
  const todoistSummary = summarizeTodoist(todoistResults);
  const run = {
    started_at: startedAt,
    finished_at: new Date().toISOString(),
    // Per-action Todoist failures never throw, so they never reach `errors`;
    // for weeks every action failed while this line still said "ok".
    status: errors.length || todoistSummary.errors ? "partial" : "ok",
    meetings: {
      processed: meetings.filter((item) => item.processed).length,
      skipped: meetings.filter((item) => !item.processed).length,
      actions_created: meetings.reduce((sum, item) => sum + (item.suggestions?.length || 0), 0),
    },
    google_calendar: {
      synced: googleCalendar.synced === true,
      reason: googleCalendar.reason || null,
      calendar_ids: googleCalendar.calendar_ids || [],
      meetings: googleCalendar.meetings?.length || 0,
      cache_file: googleCalendar.cache_file || null,
    },
    gmail_cloudflare: {
      synced: gmailCloudflare.synced === true,
      reason: gmailCloudflare.reason || null,
      alerts: gmailCloudflare.alerts?.length || 0,
      actions_created: gmailCloudflare.created?.filter((item) => item.created).length || 0,
    },
    actions: {
      open: openActions.length,
    },
    todoist: {
      ...todoistSummary,
      completed_in_todoist: todoistCompleted.length,
      health: {
        ok: todoistCache.ok === true,
        status: todoistCache.status || "unknown",
        configured: todoistCache.configured !== false,
        last_successful_sync_at: todoistCache.last_successful_sync_at || null,
        last_attempt_at: todoistCache.last_attempt_at || null,
        stale: todoistCache.stale === true,
        counts: todoistCache.counts || { active: 0, today: 0 },
        error: todoistCache.error || null,
      },
    },
    vault_index: indexSummary,
    cloudflare: {
      durable_object_risk: cloudflare.durable_object_risk,
      findings: cloudflare.findings,
      risky_processes: cloudflare.riskyProcesses.length,
    },
    errors,
  };

  if (options.write !== false) {
    writeState(root, run);
    appendLog(root, run);
  }
  return run;
}

function status(options = {}) {
  const root = options.root || vaultPath();
  const state = readState(root);
  const openActions = listActions({ root, status: "open", includeInlineTasks: options.includeInlineTasks !== false });
  const cloudflare = options.fast
    ? {
      durable_object_risk: state.runs?.[0]?.cloudflare?.durable_object_risk || "unknown",
      findings: state.runs?.[0]?.cloudflare?.findings || [],
      riskyProcesses: [],
    }
    : auditCloudflare({ root });
  return {
    state,
    actions: { open: openActions.length },
    google_calendar: state.runs?.[0]?.google_calendar || null,
    gmail_cloudflare: state.runs?.[0]?.gmail_cloudflare || null,
    todoist: {
      ...(state.runs?.[0]?.todoist || {}),
      health: todoistHealth({ root }),
    },
    vault: {
      notes: state.runs?.[0]?.vault_index?.documents || 0,
      generated_at: state.runs?.[0]?.vault_index?.generated_at || null,
      skipped: state.runs?.[0]?.vault_index?.skipped !== false,
    },
    cloudflare: {
      durable_object_risk: cloudflare.durable_object_risk,
      findings: cloudflare.findings,
      risky_processes: cloudflare.riskyProcesses.length,
    },
  };
}

async function runCli(argv) {
  const command = argv[2] || "run";
  if (command === "run") {
    console.log(JSON.stringify(await runBrainSync(), null, 2));
    return;
  }
  if (command === "status") {
    console.log(JSON.stringify(status(), null, 2));
    return;
  }
  console.error("Usage: brain_sync.js run|status");
  process.exitCode = 2;
}

if (require.main === module) runCli(process.argv).catch((error) => {
  console.error(error.stack || error.message);
  process.exitCode = 1;
});

module.exports = {
  appendLog,
  readState,
  runBrainSync,
  status,
  summarizeTodoist,
  writeState,
};

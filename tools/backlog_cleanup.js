/**
 * backlog_cleanup.js — archive the open actions nobody is going to do.
 *
 * Most of the backlog was written by machines: candidates auto-approved from
 * ChatGPT/Claude conversations (source: capture) and old meeting actions. The
 * conversation itself stays in the vault with its daily digest; the action
 * note only adds noise to the list, to Todoist and to the daily drafts.
 *
 * Policy (an action is kept when ANY of these holds):
 *   - it is P1/P2, has a due date, is in progress or blocked;
 *   - it was created recently: 14 days for captures, 60 days for the rest;
 *   - it is waiting on someone else (those age out of the brief by themselves).
 *
 * Archiving sets status "ignored" with `archived_reason: backlog_cleanup` and
 * `archived_at`, so it is reversible (and the vault is versioned). Todoist is
 * only touched with --close-todoist, which closes the archived actions' tasks.
 *
 * Usage:
 *   node tools/backlog_cleanup.js                 # dry run: counts + sample
 *   node tools/backlog_cleanup.js --list          # dry run: every candidate
 *   node tools/backlog_cleanup.js --apply [--close-todoist]
 */

const { listActions, updateAction, vaultPath } = require("./actions_manager");

const POLICY = Object.freeze({
  captureDays: 14,
  otherDays: 60,
});

function tagsOf(metadata) {
  const tags = metadata.tags;
  return (Array.isArray(tags) ? tags : String(tags || "").split(",")).map((t) => String(t).trim().toLowerCase());
}

/** Pure: why an action should be archived, or "" to keep it. */
function archiveReason(action, now = Date.now(), policy = POLICY) {
  const m = action.metadata || {};
  if (String(m.status || "open") !== "open") return "";
  if (String(m.source || "") === "vault_task") return "";
  if (/^P[12]$/.test(String(m.priority || ""))) return "";
  if (String(m.due_date || m.due || "").trim()) return "";
  if (tagsOf(m).includes("aguardando")) return "";
  const created = Date.parse(m.created_at || "");
  if (!Number.isFinite(created)) return "";
  const ageDays = (now - created) / 86400000;
  const isCapture = String(m.source || "") === "capture";
  const limit = isCapture ? policy.captureDays : policy.otherDays;
  if (ageDays < limit) return "";
  return isCapture ? `conversa capturada há ${Math.floor(ageDays)} dias` : `sem prazo nem prioridade há ${Math.floor(ageDays)} dias`;
}

function planCleanup(actions, now = Date.now(), policy = POLICY) {
  return actions
    .map((action) => ({ action, reason: archiveReason(action, now, policy) }))
    .filter((item) => item.reason);
}

async function applyCleanup(plan, options = {}) {
  const root = options.root || vaultPath();
  const archivedAt = new Date(options.now || Date.now()).toISOString();
  const results = [];
  for (const { action, reason } of plan) {
    const taskId = String(action.metadata.todoist_task_id || "");
    let todoist = "untouched";
    if (options.closeTodoist && taskId && !taskId.startsWith("tmp-")) {
      try {
        await options.closeTask(taskId);
        todoist = "closed";
      } catch (error) {
        // A task the user already deleted or closed is fine; anything else keeps
        // the action open so the next run tries again.
        if (error.statusCode !== 404) {
          results.push({ file: action.file, archived: false, error: error.message });
          continue;
        }
        todoist = "already_gone";
      }
    }
    updateAction(action.file, {
      status: "ignored",
      archived_reason: "backlog_cleanup",
      archived_note: reason,
      archived_at: archivedAt,
    }, { root });
    results.push({ file: action.file, archived: true, todoist });
  }
  return results;
}

function summarize(plan) {
  const bySource = {};
  let inTodoist = 0;
  for (const { action } of plan) {
    const source = String(action.metadata.source || "manual");
    bySource[source] = (bySource[source] || 0) + 1;
    if (action.metadata.todoist_task_id) inTodoist += 1;
  }
  return { total: plan.length, bySource, inTodoist };
}

async function runCli(argv) {
  const apply = argv.includes("--apply");
  const closeTodoist = argv.includes("--close-todoist");
  const root = vaultPath();
  const actions = listActions({ root, includeInlineTasks: false });
  const open = actions.filter((a) => String(a.metadata.status || "open") === "open");
  const plan = planCleanup(actions);
  const summary = summarize(plan);
  if (!apply) {
    console.log(JSON.stringify({ dryRun: true, open: open.length, wouldArchive: summary, keep: open.length - summary.total }, null, 2));
    const sample = argv.includes("--list") ? plan : plan.slice(0, 15);
    for (const { action, reason } of sample) console.log(`- ${String(action.metadata.title || "").slice(0, 90)}  [${reason}]`);
    return;
  }
  const { closeTodoistTask } = require("./todoist_manager");
  const results = await applyCleanup(plan, { root, closeTodoist, closeTask: (id) => closeTodoistTask(id) });
  console.log(JSON.stringify({
    archived: results.filter((r) => r.archived).length,
    todoistClosed: results.filter((r) => r.todoist === "closed").length,
    failed: results.filter((r) => !r.archived).length,
    firstError: results.find((r) => r.error)?.error || null,
  }, null, 2));
}

if (require.main === module) {
  runCli(process.argv).catch((error) => {
    console.error(error.stack || error.message);
    process.exitCode = 1;
  });
}

module.exports = { POLICY, applyCleanup, archiveReason, planCleanup, summarize };

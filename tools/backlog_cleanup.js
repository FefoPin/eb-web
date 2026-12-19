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
 * Decision candidates get the same treatment. The capture compiler turns every
 * user sentence with "decidi" / "vamos usar" / "decision" into a note in
 * 00_Inbox; nothing links to them and almost none is ever reviewed. An
 * unreviewed draft older than 14 days is marked `status: arquivada` (same
 * archived_* fields) and moved to 00_Inbox/Arquivo, so the inbox shows only
 * what is recent. Moving it back undoes it.
 *
 * Usage:
 *   node tools/backlog_cleanup.js                 # dry run: counts + sample
 *   node tools/backlog_cleanup.js --list          # dry run: every candidate
 *   node tools/backlog_cleanup.js --apply [--close-todoist]
 *   node tools/backlog_cleanup.js decisions [--list] [--apply]
 */

const fs = require("fs");
const path = require("path");
const { listActions, parseFrontmatter, updateAction, vaultPath } = require("./actions_manager");

const INBOX_DIR = "00_Inbox";
const INBOX_ARCHIVE_DIR = path.join(INBOX_DIR, "Arquivo");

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
    // OneDrive briefly locks a file it is syncing ("UNKNOWN: unknown error,
    // open"). One locked note must not abort the rest of the run; the next run
    // picks it up again (its Todoist task, if closed, then reads as gone).
    let written = false;
    let lastError = null;
    for (let attempt = 0; attempt < 3 && !written; attempt += 1) {
      try {
        updateAction(action.file, {
          status: "ignored",
          archived_reason: "backlog_cleanup",
          archived_note: reason,
          archived_at: archivedAt,
        }, { root });
        written = true;
      } catch (error) {
        lastError = error;
        await new Promise((resolve) => setTimeout(resolve, options.retryDelayMs ?? 1000));
      }
    }
    if (!written) {
      results.push({ file: action.file, archived: false, todoist, error: lastError.message });
      continue;
    }
    results.push({ file: action.file, archived: true, todoist });
  }
  return results;
}

/** Pure: why a decision candidate should be archived, or "" to keep it. */
function decisionArchiveReason(metadata, now = Date.now(), policy = POLICY) {
  const m = metadata || {};
  if (String(m.type || "") !== "decision-candidate") return "";
  if (m.reviewed === true || m.reviewed === "true") return "";
  if (String(m.status || "rascunho") !== "rascunho") return "";
  const created = Date.parse(m.created_at || "");
  if (!Number.isFinite(created)) return "";
  const ageDays = (now - created) / 86400000;
  return ageDays < policy.captureDays ? "" : `decisão candidata não revisada há ${Math.floor(ageDays)} dias`;
}

function planDecisionCleanup(root, now = Date.now(), policy = POLICY) {
  const dir = path.join(root, INBOX_DIR);
  let names = [];
  try { names = fs.readdirSync(dir).filter((name) => name.endsWith(".md")); } catch { return []; }
  const plan = [];
  for (const name of names.sort()) {
    const file = path.join(dir, name);
    let metadata;
    try { metadata = parseFrontmatter(fs.readFileSync(file, "utf8")).metadata; } catch { continue; }
    const reason = decisionArchiveReason(metadata, now, policy);
    if (reason) plan.push({ file, title: String(metadata.title || name), reason });
  }
  return plan;
}

/** Pure: the note with status arquivada and the archived_* fields, touching only its frontmatter. */
function stampArchived(text, reason, archivedAt) {
  const match = String(text).match(/^---\r?\n([\s\S]*?)\r?\n---/);
  if (!match) throw new Error("no frontmatter");
  const eol = text.includes("\r\n") ? "\r\n" : "\n";
  // A replaced key takes its indented continuation lines (a YAML block value) with it.
  const lines = [];
  let dropping = false;
  for (const line of match[1].split(/\r?\n/)) {
    if (/^(status|archived_reason|archived_note|archived_at):/.test(line)) { dropping = true; continue; }
    if (dropping && /^\s+\S/.test(line)) continue;
    dropping = false;
    lines.push(line);
  }
  lines.push("status: arquivada", "archived_reason: backlog_cleanup", `archived_note: ${JSON.stringify(reason)}`, `archived_at: ${JSON.stringify(archivedAt)}`);
  return `---${eol}${lines.join(eol)}${eol}---${text.slice(match[0].length)}`;
}

/**
 * Marks each note archived in its frontmatter, then moves it to
 * 00_Inbox/Arquivo. Never overwrites a file already there; a note OneDrive is
 * holding is retried and then skipped, like the action notes.
 */
async function applyDecisionCleanup(plan, options = {}) {
  const root = options.root || vaultPath();
  const archivedAt = new Date(options.now || Date.now()).toISOString();
  const target = path.join(root, INBOX_ARCHIVE_DIR);
  fs.mkdirSync(target, { recursive: true });
  const results = [];
  for (const { file, reason } of plan) {
    const dest = path.join(target, path.basename(file));
    if (fs.existsSync(dest)) { results.push({ file, archived: false, error: "already in Arquivo" }); continue; }
    let lastError = null;
    let done = false;
    for (let attempt = 0; attempt < 3 && !done; attempt += 1) {
      let wrote = false;
      try {
        const text = fs.readFileSync(file, "utf8");
        // Reviewed or promoted since the plan was made: leave it.
        if (!decisionArchiveReason(parseFrontmatter(text).metadata, options.now || Date.now())) { lastError = new Error("no longer a stale draft"); break; }
        const stamped = stampArchived(text, reason, archivedAt);
        fs.writeFileSync(dest, stamped, { encoding: "utf8", flag: "wx" });
        wrote = true;
        fs.unlinkSync(file);
        done = true;
      } catch (error) {
        lastError = error;
        if (error.code === "EEXIST") break;
        // Our copy went in but the original could not be removed: take ours
        // back so there are never two.
        if (wrote) { try { fs.unlinkSync(dest); } catch { /* next attempt */ } }
        await new Promise((resolve) => setTimeout(resolve, options.retryDelayMs ?? 1000));
      }
    }
    results.push(done ? { file, archived: true } : { file, archived: false, error: lastError.message });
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
  if (argv[2] === "decisions") {
    const plan = planDecisionCleanup(root);
    if (!apply) {
      console.log(JSON.stringify({ dryRun: true, wouldArchive: plan.length }, null, 2));
      for (const item of argv.includes("--list") ? plan : plan.slice(0, 15)) console.log(`- ${item.title.slice(0, 90)}  [${item.reason}]`);
      return;
    }
    const results = await applyDecisionCleanup(plan, { root });
    console.log(JSON.stringify({
      archived: results.filter((r) => r.archived).length,
      failed: results.filter((r) => !r.archived).length,
      firstError: results.find((r) => r.error)?.error || null,
    }, null, 2));
    return;
  }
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

module.exports = {
  POLICY,
  applyCleanup,
  applyDecisionCleanup,
  archiveReason,
  decisionArchiveReason,
  planCleanup,
  planDecisionCleanup,
  summarize,
};

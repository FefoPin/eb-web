"use strict";

/**
 * Commit the vault's own content automatically: meetings, actions, captured
 * conversations, digests, calendar state.
 *
 * Why: the checkout IS the vault. Every meeting and every captured ChatGPT /
 * Claude conversation lands as new files in the working tree, and they sat
 * there as "uncommitted changes" until someone pressed Commit by hand — the
 * owner asked, reasonably, why a finished meeting needs a commit button at all.
 * An uncommitted meeting is also one `git checkout .` away from being lost.
 *
 * Scope is an ALLOWLIST of content folders. Source code (tools/, docs/,
 * packaging/, ...) is never touched here: a half-edited tools/ file must never
 * be swept into an automatic commit. If anything at all is already staged
 * (a human or an agent mid-commit), it does nothing and tries again later, so
 * it can never take over someone else's selection.
 *
 * It never blocks the provider: git runs as async child processes, and a busy
 * repository (index.lock present, a rebase in progress) is simply skipped until
 * the next pass.
 *
 *   node tools/vault_autosave.js            commit content now
 *   node tools/vault_autosave.js --dry-run  show what would be committed
 */

const { execFile } = require("child_process");
const fs = require("fs");
const path = require("path");

const CONTENT_PATHS = [
  "00_Inbox", "10_Pessoal", "20_Trabalho", "30_Projetos", "40_Pessoas",
  "50_Conhecimento", "60_Diario", "70_Treinos", "80_Acoes", "90_Imports",
  "99_Config", "PersonalCommandCenter", "index.md", "log.md",
];

function git(args, cwd) {
  return new Promise((resolve) => {
    execFile("git", args, { cwd, maxBuffer: 64 * 1024 * 1024, windowsHide: true }, (error, stdout, stderr) => {
      resolve({ code: error ? (typeof error.code === "number" ? error.code : 1) : 0, stdout: stdout || "", stderr: stderr || "" });
    });
  });
}

function isBusy(root) {
  const gitDir = path.join(root, ".git");
  return ["index.lock", "MERGE_HEAD", "REBASE_HEAD", "rebase-merge", "rebase-apply", "CHERRY_PICK_HEAD"]
    .some((name) => fs.existsSync(path.join(gitDir, name)));
}

/** Parse `git status --porcelain -z` into [{status, file}]. */
function parsePorcelain(output) {
  const out = [];
  const records = output.split("\0");
  for (let i = 0; i < records.length; i += 1) {
    const record = records[i];
    if (!record) continue;
    const status = record.slice(0, 2);
    out.push({ status, file: record.slice(3) });
    if (status[0] === "R" || status[0] === "C") i += 1; // skip the rename source
  }
  return out;
}

function titleOf(root, file) {
  try {
    const head = fs.readFileSync(path.join(root, file), "utf8").slice(0, 1200);
    const match = /^title:\s*"?(.+?)"?\s*$/m.exec(head);
    return match ? match[1].slice(0, 90) : path.basename(file, ".md");
  } catch {
    return path.basename(file, ".md");
  }
}

/** Human commit message: what kind of content, and the meeting titles. */
function buildMessage(changes, root, reason) {
  const isNew = (c) => c.status === "??" || c.status[0] === "A";
  const meetings = changes.filter((c) => /^20_Trabalho\/Reunioes\/.*\.md$/.test(c.file) && isNew(c));
  const groups = [
    ["meeting note(s)", (c) => /^20_Trabalho\/Reunioes\//.test(c.file) && /\.md$/.test(c.file)],
    ["action(s)", (c) => /^80_Acoes\//.test(c.file)],
    ["captured conversation(s)", (c) => /^90_Imports\//.test(c.file)],
    ["config/state file(s)", (c) => /^(99_Config|PersonalCommandCenter)\//.test(c.file)],
  ];
  const counted = new Set();
  const lines = [];
  for (const [label, match] of groups) {
    const hits = changes.filter((c) => match(c) && !counted.has(c.file));
    hits.forEach((c) => counted.add(c.file));
    if (hits.length) lines.push(`- ${hits.length} ${label} (${hits.filter(isNew).length} new)`);
  }
  const rest = changes.filter((c) => !counted.has(c.file));
  if (rest.length) lines.push(`- ${rest.length} other vault file(s)`);

  const subject = meetings.length
    ? `content(vault): autosave — ${meetings.length === 1 ? `meeting "${titleOf(root, meetings[0].file)}"` : `${meetings.length} meetings`}`
    : `content(vault): autosave — ${changes.length} file(s)`;
  const body = [
    subject,
    "",
    ...lines,
    ...(meetings.length > 1 ? ["", ...meetings.map((m) => `  • ${titleOf(root, m.file)}`)] : []),
    "",
    `Committed automatically by tools/vault_autosave.js (${reason}). Only vault`,
    "content folders are included; source code is never auto-committed.",
  ];
  return body.join("\n");
}

async function autosave(options = {}) {
  const root = options.root || path.join(__dirname, "..");
  const reason = options.reason || "manual";
  if (process.env.EVEN_VAULT_AUTOSAVE === "0") return { ok: true, skipped: "disabled" };
  if (!fs.existsSync(path.join(root, ".git"))) return { ok: true, skipped: "not_a_git_checkout" };
  if (isBusy(root)) return { ok: true, skipped: "repository_busy" };

  const present = CONTENT_PATHS.filter((p) => fs.existsSync(path.join(root, p)));
  if (!present.length) return { ok: true, skipped: "no_content_paths" };

  // Somebody (a human, or an agent mid-commit) has something staged. Adding
  // and committing now would sweep their selection into our commit, or re-stage
  // a file they staged only partly. Their commit comes first; we retry later.
  const staged = await git(["diff", "--cached", "--name-only"], root);
  if (staged.code !== 0) return { ok: false, error: staged.stderr.trim() || "git diff --cached failed" };
  if (staged.stdout.trim()) return { ok: true, skipped: "index_has_staged_changes", staged: staged.stdout.trim().split(/\r?\n/).slice(0, 5) };

  const status = await git(["status", "--porcelain", "-z", "--untracked-files=all", "--", ...present], root);
  if (status.code !== 0) return { ok: false, error: status.stderr.trim() || "git status failed" };
  const changes = parsePorcelain(status.stdout);
  if (!changes.length) return { ok: true, committed: false, files: 0 };
  if (options.dryRun) return { ok: true, committed: false, dryRun: true, files: changes.length, message: buildMessage(changes, root, reason) };

  // Test seam: the provider rewrites files (meetings.json) at any moment, so a
  // file can change between the status above and the add below.
  if (typeof options.beforeAdd === "function") await options.beforeAdd();
  const add = await git(["add", "-A", "--", ...present], root);
  // Whatever we staged and did not commit must not stay staged. The index was
  // empty when we started (checked above), so everything staged under the
  // content paths now is ours. Found 2026-11-26: a meetings.json rewritten
  // between `status` and `add` was staged by the folder-wide add, but its
  // folder was not in the commit pathspec — it stayed staged, and every later
  // run skipped with "index_has_staged_changes". No autosave from 2026-11-20
  // to 2026-11-26 (and 2026-10-06 → 10-28 the same way).
  const unstageLeftovers = () => git(["reset", "-q", "--", ...present], root);
  if (add.code !== 0) { await unstageLeftovers(); return { ok: false, error: add.stderr.trim() || "git add failed" }; }
  const message = buildMessage(changes, root, reason);
  // Pathspec commit: only the content folders that changed, whatever else a
  // human has staged. (A folder git knows nothing about — empty, or wholly
  // ignored — would make the pathspec fail, so only changed ones are named.)
  const touched = [...new Set(changes.map((c) => c.file.split("/")[0]))];
  const commit = await git(["commit", "--quiet", "-m", message, "--", ...touched], root);
  await unstageLeftovers();
  if (commit.code !== 0) {
    if (/nothing (added )?to commit|no changes added/i.test(commit.stdout + commit.stderr)) return { ok: true, committed: false, files: 0 };
    return { ok: false, error: (commit.stderr || commit.stdout).trim() };
  }
  const head = await git(["rev-parse", "--short", "HEAD"], root);
  return { ok: true, committed: true, files: changes.length, sha: head.stdout.trim(), subject: message.split("\n")[0] };
}

// Skipping is meant to last minutes (someone mid-commit). A file left staged
// once stopped every autosave from 6 to 28 October 2026 and nothing said so;
// past this, the skip is reported as a fault.
const STUCK_AFTER_MS = 6 * 60 * 60_000;

/**
 * Pure: has autosave been unable to commit for too long? `state` is the
 * scheduler's record of its runs; a run that committed, or found nothing to
 * commit, clears `stuckSince`. Measured up to the last run, not to now: only a
 * run can confirm the block is still there (runs wait out a recording).
 */
function autosaveHealth(state = {}, stuckAfterMs = STUCK_AFTER_MS) {
  if (state.disabled) return { checked: false, ok: true, detail: "Disabled" };
  if (!state.lastRunAt) return { checked: false, ok: true, detail: "Not checked yet" };
  const stuckMs = state.stuckSince ? Date.parse(state.lastRunAt) - Date.parse(state.stuckSince) : 0;
  if (!(stuckMs >= stuckAfterMs)) {
    return { checked: true, ok: true, detail: state.lastCommitAt ? "Vault versioned" : "Nothing to commit", lastCommitAt: state.lastCommitAt || null };
  }
  const hours = Math.floor(stuckMs / 3_600_000);
  const why = state.lastSkip === "index_has_staged_changes"
    ? `a staged file blocks it${state.staged && state.staged.length ? ` (${state.staged[0]})` : ""}`
    : (state.lastSkip === "repository_busy" ? "the repository stays busy (lock or rebase)" : `it fails: ${String(state.lastError || "unknown error").slice(0, 120)}`);
  return { checked: true, ok: false, detail: `No vault commit for ${hours} h: ${why}`, reason: state.lastSkip || "failed", lastCommitAt: state.lastCommitAt || null };
}

/**
 * Debounced scheduler for the provider: many writes land in a burst after a
 * meeting (note, rename, action notes, sessions index), and one commit for the
 * burst reads better than five.
 */
function createScheduler({ root, log = () => {}, isRecording = () => false, delayMs = 20_000, periodMs = 15 * 60_000, now = () => Date.now() } = {}) {
  let timer = null;
  let running = false;
  let pendingReason = null;
  const state = { lastRunAt: null, lastCommitAt: null, stuckSince: null, lastSkip: null, staged: null, lastError: null, disabled: false, reportedStuck: false };

  function record(result) {
    const at = new Date(now()).toISOString();
    state.lastRunAt = at;
    state.disabled = result.skipped === "disabled";
    if (result.committed) state.lastCommitAt = at;
    const blocked = result.ok === false || result.skipped === "index_has_staged_changes" || result.skipped === "repository_busy";
    if (!blocked) {
      Object.assign(state, { stuckSince: null, lastSkip: null, staged: null, lastError: null, reportedStuck: false });
      return;
    }
    if (!state.stuckSince) state.stuckSince = at;
    state.lastSkip = result.ok === false ? null : result.skipped;
    state.staged = result.staged || null;
    state.lastError = result.ok === false ? String(result.error || "") : null;
    const health = autosaveHealth(state);
    if (!health.ok && !state.reportedStuck) {
      state.reportedStuck = true;
      log({ event: "vault_autosave_stuck", since: state.stuckSince, detail: health.detail, staged: state.staged });
    }
  }

  async function run(reason) {
    if (running) { pendingReason = reason; return; }
    if (isRecording()) { schedule(reason, 60_000); return; }
    running = true;
    try {
      const result = await autosave({ root, reason });
      record(result);
      if (result.committed) log({ event: "vault_autosave_committed", files: result.files, sha: result.sha, reason });
      else if (result.ok === false) log({ event: "vault_autosave_failed", error: String(result.error).slice(0, 200), reason });
    } catch (error) {
      const message = String((error && error.message) || error);
      record({ ok: false, error: message });
      log({ event: "vault_autosave_failed", error: message.slice(0, 200), reason });
    } finally {
      running = false;
      if (pendingReason) { const next = pendingReason; pendingReason = null; schedule(next); }
    }
  }

  function schedule(reason = "change", delay = delayMs) {
    if (timer) clearTimeout(timer);
    timer = setTimeout(() => { timer = null; run(reason); }, delay);
    if (timer.unref) timer.unref();
  }

  const periodic = setInterval(() => run("periodic"), periodMs);
  if (periodic.unref) periodic.unref();

  return {
    schedule,
    runNow: run,
    status: () => ({ ...state, health: autosaveHealth(state) }),
    stop: () => { clearInterval(periodic); if (timer) clearTimeout(timer); },
  };
}

if (require.main === module) {
  autosave({ reason: "cli", dryRun: process.argv.includes("--dry-run") }).then((result) => {
    if (result.message) console.log(result.message);
    console.log(JSON.stringify({ ...result, message: undefined }));
    process.exitCode = result.ok === false ? 1 : 0;
  });
}

module.exports = { autosave, autosaveHealth, createScheduler, buildMessage, parsePorcelain, CONTENT_PATHS, STUCK_AFTER_MS };

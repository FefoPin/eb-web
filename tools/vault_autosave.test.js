"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { execFileSync } = require("node:child_process");
const { autosave } = require("./vault_autosave");

// The switch that turns autosave off for a whole installation must not turn
// off the tests of autosave itself.
delete process.env.EVEN_VAULT_AUTOSAVE;

function repo() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "vault-autosave-"));
  const git = (...args) => execFileSync("git", args, { cwd: root, encoding: "utf8" });
  git("init", "-q");
  git("config", "user.email", "test@example.invalid");
  git("config", "user.name", "Test");
  git("config", "core.autocrlf", "false");
  fs.mkdirSync(path.join(root, "20_Trabalho", "Reunioes"), { recursive: true });
  fs.mkdirSync(path.join(root, "tools"), { recursive: true });
  fs.writeFileSync(path.join(root, "tools", "code.js"), "v1\n");
  fs.writeFileSync(path.join(root, "README.md"), "x\n");
  git("add", "-A");
  git("commit", "-q", "-m", "init");
  return { root, git };
}

test("a new meeting is committed on its own, with its title in the subject", async () => {
  const { root, git } = repo();
  fs.writeFileSync(path.join(root, "20_Trabalho", "Reunioes", "2026-09-24-x.md"), "---\ntitle: Greve de fome\n---\nbody\n");
  const result = await autosave({ root, reason: "meeting" });
  assert.equal(result.committed, true);
  assert.match(result.subject, /Greve de fome/);
  assert.equal(git("status", "--porcelain").trim(), "");
});

test("source code is never swept in", async () => {
  const { root, git } = repo();
  fs.writeFileSync(path.join(root, "tools", "code.js"), "v2 half-edited\n");
  fs.writeFileSync(path.join(root, "20_Trabalho", "Reunioes", "m.md"), "---\ntitle: M\n---\n");
  const result = await autosave({ root, reason: "meeting" });
  assert.equal(result.committed, true);
  const files = git("show", "--name-only", "--pretty=format:", "HEAD").trim().split(/\r?\n/);
  assert.deepEqual(files, ["20_Trabalho/Reunioes/m.md"]);
  assert.match(git("status", "--porcelain"), /tools\/code\.js/);
});

test("anything already staged by someone else makes it wait instead", async () => {
  const { root, git } = repo();
  fs.writeFileSync(path.join(root, "20_Trabalho", "Reunioes", "a.md"), "partly staged\n");
  git("add", "20_Trabalho/Reunioes/a.md");
  fs.writeFileSync(path.join(root, "20_Trabalho", "Reunioes", "b.md"), "new\n");
  const before = git("rev-parse", "HEAD");
  const result = await autosave({ root });
  assert.equal(result.skipped, "index_has_staged_changes");
  assert.equal(git("rev-parse", "HEAD"), before);
  assert.equal(git("diff", "--cached", "--name-only").trim(), "20_Trabalho/Reunioes/a.md");
});

test("an empty or untracked content folder does not break the commit", async () => {
  const { root } = repo();
  fs.mkdirSync(path.join(root, "60_Diario"));
  fs.writeFileSync(path.join(root, "20_Trabalho", "Reunioes", "m.md"), "x\n");
  const result = await autosave({ root });
  assert.equal(result.committed, true);
});

test("a busy repository is skipped rather than fought over", async () => {
  const { root } = repo();
  fs.writeFileSync(path.join(root, "20_Trabalho", "Reunioes", "m.md"), "x\n");
  fs.writeFileSync(path.join(root, ".git", "index.lock"), "");
  const result = await autosave({ root });
  assert.equal(result.skipped, "repository_busy");
});

test("nothing to do is not an error", async () => {
  const { root } = repo();
  const result = await autosave({ root });
  assert.equal(result.ok, true);
  assert.equal(result.committed, false);
});

test("a skip for a staged file names the file", async () => {
  const { root, git } = repo();
  fs.writeFileSync(path.join(root, "20_Trabalho", "Reunioes", "a.md"), "x\n");
  git("add", "20_Trabalho/Reunioes/a.md");
  const result = await autosave({ root });
  assert.deepEqual(result.staged, ["20_Trabalho/Reunioes/a.md"]);
});

test("health: a skip of minutes is fine, a skip of hours is a fault that says why", () => {
  const { autosaveHealth, STUCK_AFTER_MS } = require("./vault_autosave");
  const since = "2026-10-06T13:00:00Z";
  const at = (ms) => new Date(Date.parse(since) + ms).toISOString();
  const state = { stuckSince: since, lastSkip: "index_has_staged_changes", staged: ["PersonalCommandCenter/99_Config/meetings.json"] };
  assert.equal(autosaveHealth({ ...state, lastRunAt: at(30 * 60_000) }).ok, true);
  const stuck = autosaveHealth({ ...state, lastRunAt: at(STUCK_AFTER_MS + 1) });
  assert.equal(stuck.ok, false);
  assert.equal(stuck.reason, "index_has_staged_changes");
  assert.match(stuck.detail, /No vault commit for 6 h: a staged file blocks it \(PersonalCommandCenter\/99_Config\/meetings\.json\)/);
  assert.equal(autosaveHealth({}).checked, false);
  assert.equal(autosaveHealth({ disabled: true, lastRunAt: since }).checked, false);
});

test("the scheduler reports being stuck once, and a commit clears it", async () => {
  const { createScheduler } = require("./vault_autosave");
  const { root, git } = repo();
  let clock = Date.parse("2026-10-06T13:00:00Z");
  const events = [];
  const scheduler = createScheduler({ root, log: (e) => events.push(e), now: () => clock, periodMs: 3_600_000 });
  try {
    fs.writeFileSync(path.join(root, "20_Trabalho", "Reunioes", "a.md"), "x\n");
    git("add", "20_Trabalho/Reunioes/a.md");
    await scheduler.runNow("periodic");
    assert.equal(scheduler.status().health.ok, true);
    clock += 7 * 3_600_000;
    await scheduler.runNow("periodic");
    await scheduler.runNow("periodic");
    assert.equal(scheduler.status().health.ok, false);
    assert.equal(events.filter((e) => e.event === "vault_autosave_stuck").length, 1);
    git("restore", "--staged", "20_Trabalho/Reunioes/a.md");
    await scheduler.runNow("periodic");
    const status = scheduler.status();
    assert.equal(status.health.ok, true);
    assert.equal(status.stuckSince, null);
    assert.ok(status.lastCommitAt);
  } finally {
    scheduler.stop();
  }
});

test("a file rewritten between status and add is never left staged (the 2026-11 stall)", async () => {
  const { root, git } = repo();
  const cfg = path.join(root, "PersonalCommandCenter", "99_Config");
  fs.mkdirSync(cfg, { recursive: true });
  fs.writeFileSync(path.join(cfg, "meetings.json"), "{\"v\":1}\n");
  git("add", "-A");
  git("commit", "-q", "-m", "seed");
  fs.writeFileSync(path.join(root, "20_Trabalho", "Reunioes", "m.md"), "---\ntitle: M\n---\n");
  // The provider rewrites meetings.json after autosave listed the changes.
  const result = await autosave({ root, reason: "meeting", beforeAdd: () => fs.writeFileSync(path.join(cfg, "meetings.json"), "{\"v\":2}\n") });
  assert.equal(result.committed, true);
  assert.equal(git("diff", "--cached", "--name-only").trim(), "", "nothing may stay staged");
  assert.match(git("status", "--porcelain"), /meetings\.json/, "the late change waits, unstaged, for the next run");
  const next = await autosave({ root, reason: "timer" });
  assert.equal(next.committed, true, JSON.stringify(next));
  assert.equal(git("status", "--porcelain").trim(), "");
});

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

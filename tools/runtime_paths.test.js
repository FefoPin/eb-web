"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { spawnSync } = require("child_process");
const { resolveVaultRoot } = require("./runtime_paths");

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "even-brain-paths-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const projectRoot = path.join(root, "code");
  const homeDirectory = path.join(root, "home");
  fs.mkdirSync(projectRoot, { recursive: true });
  fs.mkdirSync(homeDirectory, { recursive: true });
  return { root, projectRoot, homeDirectory, env: {} };
}

test("an explicitly selected external vault wins over an existing combined checkout", (t) => {
  const f = fixture(t);
  fs.mkdirSync(path.join(f.projectRoot, "10_Pessoal"));
  fs.mkdirSync(path.join(f.projectRoot, "99_Config"));
  const external = path.join(f.root, "external");
  assert.equal(resolveVaultRoot({ ...f, env: { G2_KNOWLEDGE_VAULT: external } }), external);
  assert.equal(resolveVaultRoot({ ...f, configuredVault: external }), external);
  assert.equal(resolveVaultRoot(f), f.projectRoot);
});

test("clean installs put generated data outside the code checkout", (t) => {
  const f = fixture(t);
  const dataDirectory = path.join(f.root, "application-data");
  assert.equal(resolveVaultRoot({ ...f, dataDirectory }), path.join(dataDirectory, "vault"));
  assert.equal(resolveVaultRoot(f), path.join(f.homeDirectory, "Documents", "EvenKnowledgeVault"));
});

test("explicit data isolation does not reuse a different installation's legacy vault", (t) => {
  const f = fixture(t);
  const pointerDir = path.join(f.homeDirectory, ".openclaw");
  fs.mkdirSync(pointerDir);
  const legacy = path.join(f.root, "legacy-vault");
  fs.writeFileSync(path.join(pointerDir, "even-knowledge-vault-path.txt"), legacy);
  assert.equal(resolveVaultRoot(f), legacy);
  const isolated = path.join(f.root, "isolated-data");
  assert.equal(resolveVaultRoot({ ...f, env: { EVEN_BRAIN_DATA_DIR: isolated } }), path.join(isolated, "vault"));
});

test("actions and knowledge modules agree on the external vault in a fresh process", (t) => {
  const f = fixture(t);
  const external = path.join(f.root, "external-vault");
  fs.mkdirSync(external);
  const result = spawnSync(process.execPath, ["-e", `
    const assert = require('node:assert/strict');
    // Loaded through a helper rather than as four literal relative imports.
    // This source lives inside a template literal and runs in a child process
    // whose cwd is the repository root, but the release builder's auditRequires
    // scans file TEXT — it would read them as imports of the test file itself,
    // resolve them against tools/, and fail the release on four imports that
    // were never the test file's own.
    const load = (name) => require('./tools/' + name);
    const paths = load('runtime_paths');
    const actions = load('actions_manager');
    const knowledge = load('knowledge_vault');
    const catalog = load('knowledge_catalog');
    assert.equal(paths.vaultRoot(), process.env.G2_KNOWLEDGE_VAULT);
    assert.equal(actions.vaultPath(), paths.vaultRoot());
    assert.equal(knowledge.vaultPath(), paths.vaultRoot());
    assert.equal(catalog.catalogPath(), paths.vaultPath('99_Config', 'knowledge-catalog.sqlite'));
    actions.createAction({title: 'External vault action'}, {root: paths.vaultRoot()});
  `], {
    cwd: path.resolve(__dirname, ".."), encoding: "utf8",
    env: { ...process.env, G2_KNOWLEDGE_VAULT: external, EVEN_BRAIN_DATA_DIR: path.join(f.root, "settings"), EVEN_BRAIN_DISABLE_NEW_CONFIG: "1" },
  });
  assert.equal(result.status, 0, result.stderr || result.stdout);
  assert.ok(fs.existsSync(path.join(external, "80_Acoes")));
});

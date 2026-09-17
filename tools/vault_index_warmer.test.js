"use strict";

// The warmer rebuilt the whole index every 45 seconds, unconditionally: walk the
// vault, read and parse every note, structured-clone the result back. Measured
// on the running provider that was ~19% CPU while completely idle and an RSS
// sawtooth between 615 MB and 977 MB. A personal vault changes a few times a
// day, so nearly all of those ~1,900 daily rebuilds produced an index identical
// to the one already cached.

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");
const warmer = require("./vault_index_warmer.js");

function vault() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "even-vault-"));
  fs.mkdirSync(path.join(root, "10_Notes"), { recursive: true });
  fs.mkdirSync(path.join(root, "99_Config"), { recursive: true });
  fs.writeFileSync(path.join(root, "10_Notes", "one.md"), "# One\n\nBody one.\n");
  fs.writeFileSync(path.join(root, "10_Notes", "two.md"), "# Two\n\nBody two.\n");
  return root;
}

test("the first run builds, and an unchanged vault is skipped rather than rebuilt", async () => {
  const root = vault();
  const before = warmer.status();

  await warmer.runOnce({ root });
  const afterFirst = warmer.status();
  assert.equal(afterFirst.builds, before.builds + 1, "the first run has no signature to compare and must build");

  await warmer.runOnce({ root });
  const afterSecond = warmer.status();
  assert.equal(afterSecond.builds, afterFirst.builds, "an unchanged vault must not be rebuilt");
  assert.equal(afterSecond.skipped, afterFirst.skipped + 1, "and the skip must be counted");
});

test("a changed note is picked up on the next run", async () => {
  const root = vault();
  await warmer.runOnce({ root });
  const baseline = warmer.status();

  fs.writeFileSync(path.join(root, "10_Notes", "three.md"), "# Three\n\nA new note.\n");
  await warmer.runOnce({ root });

  assert.equal(warmer.status().builds, baseline.builds + 1, "a new note must trigger a rebuild");
});

test("editing a note in place is detected, not mistaken for no change", async () => {
  const root = vault();
  await warmer.runOnce({ root });
  const baseline = warmer.status();

  // Different length, so both the size and the mtime move.
  fs.writeFileSync(path.join(root, "10_Notes", "one.md"), "# One\n\nBody one, now considerably longer.\n");
  await warmer.runOnce({ root });

  assert.equal(warmer.status().builds, baseline.builds + 1);
});

test("deleting a note is detected", async () => {
  const root = vault();
  await warmer.runOnce({ root });
  const baseline = warmer.status();

  fs.rmSync(path.join(root, "10_Notes", "two.md"));
  await warmer.runOnce({ root });

  assert.equal(warmer.status().builds, baseline.builds + 1);
});

test("a skipped run reports no error and leaves the previous result readable", async () => {
  const root = vault();
  await warmer.runOnce({ root });
  await warmer.runOnce({ root });
  const status = warmer.status();
  assert.equal(status.lastError, null);
  assert.equal(status.lastResult.unchanged, true);
  assert.ok(status.lastResult.lastCheckedAt, "a skip still records that the check happened");
});

test("a skipped run keeps the cache alive instead of letting it expire", async () => {
  // Skipping the rebuild without extending the cache would be worse than never
  // skipping: the 60s TTL would expire anyway and the next search would rebuild
  // synchronously on the main thread, which is the freeze this warmer exists to
  // prevent.
  const knowledgeVault = require("./knowledge_vault.js");
  const root = vault();

  await warmer.runOnce({ root });
  const ageAfterBuild = knowledgeVault.indexCacheAgeMs();
  assert.ok(ageAfterBuild !== null, "the build must have primed the cache");

  await new Promise((resolve) => setTimeout(resolve, 60));
  await warmer.runOnce({ root });

  const ageAfterSkip = knowledgeVault.indexCacheAgeMs();
  assert.ok(ageAfterSkip < ageAfterBuild + 60,
    `the skip must refresh the cache clock, not let it keep ageing (before ${ageAfterBuild} ms, after ${ageAfterSkip} ms)`);
});

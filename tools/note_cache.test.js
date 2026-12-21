const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");

const { createNoteCache } = require("./note_cache");

function fixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "note-cache-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, "a.md");
  fs.writeFileSync(file, "one");
  return file;
}

test("a known note comes from memory and an outside edit is found in the background", async (t) => {
  const file = fixture(t);
  let reads = 0;
  const cache = createNoteCache({ recheckMs: 0, parse: (text) => { reads += 1; return text; } });
  assert.equal(cache.get(file, "x"), "one");
  fs.writeFileSync(file, "changed");
  assert.equal(cache.get(file, "x"), "one", "this call does not wait for the disk");
  assert.equal(reads, 1);
  await cache.checkDue();
  assert.equal(cache.get(file, "x"), "changed");
  assert.equal(reads, 2);
});

test("a new tag, forget and alwaysCheck all read the note again", (t) => {
  const file = fixture(t);
  const cache = createNoteCache({ parse: (text) => text, alwaysCheck: (text) => text.startsWith("open") });
  cache.get(file, "x");
  fs.writeFileSync(file, "open 1");
  assert.equal(cache.get(file, "y"), "open 1");
  fs.writeFileSync(file, "open two");
  assert.equal(cache.get(file, "y"), "open two");
  fs.writeFileSync(file, "closed");
  assert.equal(cache.get(file, "y"), "closed");
  cache.forget(file);
  fs.rmSync(file);
  assert.throws(() => cache.get(file, "y"), /ENOENT/);
});

test("warm loads ahead and skips what is missing", async (t) => {
  const file = fixture(t);
  let reads = 0;
  const cache = createNoteCache({ parse: (text, context) => { reads += 1; return text + context; } });
  await cache.warm([{ file: `${file}.gone`, tag: "x", context: "!" }, { file, tag: "x", context: "!" }]);
  assert.equal(cache.get(file, "x", "!"), "one!");
  assert.equal(reads, 1);
});

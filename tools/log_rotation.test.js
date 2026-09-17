"use strict";

// Nothing rotated: meeting-audio-capture.log had reached 93.7 MB and the whole
// ~/.openclaw/logs directory 115 MB. A 94 MB log is a log nobody greps, which
// turns the most useful diagnostic in this system into one nobody reads.

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { rotateIfNeeded, appendLine, openAppendFd, logDirectorySize } = require("./log_rotation.js");

function tempFile(name = "test.log") {
  return path.join(fs.mkdtempSync(path.join(os.tmpdir(), "even-log-")), name);
}

test("a file under the limit is left alone", () => {
  const file = tempFile();
  fs.writeFileSync(file, "small\n");
  assert.equal(rotateIfNeeded(file, { maxBytes: 1024 }), false);
  assert.equal(fs.existsSync(`${file}.1`), false);
  assert.equal(fs.readFileSync(file, "utf8"), "small\n");
});

test("a file over the limit is rotated and a fresh one takes its place", () => {
  const file = tempFile();
  fs.writeFileSync(file, "x".repeat(2048));
  assert.equal(rotateIfNeeded(file, { maxBytes: 1024 }), true);
  assert.equal(fs.existsSync(`${file}.1`), true, "the old content must be kept, not discarded");
  assert.equal(fs.statSync(`${file}.1`).size, 2048);
  assert.equal(fs.existsSync(file), false, "the live file is recreated by the next append, not by rotation");
});

test("generations shift oldest-first, so nothing is overwritten while still needed", () => {
  const file = tempFile();
  fs.writeFileSync(`${file}.1`, "gen1");
  fs.writeFileSync(`${file}.2`, "gen2");
  fs.writeFileSync(file, "x".repeat(2048));

  rotateIfNeeded(file, { maxBytes: 1024, keep: 3 });

  assert.equal(fs.statSync(`${file}.1`).size, 2048, "the live file became .1");
  assert.equal(fs.readFileSync(`${file}.2`, "utf8"), "gen1");
  assert.equal(fs.readFileSync(`${file}.3`, "utf8"), "gen2");
});

test("history is bounded: the oldest generation is dropped", () => {
  const file = tempFile();
  for (let index = 1; index <= 3; index += 1) fs.writeFileSync(`${file}.${index}`, `gen${index}`);
  fs.writeFileSync(file, "x".repeat(2048));

  rotateIfNeeded(file, { maxBytes: 1024, keep: 3 });

  assert.equal(fs.existsSync(`${file}.4`), false, "keep=3 must not leave a fourth generation");
  assert.equal(fs.readFileSync(`${file}.2`, "utf8"), "gen1");
});

test("repeated rotation stays bounded rather than growing forever", () => {
  const file = tempFile();
  for (let round = 0; round < 12; round += 1) {
    fs.writeFileSync(file, "x".repeat(2048));
    rotateIfNeeded(file, { maxBytes: 1024, keep: 3 });
  }
  const siblings = fs.readdirSync(path.dirname(file));
  assert.ok(siblings.length <= 4, `expected at most the live file plus 3 generations, got ${siblings.join(", ")}`);
});

test("appendLine rotates before it writes, and creates the directory", () => {
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "even-log-")), "nested", "deep.log");
  assert.equal(appendLine(file, "first", { maxBytes: 64 }), true);
  appendLine(file, "y".repeat(200), { maxBytes: 64 });
  appendLine(file, "after rotation", { maxBytes: 64 });

  assert.match(fs.readFileSync(file, "utf8"), /after rotation/);
  assert.equal(fs.existsSync(`${file}.1`), true);
});

test("a line always ends with exactly one newline", () => {
  const file = tempFile();
  appendLine(file, "no newline");
  appendLine(file, "has newline\n");
  assert.equal(fs.readFileSync(file, "utf8"), "no newline\nhas newline\n");
});

test("a logger never throws at its caller", () => {
  // A logger that crashes the process it is instrumenting is worse than a log
  // that grows. An unwritable path must be a false, not an exception.
  assert.equal(rotateIfNeeded("/nonexistent\u0000path/x.log", { maxBytes: 1 }), false);
  assert.equal(appendLine("/nonexistent\u0000path/x.log", "line"), false);
});

test("openAppendFd rotates at open time and returns a usable descriptor", () => {
  const file = tempFile();
  fs.writeFileSync(file, "x".repeat(2048));
  const fd = openAppendFd(file, { maxBytes: 1024 });
  try {
    fs.writeSync(fd, "child output\n");
  } finally {
    fs.closeSync(fd);
  }
  assert.equal(fs.readFileSync(file, "utf8"), "child output\n");
  assert.equal(fs.statSync(`${file}.1`).size, 2048, "the previous run's output is preserved");
});

test("logDirectorySize reports what the logs actually cost", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "even-log-"));
  fs.writeFileSync(path.join(dir, "a.log"), "x".repeat(3000));
  fs.writeFileSync(path.join(dir, "b.log"), "x".repeat(1000));
  const size = logDirectorySize(dir);
  assert.equal(size.files, 2);
  assert.equal(size.bytes, 4000);
  assert.equal(size.largest[0].name, "a.log");
});

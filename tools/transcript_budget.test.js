"use strict";

/**
 * The property that matters: an answer must never be dropped because the
 * question was long. The old builders walked the messages in order against one
 * shared budget and broke at the first overflow, so a pasted Jira page in
 * message 1 meant message 2 — the answer — was simply not in the file.
 */

const test = require("node:test");
const assert = require("node:assert/strict");

const { allocate, buildTranscript } = require("./transcript_budget.js");
const label = (role) => (role === "assistant" ? "Claude" : "Você");

const msg = (role, length) => ({ role, text: "x".repeat(length) });

// --- the regression ----------------------------------------------------------

test("a huge question never costs us the answer", () => {
  const { lines, truncated } = buildTranscript(
    [msg("user", 20000), { role: "assistant", text: "Use the DELETE endpoint." }],
    { limit: 6000, label },
  );
  const text = lines.join("\n");
  assert.ok(truncated);
  assert.match(text, /\*\*Claude:\*\*/, "the answer must be present");
  assert.match(text, /Use the DELETE endpoint\./, "and short enough to survive in full");
});

test("every message appears, however many there are", () => {
  const messages = Array.from({ length: 12 }, (_, i) => msg(i % 2 ? "assistant" : "user", 4000));
  const { lines } = buildTranscript(messages, { limit: 6000, label });
  const turns = lines.filter((line) => line.startsWith("**")).length;
  assert.equal(turns, 12, "no turn may be dropped");
});

test("the total stays within the budget", () => {
  const messages = Array.from({ length: 8 }, (_, i) => msg(i % 2 ? "assistant" : "user", 5000));
  const limit = 6000;
  const { lines } = buildTranscript(messages, { limit, label });
  const spent = lines.filter(Boolean).reduce((sum, line) => sum + line.length, 0);
  assert.ok(spent <= limit + 8 * 4, `spent ${spent}, limit ${limit}`);
});

// --- leaving normal conversations alone --------------------------------------

test("a conversation that fits is returned untouched", () => {
  const messages = [
    { role: "user", text: "Qual o endpoint?" },
    { role: "assistant", text: "DELETE /payment/checkout-forms/{PPID}." },
  ];
  const { lines, truncated } = buildTranscript(messages, { limit: 12000, label });
  assert.equal(truncated, false);
  assert.deepEqual(lines.filter(Boolean), [
    "**Você:** Qual o endpoint?",
    "**Claude:** DELETE /payment/checkout-forms/{PPID}.",
  ]);
});

test("short messages keep their full text and fund the long one", () => {
  const { lines } = buildTranscript(
    [{ role: "user", text: "oi" }, msg("assistant", 9000), { role: "user", text: "obrigado" }],
    { limit: 3000, label },
  );
  const text = lines.join("\n");
  assert.match(text, /\*\*Você:\*\* oi/, "a two-character turn is never cut");
  assert.match(text, /\*\*Você:\*\* obrigado/);
  // The long one gets what the short ones did not use, so well above an equal third.
  const longLine = lines.find((line) => line.startsWith("**Claude:**"));
  assert.ok(longLine.length > 2000, `long message got only ${longLine.length}`);
});

// --- allocation ---------------------------------------------------------------

test("allocate returns the lengths unchanged when everything fits", () => {
  assert.deepEqual(allocate([10, 20, 30], 100), [10, 20, 30]);
});

test("allocate never exceeds the limit and never gives more than asked", () => {
  const lengths = [50, 5000, 100, 9000];
  const out = allocate(lengths, 2000);
  assert.ok(out.reduce((a, b) => a + b, 0) <= 2000);
  out.forEach((value, i) => assert.ok(value <= lengths[i], `index ${i} got more than it wanted`));
});

test("allocate handles an empty conversation", () => {
  assert.deepEqual(allocate([], 100), []);
});

// --- edge cases ---------------------------------------------------------------

test("blank messages are skipped, not rendered as empty turns", () => {
  const { lines } = buildTranscript(
    [{ role: "user", text: "   " }, { role: "assistant", text: "resposta" }],
    { limit: 500, label },
  );
  assert.equal(lines.filter((line) => line.startsWith("**")).length, 1);
});

test("a turn with no room left still shows that it happened", () => {
  // Better a marked stub than a silent hole where an answer used to be.
  const messages = Array.from({ length: 40 }, (_, i) => msg(i % 2 ? "assistant" : "user", 900));
  const { lines } = buildTranscript(messages, { limit: 400, label });
  assert.equal(lines.filter((line) => line.startsWith("**")).length, 40);
});

test("no messages yields nothing rather than throwing", () => {
  assert.deepEqual(buildTranscript([], { limit: 100, label }), { lines: [], truncated: false });
  assert.deepEqual(buildTranscript(null, { limit: 100, label }), { lines: [], truncated: false });
});

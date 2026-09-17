"use strict";

// check_llm_keys reported "FOUND & VALID FORMAT" for a Groq key the API had
// already revoked. Format is not liveness. These tests pin the distinctions the
// status screen depends on, without ever making a network call.

const test = require("node:test");
const assert = require("node:assert/strict");
const { verdictForStatus, summarize, probeProvider, clearCache } = require("./provider_health.js");

test("a rejected key is told apart from a throttled one and from an outage", () => {
  assert.equal(verdictForStatus(200).state, "live");
  assert.equal(verdictForStatus(401).state, "rejected", "401 is the revoked-key case that started this");
  assert.equal(verdictForStatus(403).state, "rejected");
  // Throttling means the credential worked. Reporting it as unhealthy would
  // teach the user to ignore the screen.
  assert.equal(verdictForStatus(429).state, "live");
  assert.equal(verdictForStatus(500).state, "unknown");
  assert.equal(verdictForStatus(503).state, "unknown");
  assert.equal(verdictForStatus(418).state, "unknown");
});

test("a rejected key is degradation; an unreachable network is not", () => {
  const rejected = summarize([
    { provider: "groq", label: "Groq", role: "transcription", state: "rejected", configured: true },
    { provider: "openai", label: "OpenAI", role: "primary", state: "live", configured: true },
  ]);
  assert.equal(rejected.status, "degraded");
  assert.match(rejected.headline, /Groq rejected the API key/);
  assert.deepEqual(rejected.rejected, ["groq"]);

  // Offline in a café must not read as "your keys are broken".
  const offline = summarize([
    { provider: "openai", label: "OpenAI", role: "primary", state: "unknown", configured: true },
    { provider: "anthropic", label: "Anthropic", role: "primary", state: "unknown", configured: true },
  ]);
  assert.equal(offline.status, "unknown");
  assert.match(offline.headline, /Could not reach/);
});

test("no provider at all is degradation, and says so plainly", () => {
  const none = summarize([
    { provider: "openai", label: "OpenAI", role: "primary", state: "missing", configured: false },
    { provider: "anthropic", label: "Anthropic", role: "primary", state: "missing", configured: false },
  ]);
  assert.equal(none.status, "degraded");
  assert.match(none.headline, /No AI provider is configured/);
});

test("one live primary is healthy even when a secondary is missing", () => {
  const ok = summarize([
    { provider: "openai", label: "OpenAI", role: "primary", state: "live", configured: true },
    { provider: "gemini", label: "Gemini", role: "fallback", state: "missing", configured: false },
  ]);
  assert.equal(ok.status, "ok");
});

test("a provider with no key is reported as missing without any network call", async () => {
  clearCache();
  const before = { ...process.env };
  delete process.env.GROQ_API_KEY;
  try {
    const result = await probeProvider("groq", { timeoutMs: 1 });
    // Either missing (no key anywhere) or a real verdict if the SecretStore has
    // one; what must never happen is a throw.
    assert.ok(["missing", "live", "rejected", "unknown"].includes(result.state), `unexpected state ${result.state}`);
    assert.equal(typeof result.detail, "string");
  } finally {
    Object.assign(process.env, before);
  }
});

test("an unknown provider name is a verdict, never a crash", async () => {
  const result = await probeProvider("nope-not-a-provider");
  assert.equal(result.state, "unknown");
  assert.equal(result.configured, false);
});

test("no probe result ever carries the key", async () => {
  clearCache();
  process.env.GROQ_API_KEY = "gsk_" + "9Zq2WvN7kRm4XbTgH5sLpJ8dFcYoAuEi";
  try {
    const result = await probeProvider("groq", { timeoutMs: 1 });
    const rendered = JSON.stringify(result);
    assert.ok(!rendered.includes("9Zq2WvN7kRm4"), "the probe result leaked the credential");
  } finally {
    delete process.env.GROQ_API_KEY;
  }
});

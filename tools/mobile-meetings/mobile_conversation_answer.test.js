"use strict";

// Conversation mode is the "ask it something out loud and read the answer"
// mode. Two regressions made it useless in the field and both are locked here:
// the prompt told the model to refuse anything the meeting material did not
// cover, and the fast tier was routed through a reasoning model that overran
// its own call budget.

const test = require("node:test");
const assert = require("node:assert/strict");
const { MobileCopilotRouter, MODE_PROMPTS } = require("./mobile_copilot_router.cjs");

// Captures the system prompt the router hands the model, so the instruction is
// asserted as the model actually receives it rather than as a string constant.
function capturingRouter() {
  const seen = [];
  const generate = async (system, user) => {
    seen.push({ system, user });
    return { text: JSON.stringify({ shortAnswer: "Paris.", keyPoints: ["a", "b", "c"], spokenAnswer: "Paris is the capital of France.", details: "" }), provider: "test", model: "fast" };
  };
  return { seen, router: new MobileCopilotRouter({ lookupLocal: async () => [], lookupFact: async () => null, generateFast: generate, generateStrong: generate }) };
}

test("conversation answers from general knowledge when the meeting material does not cover the question", async () => {
  const { seen, router } = capturingRouter();
  const out = await router.answer({ mode: "conversation", language: "en", question: "What is the capital of France?", transcript: "", prepNotes: "" });
  assert.equal(out.degraded, false);
  assert.equal(out.shortAnswer, "Paris.");

  const system = seen[0].system;
  assert.match(system, /general knowledge/i, "conversation must be allowed to answer from general knowledge");
  assert.doesNotMatch(system, /Use only the supplied/i, "the evidence-only restriction must not come back");
  assert.doesNotMatch(system, /If the evidence does not cover the question, say so plainly/i);
  // The grounding preference and the anti-fabrication rule must survive.
  assert.match(system, /prefer them over your own knowledge/i);
  assert.match(system, /Never invent specifics/i);
});

test("interview modes keep their own strict rules", () => {
  // Inventing an employer or a metric in a live interview is a real harm;
  // failing to recall a capital city is not. Only conversation was relaxed,
  // and each interview mode keeps the guardrail that matters for it.
  const candidate = MODE_PROMPTS.interview("English");
  assert.match(candidate, /Use only their Prep Notes/i);
  assert.match(candidate, /never invent employers, projects, dates, metrics, tools or results/i);

  const interviewer = MODE_PROMPTS.interviewer("English");
  assert.match(interviewer, /never answer on their behalf/i);
  assert.match(interviewer, /Never write the candidate's answer/i);
});

test("the fast tier does not route through the reasoning model", () => {
  // Importing the service constructs a real engine, which reads and now also
  // prunes its storage directory. Without this it would do that against the
  // live vault: running the tests must never touch the user's meetings.
  process.env.MOBILE_MEETING_STORAGE_DIR = process.env.MOBILE_MEETING_STORAGE_DIR
    || require("fs").mkdtempSync(require("path").join(require("os").tmpdir(), "even-mobile-tier-"));
  const server = require("./mobile_meeting_server.cjs");
  const fast = server.tierRequestOptions("fast");
  const strong = server.tierRequestOptions("strong");

  assert.equal(fast.skipGlm, true, "the fast tier must skip GLM: it overran its own 4500 ms budget");
  assert.equal(fast.timeoutMs, 4500);
  assert.equal(fast.modelOverrides.anthropic, "claude-haiku-4-5-20251001");
  assert.equal(fast.modelOverrides, server.FAST_MODELS);

  // The deep path is deliberate and has 18 s to spend, so it keeps the chain.
  assert.notEqual(strong.skipGlm, true);
  assert.equal(strong.timeoutMs, 18000);
  assert.equal(strong.modelOverrides, server.STRONG_MODELS);

  // Caller options still win where they are not tier decisions.
  assert.equal(server.tierRequestOptions("fast", { maxTokens: 450 }).maxTokens, 450);
});

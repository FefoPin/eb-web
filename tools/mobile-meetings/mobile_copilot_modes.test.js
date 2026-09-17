"use strict";

// Conversation / Interview — Candidate / Interview — Interviewer behaviour of
// the mobile-only Copilot router. Every case is deterministic: fixed fixtures,
// scripted generators, no network and no clock dependency.

const test = require("node:test");
const assert = require("node:assert/strict");
const { MobileCopilotRouter } = require("./mobile_copilot_router.cjs");
const { STRINGS } = require("./mobile_copilot_language.cjs");
const fixtures = require("./fixtures/mobile_meeting_fixtures.cjs");

function router(options = {}) {
  const generateFast = options.generateFast || fixtures.scriptedGenerator({ default: fixtures.MODEL_JSON.conversationEn });
  return {
    router: new MobileCopilotRouter({ ...options, generateFast, generateStrong: options.generateStrong || generateFast }),
    generateFast,
  };
}

test("the same Prep Note and transcript produce three different products, one per mode", async () => {
  const shared = { prepNotes: fixtures.PREP_EN, transcript: fixtures.transcriptText("candidateTurnEn"), title: "Product Owner interview" };
  const generateFast = fixtures.scriptedGenerator({ interviewer: fixtures.MODEL_JSON.interviewerQuestion, default: fixtures.MODEL_JSON.conversationEn });
  const { router: engine } = router({ generateFast });

  const conversation = await engine.answer({ ...shared, mode: "conversation", question: fixtures.QUESTIONS.en });
  const candidate = await engine.answer({ ...shared, mode: "interview", question: fixtures.QUESTIONS.en });
  const interviewer = await engine.answer({ ...shared, mode: "interviewer" });

  assert.equal(conversation.kind, "answer");
  assert.equal(candidate.kind, "candidate_answer");
  assert.equal(interviewer.kind, "interviewer_question");

  // Candidate speaks in the first person from the prepared answer.
  assert.equal(candidate.route, "prep");
  assert.match(candidate.spokenAnswer, /^I score every idea/);
  assert.equal(candidate.keyPoints.length, 3);

  // The interviewer gets a question to ask, never the candidate's answer.
  assert.match(interviewer.shortAnswer, /\?$/);
  assert.notEqual(interviewer.shortAnswer, candidate.shortAnswer);
  assert.doesNotMatch(interviewer.shortAnswer, /^I score every idea/);
});

test("interviewer mode refuses to hand back a candidate answer, even when the model writes one", async () => {
  const generateFast = fixtures.scriptedGenerator({ interviewer: fixtures.MODEL_JSON.interviewerWrong });
  const { router: engine } = router({ generateFast });
  const answer = await engine.answer({ mode: "interviewer", prepNotes: fixtures.PREP_EN, transcript: fixtures.transcriptText("candidateTurnEn") });

  assert.equal(answer.route, "interviewer-fallback");
  assert.match(answer.shortAnswer, /\?$/);
  assert.doesNotMatch(answer.shortAnswer, /I led the migration/);
  // The fallback quotes the candidate's own words instead of inventing a topic.
  assert.match(answer.shortAnswer, /payments migration/);
  assert.deepEqual(answer.keyPoints, STRINGS.en.listenFor);
});

test("an interviewer follow-up is built on the candidate's latest answer and the Prep focus", async () => {
  const generateFast = fixtures.scriptedGenerator({ interviewer: fixtures.MODEL_JSON.interviewerQuestion });
  const { router: engine } = router({ generateFast });
  const answer = await engine.answer({ mode: "interviewer", prepNotes: fixtures.PREP_EN, transcript: fixtures.transcriptText("candidateTurnEn"), title: "Product Owner interview" });

  assert.equal(answer.route, "interviewer-model");
  assert.equal(answer.shortAnswer, "What was the hardest trade-off in that migration?");
  assert.match(generateFast.calls[0].system, /CONDUCT the interview/);
  assert.match(generateFast.calls[0].system, /Never write the candidate's answer/);
  assert.match(generateFast.calls[0].user, /Candidate's latest answer:\nI led the Atlas payments migration/);
  const chips = answer.evidence.map((chip) => chip.kind);
  assert.ok(chips.includes("transcript"), "the candidate answer is cited as evidence");
  assert.match(answer.why, /candidate's latest answer/i);
});

test("every interviewer field is validated, not just the short answer", async () => {
  // A model that puts a question in one field and candidate prose in the other
  // must not get the prose onto the "ask it out loud" line.
  const mixed = JSON.stringify({
    shortAnswer: "What was the hardest trade-off in that migration?",
    keyPoints: ["Owned delivery", "Six engineers", "Two years"],
    spokenAnswer: "I led the migration end to end and delivered it on time.",
    details: "",
  });
  const { router: engine } = router({ generateFast: fixtures.scriptedGenerator({ interviewer: mixed }) });
  const answer = await engine.answer({ mode: "interviewer", transcript: fixtures.transcriptText("candidateTurnEn") });
  assert.match(answer.shortAnswer, /\?$/);
  assert.match(answer.spokenAnswer, /\?$/);
  assert.doesNotMatch(answer.spokenAnswer, /I led the migration/);

  // Clipping a long question must not turn it into a statement.
  const long = JSON.stringify({
    shortAnswer: `Given everything you just described about that migration, what was the single hardest trade-off you had to make between delivery speed and payment correctness, and how exactly did you decide it?`,
    keyPoints: ["A", "B", "C"], spokenAnswer: "?", details: "",
  });
  const clipped = await router({ generateFast: fixtures.scriptedGenerator({ interviewer: long }) })
    .router.answer({ mode: "interviewer", transcript: fixtures.transcriptText("candidateTurnEn") });
  assert.ok(clipped.shortAnswer.split(/\s+/).length <= 24);
  assert.match(clipped.shortAnswer, /\?$/);
});

test("a source that times out is disclosed even when the model still answers", async () => {
  const generateFast = fixtures.scriptedGenerator({ default: fixtures.MODEL_JSON.conversationEn });
  const engine = new MobileCopilotRouter({ generateFast, lookupLocal: () => new Promise(() => {}), deadlines: { localMs: 25 } });
  const answer = await engine.answer({ mode: "conversation", question: "What did our team decide about checkout?", transcript: fixtures.transcriptText("conversationEn") });

  assert.equal(answer.route, "fast-model");
  assert.equal(answer.degraded, true, "the answer is missing a source it should have had");
  assert.ok(answer.evidence.some((chip) => /timed out/i.test(String(chip.label))), "the lost source is named in the evidence");
});

test("an interviewer with no candidate answer yet offers a neutral opening and calls no model", async () => {
  const generateFast = fixtures.scriptedGenerator({ default: "SHOULD NOT RUN" });
  const { router: engine } = router({ generateFast });
  const answer = await engine.answer({ mode: "interviewer", prepNotes: fixtures.PREP_EN, transcript: "" });

  assert.equal(answer.route, "interviewer-opening");
  assert.equal(answer.shortAnswer, STRINGS.en.openingQuestion);
  assert.equal(answer.sourceType, "no-context");
  assert.equal(generateFast.calls.length, 0);
});

test("each language answers in its own words, including every deterministic fallback", async () => {
  const cases = [
    { language: "auto", prep: fixtures.PREP_EN, question: fixtures.QUESTIONS.en, expected: "en", opening: /^I score every idea/ },
    { language: "auto", prep: fixtures.PREP_FR, question: fixtures.QUESTIONS.fr, expected: "fr", opening: /^Je note chaque idée/ },
    { language: "auto", prep: fixtures.PREP_PT, question: fixtures.QUESTIONS["pt-BR"], expected: "pt-BR", opening: /^Eu pontuo cada ideia/ },
  ];
  for (const item of cases) {
    const generateFast = fixtures.scriptedGenerator({ default: "SHOULD NOT RUN" });
    const { router: engine } = router({ generateFast });
    const answer = await engine.answer({ mode: "interview", language: item.language, prepNotes: item.prep, question: item.question });
    assert.equal(answer.language, item.expected, item.expected);
    assert.equal(answer.route, "prep", item.expected);
    assert.match(answer.spokenAnswer, item.opening, item.expected);
    assert.equal(generateFast.calls.length, 0, `${item.expected} answered without a model call`);

    // A stalled source must degrade in the meeting's language, not in English.
    const stalled = new MobileCopilotRouter({ generateFast: fixtures.neverResolvingGenerator(), deadlines: { fastMs: 25 } });
    const degraded = await stalled.answer({ mode: "conversation", language: item.expected, question: fixtures.QUESTIONS.unprepared, transcript: fixtures.transcriptText("partial") });
    assert.equal(degraded.language, item.expected);
    assert.equal(degraded.shortAnswer, STRINGS[item.expected].unavailableShort);
    assert.deepEqual(degraded.keyPoints, STRINGS[item.expected].unavailablePoints);
  }
});

test("an empty meeting says so instead of inventing an answer", async () => {
  const generateFast = fixtures.scriptedGenerator({ default: "SHOULD NOT RUN" });
  const { router: engine } = router({ generateFast });
  const answer = await engine.answer({ mode: "conversation", question: "", transcript: "", prepNotes: "" });

  assert.equal(answer.sourceType, "insufficient-evidence");
  assert.equal(answer.route, "no-evidence");
  assert.equal(answer.shortAnswer, STRINGS.en.insufficientShort);
  assert.equal(answer.keyPoints.length, 3);
  assert.equal(generateFast.calls.length, 0);
});

test("a bare fragment asks for a repeat instead of guessing a subject", async () => {
  const generateFast = fixtures.scriptedGenerator({ default: "SHOULD NOT RUN" });
  const { router: engine } = router({ generateFast });
  const answer = await engine.answer({ mode: "conversation", question: fixtures.QUESTIONS.ambiguous, transcript: "", prepNotes: "" });

  assert.equal(answer.sourceType, "needs-clarification");
  assert.equal(answer.shortAnswer, STRINGS.en.clarifyShort);
  assert.equal(generateFast.calls.length, 0);

  // With transcript context the same fragment is answerable, so it is answered.
  const grounded = fixtures.scriptedGenerator({ default: fixtures.MODEL_JSON.conversationEn });
  const second = await router({ generateFast: grounded }).router.answer({ mode: "conversation", question: fixtures.QUESTIONS.ambiguous, transcript: fixtures.transcriptText("conversationEn") });
  assert.equal(second.route, "fast-model");
  assert.equal(grounded.calls.length, 1);
});

test("a partial transcript still grounds the answer and is cited", async () => {
  const generateFast = fixtures.scriptedGenerator({ default: fixtures.MODEL_JSON.conversationEn });
  const { router: engine } = router({ generateFast });
  const answer = await engine.answer({ mode: "conversation", question: fixtures.QUESTIONS.unprepared, transcript: fixtures.transcriptText("partial"), prepNotes: fixtures.PREP_EN });

  assert.equal(answer.route, "fast-model");
  assert.match(generateFast.calls[0].user, /So about the checkout migration/);
  const transcriptChip = answer.evidence.find((chip) => chip.kind === "transcript");
  assert.ok(transcriptChip, "the transcript is listed as evidence");
  assert.match(transcriptChip.label, /1 segment$/);
  assert.equal(answer.why, STRINGS.en.whyModel);
});

test("a Prep Note that answers the same question twice is disclosed, not silently resolved", async () => {
  const generateFast = fixtures.scriptedGenerator({ default: "SHOULD NOT RUN" });
  const { router: engine } = router({ generateFast });
  const answer = await engine.answer({ mode: "interview", question: fixtures.QUESTIONS.quality, prepNotes: fixtures.PREP_CONFLICTING });

  assert.equal(answer.route, "prep");
  assert.equal(answer.ambiguous, true);
  assert.match(answer.details, /more than once/);
  assert.equal(answer.evidence.filter((chip) => chip.kind === "prep").length, 2);
  assert.equal(generateFast.calls.length, 0);
});

test("a stalled model degrades truthfully and quickly instead of hanging the meeting", async () => {
  const generateFast = fixtures.neverResolvingGenerator();
  const engine = new MobileCopilotRouter({ generateFast, generateStrong: generateFast, deadlines: { fastMs: 30 } });
  const started = Date.now();
  const answer = await engine.answer({ mode: "interview", question: fixtures.QUESTIONS.unprepared, transcript: fixtures.transcriptText("conversationEn") });

  assert.ok(Date.now() - started < 2000, "the deadline releases the answer");
  assert.equal(answer.timedOut, true);
  assert.equal(answer.degraded, true);
  assert.equal(answer.route, "timeout");
  assert.equal(answer.sourceType, "unavailable");
  assert.equal(answer.shortAnswer, STRINGS.en.unavailableShort);
  assert.equal(generateFast.calls.length, 1);
});

test("a stalled local lookup cannot hold an answer hostage", async () => {
  const generateFast = fixtures.scriptedGenerator({ default: fixtures.MODEL_JSON.conversationEn });
  const engine = new MobileCopilotRouter({ generateFast, lookupLocal: () => new Promise(() => {}), deadlines: { localMs: 25 } });
  const answer = await engine.answer({ mode: "conversation", question: "What did our team decide about checkout?", transcript: fixtures.transcriptText("conversationEn") });

  assert.equal(answer.route, "fast-model");
  assert.equal(answer.sourceType, "model");
  assert.equal(generateFast.calls.length, 1);
});

test("a confident Prep answer is served before any local, factual or model call", async () => {
  let externalCalls = 0;
  const engine = new MobileCopilotRouter({
    lookupLocal: async () => { externalCalls += 1; return []; },
    lookupFact: async () => { externalCalls += 1; return null; },
    generateFast: async () => { externalCalls += 1; return "SHOULD NOT RUN"; },
  });
  const answer = await engine.answer({ mode: "conversation", question: "How do you handle a founder who adds an idea mid-sprint?", prepNotes: fixtures.PREP_EN });

  assert.equal(answer.route, "prep");
  assert.equal(answer.sourceType, "prep-note");
  assert.equal(externalCalls, 0);
  assert.equal(answer.evidence[0].kind, "prep");
  assert.match(answer.why, /Prepared answer from your Prep Note section/);
});

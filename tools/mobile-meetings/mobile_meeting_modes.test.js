"use strict";

// Engine-level behaviour of the three mobile meeting modes: when automatic
// guidance is allowed to fire, what it is built from, and what happens when a
// mode changes, a source fails or the session ends mid-generation.

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { MobileMeetingEngine } = require("./mobile_meeting_engine.cjs");
const { MobileCopilotRouter } = require("./mobile_copilot_router.cjs");
const fixtures = require("./fixtures/mobile_meeting_fixtures.cjs");

function routed(overrides = {}) {
  return {
    id: `routed_${Math.random().toString(16).slice(2)}`, at: "2026-08-18T10:00:00.000Z",
    mode: "conversation", kind: "answer", language: "en", question: "",
    shortAnswer: "Canned short answer.", keyPoints: ["One", "Two", "Three"], spokenAnswer: "Canned spoken answer.", details: "",
    sourceType: "model", sourceRefs: [], evidence: [], why: "", ambiguous: false, degraded: false, timedOut: false,
    modelProvider: "test", modelName: "canned", route: "fast-model", latency: { totalMs: 1 },
    ...overrides,
  };
}

function harness(options = {}) {
  let now = Date.parse("2026-08-18T10:00:00Z");
  const dir = options.storageDir || fs.mkdtempSync(path.join(os.tmpdir(), "even-mobile-modes-"));
  const spoken = [...(options.transcribeQueue || [])];
  const engine = new MobileMeetingEngine({
    storageDir: dir,
    now: () => now,
    audioFlushBytes: 8,
    transcribe: async () => ({ text: spoken.shift() ?? "", provider: "test", model: "fixture" }),
    ...options.engine,
  });
  const say = async (text, speakerRole = "unknown") => {
    spoken.push(text);
    const speech = Buffer.alloc(20);
    for (let index = 0; index < speech.length; index += 2) speech.writeInt16LE(2500, index);
    engine.ingestAudio(speech, { speakerRole });
    await engine.flushAudio();
    await engine.copilotQueue;
  };
  return { engine, dir, say, advance: (ms) => { now += ms; }, now: () => now };
}

test("interviewer guidance waits for a substantive candidate answer", async () => {
  const seen = [];
  const { engine } = harness({ engine: { copilotRouter: { answer: async (input) => { seen.push(input); return routed({ mode: "interviewer", kind: "interviewer_question", shortAnswer: "What did that cost you?" }); } } } });
  engine.start({ title: "Interview", mode: "interviewer" });

  // The interviewer's own question is not something to follow up on.
  assert.equal(engine.scheduleAutomaticGuidance("Tell me about a project you owned."), false);
  // Neither is an acknowledgement.
  assert.equal(engine.scheduleAutomaticGuidance("Sure, absolutely."), false);
  assert.equal(seen.length, 0);

  assert.equal(engine.scheduleAutomaticGuidance("I led the Atlas payments migration for two years with a team of six engineers."), true);
  await engine.copilotQueue;
  assert.equal(seen.length, 1);
  assert.equal(seen[0].mode, "interviewer");
  assert.equal(engine.snapshot().active.currentHint.category, "INTERVIEWER_QUESTION");
  assert.equal(engine.snapshot().active.currentHint.kind, "interviewer_question");
});

test("an interviewer follow-up is built from the candidate's whole turn, not one stray sentence", async () => {
  const seen = [];
  const { engine, say, advance } = harness({ engine: { copilotRouter: { answer: async (input) => { seen.push(input); return routed({ mode: "interviewer", kind: "interviewer_question", shortAnswer: "Which part was hardest?" }); } } } });
  engine.start({ title: "Interview", mode: "interviewer" });
  await say("Tell me about a project you owned.");
  await say("I led the Atlas payments migration for two years.");
  advance(11000); // past the automatic-guidance throttle
  await say("We moved eleven services and kept the checkout conversion flat.");

  assert.equal(seen.length, 2, "each substantive answer earns one follow-up");
  const last = seen.at(-1);
  assert.match(last.candidateAnswer, /I led the Atlas payments migration for two years\. We moved eleven services/);
  assert.doesNotMatch(last.candidateAnswer, /Tell me about a project/, "the interviewer's own question is not part of the candidate turn");
  assert.equal(last.question, "");
});

test("switching mode drops guidance that belongs to the previous mode", async () => {
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  const { engine } = harness({
    engine: {
      generateFast: async () => { await gate; return JSON.stringify({ shortAnswer: "Late conversation answer", keyPoints: ["A", "B", "C"], spokenAnswer: "Late", details: "" }); },
      lookupLocal: async () => [], lookupFact: async () => null,
    },
  });
  engine.start({ title: "Mixed", mode: "conversation" });
  assert.equal(engine.scheduleAutomaticGuidance("What should we do about the checkout migration now?"), true);
  await new Promise((resolve) => setImmediate(resolve));

  engine.setMode("interviewer");
  release();
  await engine.copilotQueue;

  const active = engine.snapshot().active;
  assert.equal(active.mode, "interviewer");
  assert.equal(active.currentHint, null, "a conversation answer must not surface as interviewer guidance");
  assert.equal(active.copilotAnswers.length, 0);
  assert.equal(active.lastAutoContext, "", "the new mode re-arms automatic guidance");
});

test("a failing Copilot leaves a recoverable error, never a stuck loading state", async () => {
  const { engine } = harness({ engine: { copilotRouter: { answer: async () => { throw new Error("copilot_unreachable"); } } } });
  engine.start({ title: "Failure", mode: "interview" });

  await assert.rejects(() => engine.createInterviewHint("How do you handle conflict?", false), /copilot_unreachable/);
  const state = engine.snapshot();
  assert.equal(state.presentation.manualAnswerStatus, "error");
  assert.equal(state.active.copilotLastError, "copilot_unreachable");
  assert.equal(state.active.currentHint, null, "no invented hint is published on failure");
});

test("a timed-out manual answer reports error status and keeps its truthful text", async () => {
  const copilotRouter = new MobileCopilotRouter({ generateFast: fixtures.neverResolvingGenerator(), deadlines: { fastMs: 25 } });
  const { engine } = harness({ engine: { copilotRouter } });
  engine.start({ title: "Slow", mode: "conversation" });
  const answer = await engine.answer("What is our team holiday policy?");

  assert.equal(answer.timedOut, true);
  assert.equal(engine.snapshot().presentation.manualAnswerStatus, "error");
  assert.equal(engine.snapshot().active.currentHint.answer, answer.shortAnswer);
  assert.equal(engine.snapshot().active.currentHint.sourceType, "unavailable");
});

test("a manual candidate answer is not replaced by automatic interviewer guidance while it is being read", async () => {
  const { engine, advance } = harness({
    engine: {
      copilotRouter: {
        answer: async (input) => (input.mode === "interviewer"
          ? routed({ mode: "interviewer", kind: "interviewer_question", shortAnswer: "What did that cost you?" })
          : routed({ mode: "interview", kind: "candidate_answer", shortAnswer: "I owned the migration end to end." })),
      },
    },
  });
  engine.start({ title: "Interview", mode: "interview" });
  const manual = await engine.createInterviewHint("Tell me about a project you owned.", false);
  assert.equal(engine.snapshot().active.currentHint.priority, 100);

  engine.setMode("interviewer");
  await engine.createInterviewerHint("I led the Atlas payments migration for two years with six engineers.", true);
  const held = engine.snapshot().active;
  assert.equal(held.currentHint.id, manual.id, "priority 90 cannot evict a manual answer inside its read window");
  assert.equal(held.pendingHint.kind, "interviewer_question");

  advance(20000);
  assert.equal(engine.snapshot().active.currentHint.kind, "interviewer_question", "the queued question appears once the read window closes");
});

test("finishing mid-generation publishes nothing and saves a clean session", async () => {
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  const { engine } = harness({
    engine: {
      generateFast: async () => { await gate; return JSON.stringify({ shortAnswer: "Too late", keyPoints: ["A", "B", "C"], spokenAnswer: "Too late", details: "" }); },
      lookupLocal: async () => [], lookupFact: async () => null,
    },
  });
  engine.start({ title: "Ends early", mode: "conversation" });
  const pending = engine.answer("What did we decide about the checkout migration?");
  await new Promise((resolve) => setImmediate(resolve));

  const finished = await engine.finish();
  release();
  const late = await pending;

  assert.equal(late.suppressed, true);
  assert.equal(finished.completed.copilotAnswers.length, 0);
  assert.equal(finished.completed.source, "mobile-g2");
  assert.equal(engine.snapshot().active, null);
});

test("an AUTO meeting answers in the language the transcriber actually detected", async () => {
  const seen = [];
  const { engine, say } = harness({
    engine: {
      copilotRouter: { answer: async (input) => { seen.push(input); return routed({ language: "pt-BR" }); } },
      transcribe: async () => ({ text: "Qual foi a decisao principal?", provider: "test", language: "pt-BR" }),
    },
  });
  engine.start({ title: "Reunião", language: "auto", mode: "conversation" });
  await say("Qual foi a decisao principal?");

  assert.equal(engine.snapshot().active.detectedLanguage, "pt-BR");
  assert.equal(seen.at(-1).language, "pt-BR", "the router must not be told the session is still on auto");
});

test("a candidate answer split into short segments still earns a follow-up", async () => {
  const seen = [];
  const { engine, say } = harness({ engine: { copilotRouter: { answer: async (input) => { seen.push(input); return routed({ mode: "interviewer", kind: "interviewer_question", shortAnswer: "And what broke first?" }); } } } });
  engine.start({ title: "Interview", mode: "interviewer" });
  await say("Tell me about a project you owned.");
  // No single segment reaches six words; the turn does.
  await say("I led the migration.");
  await say("It took two years.");

  assert.equal(seen.length, 1);
  assert.match(seen[0].candidateAnswer, /I led the migration\. It took two years\./);
});

test("an answer that merely contains an interrogative is not mistaken for a question", async () => {
  const seen = [];
  const { engine, say } = harness({ engine: { copilotRouter: { answer: async (input) => { seen.push(input); return routed({ mode: "interviewer", kind: "interviewer_question", shortAnswer: "What did that cost?" }); } } } });
  engine.start({ title: "Interview", mode: "interviewer" });
  await say("I explained how I handled it when the payment provider failed.");

  assert.equal(seen.length, 1, "a candidate sentence containing 'how' is still a candidate answer");
  assert.match(seen[0].candidateAnswer, /I explained how I handled it/);
});

test("guidance that never publishes releases its topic instead of blocking it forever", async () => {
  let calls = 0;
  const { engine, advance } = harness({
    engine: {
      copilotRouter: {
        answer: async () => {
          calls += 1;
          if (calls === 1) throw new Error("transient_copilot_failure");
          return routed({ mode: "interviewer", kind: "interviewer_question", shortAnswer: "What did that cost you?" });
        },
      },
    },
  });
  engine.start({ title: "Interview", mode: "interviewer" });
  const turn = "I led the Atlas payments migration for two years with six engineers.";

  assert.equal(engine.scheduleAutomaticGuidance(turn), true);
  await engine.copilotQueue;
  assert.equal(engine.snapshot().active.lastAutoContext, "", "a failed attempt must not claim the topic");

  advance(11000);
  assert.equal(engine.scheduleAutomaticGuidance(turn), true, "the same topic can be retried");
  await engine.copilotQueue;
  assert.equal(calls, 2);
  assert.match(engine.snapshot().active.currentHint.answer, /What did that cost you/);
});

test("switching mode clears an automatic hint but never a manual one", async () => {
  const { engine } = harness({
    engine: { copilotRouter: { answer: async () => routed({ mode: "interview", kind: "candidate_answer", shortAnswer: "I owned the migration end to end." }) } },
  });
  engine.start({ title: "Interview", mode: "interview" });

  await engine.createInterviewHint("Tell me about a project you owned.", true);
  assert.equal(engine.snapshot().active.currentHint.manual, false);
  engine.setMode("interviewer");
  assert.equal(engine.snapshot().active.currentHint, null, "a stale candidate answer must not linger in interviewer mode");

  engine.setMode("interview");
  const manual = await engine.createInterviewHint("Tell me about a project you owned.", false);
  engine.setMode("interviewer");
  assert.equal(engine.snapshot().active.currentHint.id, manual.id, "a manual answer the user asked for is theirs to finish reading");
});

test("a manual answer pressed moments after speech uses that speech", async () => {
  // Pressing Answer while the transcription of what was just said is still in
  // flight used to answer into an empty transcript and report, truthfully but
  // uselessly, that there was no evidence yet.
  const seen = [];
  let releaseTranscription;
  const gate = new Promise((resolve) => { releaseTranscription = resolve; });
  const { engine } = harness({
    engine: {
      transcribe: async () => { await gate; return { text: "We decided to keep the existing FX rule.", provider: "test" }; },
      copilotRouter: { answer: async (input) => { seen.push(input); return routed(); } },
    },
  });
  engine.start({ title: "Checkout", mode: "conversation" });
  const speech = Buffer.alloc(20);
  for (let index = 0; index < speech.length; index += 2) speech.writeInt16LE(2500, index);
  engine.ingestAudio(speech, { speakerRole: "other" });

  const pending = engine.answer("");
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(seen.length, 0, "the answer waits for the sentence instead of racing it");
  releaseTranscription();
  await pending;

  assert.equal(seen.length, 1);
  assert.match(seen[0].transcript, /existing FX rule/);
});

test("Candidate mode answers the interviewer, never the user's own words", async () => {
  const seen = [];
  const { engine, say, advance } = harness({ engine: { copilotRouter: { answer: async (input) => { seen.push(input); return routed({ mode: "interview", kind: "candidate_answer", shortAnswer: "I owned the migration end to end." }); } } } });
  engine.start({ title: "Interview", mode: "interview" });

  // The wearer thinking out loud is their answer, not a question to answer.
  await say("How did I put it last time? Something about the migration.", "self");
  assert.equal(seen.length, 0);
  assert.equal(engine.snapshot().active.transcript.at(-1).speaker, "self");

  advance(11000);
  await say("How did you handle the payment provider outage?", "other");
  assert.equal(seen.length, 1, "the interviewer's question is answered");
  assert.match(seen[0].question, /payment provider outage/);
});

test("Interviewer mode follows the candidate, never the user's own question", async () => {
  const seen = [];
  const { engine, say, advance } = harness({ engine: { copilotRouter: { answer: async (input) => { seen.push(input); return routed({ mode: "interviewer", kind: "interviewer_question", shortAnswer: "What did that cost you?" }); } } } });
  engine.start({ title: "Interview", mode: "interviewer" });

  // The wearer IS the interviewer: their own speech is never a candidate turn.
  await say("So tell me about the hardest project you have delivered recently.", "self");
  assert.equal(seen.length, 0);

  advance(11000);
  await say("I led the Atlas payments migration for two years with six engineers.", "other");
  assert.equal(seen.length, 1);
  assert.match(seen[0].candidateAnswer, /I led the Atlas payments migration/);
  assert.doesNotMatch(seen[0].candidateAnswer, /tell me about the hardest project/i, "the interviewer's own words are not part of the candidate turn");
});

test("Conversation mode still answers the wearer's own question, and unknown speakers behave as before", async () => {
  const seen = [];
  const { engine, say, advance } = harness({ engine: { copilotRouter: { answer: async (input) => { seen.push(input); return routed(); } } } });
  engine.start({ title: "Checkout", mode: "conversation" });

  // In a normal conversation the user may ask Even Brain directly.
  await say("What did we decide about the checkout migration?", "self");
  assert.equal(seen.length, 1);

  advance(11000);
  // Older hosts and the phone microphone report nothing; nothing regresses.
  await say("And what is the rollout date for the new provider?", "unknown");
  assert.equal(seen.length, 2);
  assert.equal(engine.snapshot().active.transcript.at(-1).speaker, "unknown");
});

test("a reconnect restores the hint with the identity the display needs", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "even-mobile-reconnect-"));
  const copilotRouter = { answer: async () => routed({ mode: "interviewer", kind: "interviewer_question", shortAnswer: "What was the hardest trade-off?", sourceType: "prep-guided", why: "Follow-up built on the candidate's latest answer." }) };
  const first = harness({ storageDir: dir, engine: { copilotRouter } });
  first.engine.start({ title: "Reconnect", mode: "interviewer", prepNotes: fixtures.PREP_EN });
  await first.engine.createInterviewerHint("I led the Atlas payments migration for two years.", false);

  const restored = new MobileMeetingEngine({ storageDir: dir, now: first.now, copilotRouter });
  const active = restored.snapshot().active;
  assert.equal(active.phase, "PAUSED", "an interrupted session comes back paused");
  assert.equal(active.mode, "interviewer");
  assert.equal(active.currentHint.kind, "interviewer_question");
  assert.equal(active.currentHint.sourceType, "prep-guided");
  assert.equal(active.interviewHints.length, 1);
  assert.equal(active.prepNotes, fixtures.PREP_EN);
});

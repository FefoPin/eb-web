"use strict";

// The "[object Object]" class of bug, closed at every layer that can produce it:
// the transcription result, the Copilot router's model JSON, the G2 renderer and
// the transcript store.

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { toDisplayText, toDisplayLine, isDisplayable, displayTextDiagnostics, resetDisplayTextDiagnostics } = require("./mobile_text_safety.cjs");
const g2 = require("./mobile_g2_display_core.cjs");
const { MobileMeetingEngine } = require("./mobile-meetings/mobile_meeting_engine.cjs");

const NO_OBJECT = /\[object |^object Object$/;

function speech(bytes = 640) {
  const buffer = Buffer.alloc(bytes);
  for (let index = 0; index + 1 < buffer.length; index += 2) buffer.writeInt16LE(3000, index);
  return buffer;
}

function engineWith(transcribe) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "even-textsafety-"));
  let now = Date.parse("2026-08-24T10:00:00Z");
  const engine = new MobileMeetingEngine({
    storageDir: dir, now: () => now, audioFlushBytes: 1 << 30,
    transcribe, generate: async () => "ok",
  });
  return { engine, dir, advance: (ms) => { now += ms; } };
}

// --- the formatter itself ---------------------------------------------------

test("toDisplayText never produces [object Object] for any input shape", () => {
  resetDisplayTextDiagnostics();
  const hostile = [
    {}, { provider: "groq", model: "whisper" }, [{ a: 1 }, { b: 2 }], new Error("boom"),
    Object.create(null), new Map([["a", 1]]), new Set([1]), Symbol.iterator ? {} : {},
    { toString: () => "[object Object]" }, NaN, Infinity, -Infinity,
  ];
  for (const value of hostile) {
    const out = toDisplayText(value, "test");
    assert.doesNotMatch(out, NO_OBJECT, `leaked for ${Object.prototype.toString.call(value)}`);
  }
  assert.ok(displayTextDiagnostics().rejected > 0, "rejections are counted, not silently swallowed");
});

test("toDisplayText passes real text through untouched and reads known shapes", () => {
  assert.equal(toDisplayText("Sentence one."), "Sentence one.");
  assert.equal(toDisplayText(42), "42");
  assert.equal(toDisplayText(false), "false");
  assert.equal(toDisplayText(null), "");
  assert.equal(toDisplayText(undefined), "");
  assert.equal(toDisplayText({ text: "from a known shape" }), "from a known shape");
  assert.equal(toDisplayText({ transcript: "whisper style" }), "whisper style");
  assert.equal(toDisplayText(["line one", "line two"]), "line one\nline two");
  assert.equal(toDisplayLine("  spaced   out  "), "spaced out");
});

test("an object with no usable string is rejected rather than guessed at", () => {
  resetDisplayTextDiagnostics();
  assert.equal(toDisplayText({ provider: "groq", bytes: 1024 }, "stt"), "");
  const diag = displayTextDiagnostics();
  assert.equal(diag.rejected, 1);
  assert.match(diag.lastReason, /object\{provider,bytes\}/);
  assert.equal(diag.lastContext, "stt");
  assert.equal(isDisplayable({ provider: "groq" }), false);
  assert.equal(isDisplayable("real text"), true);
});

// --- every transcript event shape the request lists -------------------------

test("every transcription result shape yields readable text or nothing", async () => {
  const shapes = [
    ["empty final (the reported bug)", { text: "", provider: "groq", model: "whisper-large-v3-turbo", language: "pt-BR" }, ""],
    ["normal final", { text: "We agreed to keep the rule.", provider: "groq" }, "We agreed to keep the rule."],
    ["bare string", "A plain string result", "A plain string result"],
    ["null text", { text: null, provider: "openai" }, ""],
    ["undefined text", { provider: "openai" }, ""],
    ["nested object where text belongs", { text: { value: "nested" }, provider: "groq" }, ""],
    ["array text", { text: ["a", "b"], provider: "groq" }, ""],
    ["whitespace only", { text: "   \n  ", provider: "groq" }, ""],
    ["whisper transcript key", { transcript: "via transcript key" }, "via transcript key"],
    ["long utterance", { text: "word ".repeat(200).trim() }, null],
    ["null result", null, ""],
    ["numeric junk", { text: 12345 }, ""],
  ];

  for (const [label, result, expected] of shapes) {
    const { engine } = engineWith(async () => result);
    engine.start({ title: label, mode: "conversation" });
    engine.ingestAudio(speech());
    await engine.flushAudio("test");
    const segments = engine.snapshot().active.transcript;
    const joined = segments.map((s) => s.text).join(" ");
    assert.doesNotMatch(joined, NO_OBJECT, `${label} leaked an object into the transcript`);
    if (expected === "") assert.equal(segments.length, 0, `${label} should store nothing, stored ${JSON.stringify(joined)}`);
    else if (expected !== null) assert.equal(segments[0]?.text, expected, `${label} stored ${JSON.stringify(joined)}`);
    else assert.ok(segments.length === 1 && segments[0].text.length > 100, `${label} should store the long utterance`);
    await engine.finish();
  }
});

test("a duplicate and a suppressed segment still store nothing corrupt", async () => {
  const { engine } = engineWith(async () => ({ text: "Thanks for watching", provider: "groq" }));
  engine.start({ title: "Hallucination", mode: "conversation" });
  engine.ingestAudio(speech());
  await engine.flushAudio("one");
  assert.equal(engine.snapshot().active.transcript.length, 0, "known hallucination is still suppressed");
  assert.doesNotMatch(JSON.stringify(engine.snapshot()), NO_OBJECT);
});

test("a reconnect-style STT error leaves the transcript clean", async () => {
  const { engine } = engineWith(async () => { throw new Error("mobile_stt_503"); });
  engine.start({ title: "Reconnect", mode: "conversation" });
  engine.ingestAudio(speech());
  await engine.flushAudio("one");
  const snap = engine.snapshot();
  assert.equal(snap.active.transcript.length, 0);
  assert.equal(snap.active.activePartial, "");
  assert.match(snap.active.stt.lastError, /mobile_stt_503/);
  assert.doesNotMatch(JSON.stringify(snap), NO_OBJECT);
});

// --- the Copilot path -------------------------------------------------------

test("a model that returns nested JSON never renders as [object Object]", async () => {
  const { MobileCopilotRouter } = require("./mobile-meetings/mobile_copilot_router.cjs");
  // Exactly the non-compliant shape a model produces when it over-structures:
  // shortAnswer as an object and keyPoints as objects rather than strings.
  const router = new MobileCopilotRouter({
    now: Date.now,
    lookupLocal: async () => [],
    lookupFact: async () => null,
    generateFast: async () => ({ text: JSON.stringify({
      shortAnswer: { text: "Use the existing FX rule." },
      keyPoints: [{ point: "It already covers this." }, { point: "No API change." }, { point: "Ship as is." }],
      spokenAnswer: { value: "You can use the existing rule." },
      details: "",
    }), provider: "test", model: "fast" }),
    generateStrong: async () => ({ text: "{}", provider: "test", model: "strong" }),
  });
  const answer = await router.answer({ question: "Should we change the FX rule?", mode: "conversation", language: "en", prepNotes: "", transcript: "We discussed the FX rule." });
  const rendered = JSON.stringify(answer);
  assert.doesNotMatch(rendered, NO_OBJECT, `router leaked an object: ${rendered.slice(0, 300)}`);
  for (const point of answer.keyPoints || []) assert.doesNotMatch(String(point), NO_OBJECT);
});

// --- the G2 renderer --------------------------------------------------------

test("the G2 renderer refuses to paint an object on any surface", () => {
  const hostileHint = {
    answer: { text: "should not be read as an object" },
    keyPoints: [{ p: 1 }, { p: 2 }],
    expiresAt: "2099-01-01T00:00:00Z",
    sourceType: {},
  };
  const context = {
    today: { nextMeeting: null, meetingsToday: { items: [] } },
    conversationsSummary: { day: { total: 0, projects: [] }, week: { total: 0, projects: [] } },
    workoutPlan: { workouts: [] },
    systemHealth: { status: "Healthy", services: [] },
    mobileMeetingConnection: "online",
    mobileMeetingDisplayMode: "focus",
    mobileMeetingTranscriptVisible: true,
    mobileMeetingRecent: [],
    nowMs: Date.parse("2026-08-24T12:00:00Z"),
    mobileMeeting: {
      id: "mobile_hostile", status: "live", phase: "LISTENING", mode: "conversation",
      language: "auto", elapsedMs: 1000, currentHint: hostileHint,
      transcript: [{ text: { nested: "bad" }, elapsedMs: 500 }, { text: "a real line", elapsedMs: 900 }],
      activePartial: { still: "speaking" },
    },
  };
  for (const route of ["mobile_meetings", "mobile_meeting_transcript", "mobile_meeting_copilot", "mobile_meeting_menu"]) {
    for (const mode of ["focus", "wide"]) {
      const render = g2.renderG2Display(g2.defaultState({ route, activePage: 4 }), { ...context, mobileMeetingDisplayMode: mode });
      const all = `${render.header}\n${render.body}\n${render.footer}`;
      assert.doesNotMatch(all, NO_OBJECT, `${route}/${mode} painted an object: ${all}`);
      assert.ok(render.containers[1].length > 0, "the capture container still never goes empty");
    }
  }
});

test("a good line survives next to a bad one", () => {
  const context = {
    today: { nextMeeting: null, meetingsToday: { items: [] } },
    conversationsSummary: { day: { total: 0, projects: [] }, week: { total: 0, projects: [] } },
    workoutPlan: { workouts: [] }, systemHealth: { status: "Healthy", services: [] },
    mobileMeetingConnection: "online", mobileMeetingDisplayMode: "wide",
    mobileMeetingTranscriptVisible: true, mobileMeetingRecent: [],
    nowMs: Date.parse("2026-08-24T12:00:00Z"),
    mobileMeeting: {
      id: "m", status: "live", phase: "LISTENING", mode: "conversation", language: "auto", elapsedMs: 1000,
      transcript: [{ text: { bad: true }, elapsedMs: 100 }, { text: "the good line survives", elapsedMs: 200 }],
      activePartial: "",
    },
  };
  const render = g2.renderG2Display(g2.defaultState({ route: "mobile_meetings", activePage: 4 }), context);
  assert.match(render.body, /the good line survives/);
  assert.doesNotMatch(render.body, NO_OBJECT);
});

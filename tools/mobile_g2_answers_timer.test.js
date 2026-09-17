"use strict";

// The 2026-08-25 report: transcript stuck on one line, "[object Object]" still
// on screen, a "Transcribing…" flash before every sentence, no elapsed clock,
// and no way back to an answer once a newer one replaced it.

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");
const g2 = require("./mobile_g2_display_core.cjs");
const { MobileMeetingEngine } = require("./mobile-meetings/mobile_meeting_engine.cjs");

const NO_OBJECT = /\[object |object Object/;

function speech(bytes = 640) {
  const buffer = Buffer.alloc(bytes);
  for (let index = 0; index + 1 < buffer.length; index += 2) buffer.writeInt16LE(3000, index);
  return buffer;
}

function liveContext(meeting = {}, overrides = {}) {
  return {
    today: { nextMeeting: null, meetingsToday: { items: [] } },
    conversationsSummary: { day: { total: 0, projects: [] }, week: { total: 0, projects: [] } },
    workoutPlan: { workouts: [] },
    systemHealth: { status: "Healthy", services: [] },
    mobileMeetingConnection: "online",
    mobileMeetingDisplayMode: "focus",
    mobileMeetingTranscriptVisible: true,
    mobileMeetingRecent: [],
    nowMs: Date.parse("2026-08-25T12:00:00Z"),
    ...overrides,
    mobileMeeting: {
      id: "mobile_live", status: "live", phase: "LISTENING", mode: "conversation",
      language: "auto", elapsedMs: 754000, transcript: [], activePartial: "",
      audio: { packets: 0, speechMs: 0 }, copilotAnswers: [], interviewHints: [],
      ...meeting,
    },
  };
}

const root = () => g2.defaultState({ route: "mobile_meetings", activePage: 4 });

// --- the corner clock -------------------------------------------------------

test("the elapsed clock has its own top-right container in Focus and in Wide", () => {
  for (const mode of ["focus", "wide"]) {
    const render = g2.renderG2Display(root(), liveContext({}, { mobileMeetingDisplayMode: mode }));
    assert.equal(render.timer, "12:34", `${mode}: wrong elapsed`);
    const timer = render.layout.timer;
    assert.ok(timer, `${mode}: no clock container`);
    // Top-right: hard against the right edge, above the body region.
    assert.ok(timer.x + timer.width >= 560, `${mode}: clock is not at the right edge (${timer.x + timer.width})`);
    assert.ok(timer.y < 56, `${mode}: clock is not at the top (${timer.y})`);
    assert.equal(render.containers[timer.id], "12:34");
    assert.doesNotMatch(render.body, /12:34/, `${mode}: elapsed leaked into the body`);
    assert.doesNotMatch(render.header, /12:34/, `${mode}: elapsed is still in the status line`);
  }
});

test("the clock never overlaps the status bar", () => {
  const render = g2.renderG2Display(root(), liveContext({}, { mobileMeetingDisplayMode: "wide" }));
  assert.ok(render.layout.status.width <= render.layout.timer.x, "status bar runs under the clock");
});

test("the clock is present on every screen while recording, and gone when idle", () => {
  for (const route of ["mobile_meetings", "mobile_meeting_menu", "mobile_meeting_transcript", "cockpit", "search", "workout"]) {
    const render = g2.renderG2Display(g2.defaultState({ route, activePage: 4 }), liveContext());
    assert.equal(render.timer, "12:34", `${route}: clock missing while recording`);
  }
  const idle = g2.renderG2Display(g2.defaultState({ route: "cockpit" }), { nowMs: Date.now(), mobileMeeting: null, today: { nextMeeting: null, meetingsToday: { items: [] } }, conversationsSummary: { day: {}, week: {} }, workoutPlan: { workouts: [] }, systemHealth: { services: [] } });
  assert.equal(idle.timer, "");
  assert.equal(idle.layout.timer, null);
  assert.equal(idle.containers[5], undefined);
});

test("a finished meeting stops the clock", () => {
  const render = g2.renderG2Display(root(), liveContext({ phase: "COMPLETED", status: "finished" }));
  assert.equal(render.layout.timer, null);
});

// --- the transcript no longer looks stuck ------------------------------------

test("the empty transcript says which of the two situations it is in", () => {
  // The phone has asked for the microphone and nothing has arrived from the
  // glasses yet. See the test below for the other two no-packet cases.
  const noAudio = g2.renderG2Display(root(), liveContext({ audio: { packets: 0, speechMs: 0 } }, { mobileMeetingMicRequested: true, mobileMeetingMicConfirmed: false }));
  assert.match(noAudio.body, /Waiting for the glasses microphone/);

  const silence = g2.renderG2Display(root(), liveContext({ audio: { packets: 42, speechMs: 0 } }));
  assert.match(silence.body, /Microphone open · 42 packets/);
  assert.match(silence.body, /No speech detected yet/);

  const heard = g2.renderG2Display(root(), liveContext({ audio: { packets: 42, speechMs: 8000 } }));
  assert.match(heard.body, /Heard 8s of speech/);

  // Whatever the situation, the three read differently — a single fixed line
  // that never changes is what made this look frozen.
  const bodies = new Set([noAudio.body, silence.body, heard.body]);
  assert.equal(bodies.size, 3);
});

test("a real sentence replaces the waiting message", () => {
  const render = g2.renderG2Display(root(), liveContext({
    audio: { packets: 42, speechMs: 8000 },
    transcript: [{ text: "Falamos sobre a capital do Brasil.", elapsedMs: 1000 }],
  }));
  // The body is wrapped to the panel width, so compare on the unwrapped text.
  assert.match(render.body.replace(/\s+/g, " "), /capital do Brasil/);
  assert.doesNotMatch(render.body, /Waiting for|No speech detected|Heard \d+s/);
});

// --- no "Transcribing…" step -------------------------------------------------

test("the sentence appears without a Transcribing placeholder first", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "even-nostep-"));
  let now = Date.parse("2026-08-25T10:00:00Z");
  const seen = [];
  const engine = new MobileMeetingEngine({
    storageDir: dir, now: () => now, audioFlushBytes: 1 << 30,
    transcribe: async () => ({ text: "Uma frase completa.", provider: "test" }),
    generate: async () => "ok",
    onState: (state) => { if (state.active) seen.push(state.active.activePartial); },
  });
  engine.start({ title: "No placeholder", mode: "conversation" });
  engine.ingestAudio(speech());
  await engine.flushAudio("test");
  assert.ok(!seen.some((partial) => /Transcribing/i.test(String(partial))), `placeholder was shown: ${JSON.stringify(seen)}`);
  assert.equal(engine.snapshot().active.transcript[0].text, "Uma frase completa.");
});

// --- coercion residue, in every form -----------------------------------------

test("a string that reads [object Object] is treated as corruption, not text", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "even-residue-"));
  let now = Date.parse("2026-08-25T10:00:00Z");
  const engine = new MobileMeetingEngine({
    storageDir: dir, now: () => now, audioFlushBytes: 1 << 30,
    // Exactly what an older build wrote into saved meetings.
    transcribe: async () => ({ text: "[object Object]", provider: "openai" }),
    generate: async () => "ok",
  });
  engine.start({ title: "Residue", mode: "conversation" });
  engine.ingestAudio(speech());
  await engine.flushAudio("test");
  assert.equal(engine.snapshot().active.transcript.length, 0, "residue must never be stored as a sentence");
});

test("a meeting recorded by an older build is cleaned when it is restored", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "even-restore-"));
  const now = Date.parse("2026-08-25T10:10:00Z");
  const draft = {
    id: "mobile_20260825_aaaaaa", source: "mobile-g2", status: "live", phase: "LISTENING",
    title: "Old build", startedAt: new Date(now - 120000).toISOString(),
    lastActivityAt: new Date(now - 60000).toISOString(),
    pausedMs: 0, pausedAt: null, finishedAt: null,
    transcript: [
      { text: "Uma frase real.", elapsedMs: 1000 },
      { text: "[object Object]", elapsedMs: 2000 },
      { text: "Outra frase real.", elapsedMs: 3000 },
    ],
    audio: { packets: 1, speechMs: 1 }, stt: {}, copilotAnswers: [], interviewHints: [],
  };
  fs.writeFileSync(path.join(dir, `${draft.id}.json`), JSON.stringify(draft));
  const engine = new MobileMeetingEngine({ storageDir: dir, now: () => now, transcribe: async () => ({ text: "" }), generate: async () => "" });
  const restored = engine.snapshot().active;
  assert.ok(restored, "the recent session is still recovered");
  assert.deepEqual(restored.transcript.map((s) => s.text), ["Uma frase real.", "Outra frase real."]);
  assert.doesNotMatch(JSON.stringify(restored), NO_OBJECT);
});

test("residue never reaches the glasses even if it is already in the state", () => {
  const render = g2.renderG2Display(root(), liveContext({
    audio: { packets: 10, speechMs: 5000 },
    transcript: [{ text: "[object Object]", elapsedMs: 1 }, { text: "A frase boa.", elapsedMs: 2 }],
    activePartial: "[object Object]",
  }));
  assert.doesNotMatch(render.body, NO_OBJECT);
  assert.match(render.body, /A frase boa/);
});

// --- the answer history ------------------------------------------------------

const withAnswers = () => liveContext({
  copilotAnswers: [
    { question: "Qual a capital do Brasil?", shortAnswer: "Brasília é a capital do Brasil.", keyPoints: ["Desde 1960."], spokenAnswer: "Brasília é a capital desde 1960." },
    { question: "E a população?", shortAnswer: "Cerca de 203 milhões.", keyPoints: [] },
    { shortAnswer: "Use a regra de FX existente. Ela já cobre o caso.", keyPoints: [] },
  ],
});

test("Actions offers the answer list, and opening it changes nothing else", () => {
  const context = withAnswers();
  const menu = g2.reduceGesture(root(), "tap", context).state;
  // Selected by stable id, never by position: the actions list is ordered by
  // how often each item is needed and that order is expected to change.
  const answersIndex = g2.meetingMenuItems(context).findIndex((item) => item.id === "answers");
  assert.ok(answersIndex >= 0, "the actions list must offer the answer history");
  assert.match(g2.renderG2Display({ ...menu, selectedItemIndex: answersIndex }, context).body, /Answers · 3/);

  const opened = g2.reduceGesture({ ...menu, selectedItemIndex: answersIndex }, "tap", context);
  assert.equal(opened.state.route, "mobile_meeting_copilot");
  // Opening the list is navigation only: it must not ask for a new answer and
  // must not touch capture, so the transcript keeps running behind it.
  assert.equal(opened.effect, null);
});

test("the list shows one title per answer, newest first", () => {
  const context = withAnswers();
  const list = g2.renderG2Display(g2.defaultState({ route: "mobile_meeting_copilot", activePage: 4 }), context);
  assert.match(list.header, /ANSWERS · 1\/3/);
  assert.match(list.body, /Qual a capital do Brasil/);
  assert.match(list.body, /E a população/);
  // Titles only — the answer text itself belongs on the detail screen.
  assert.doesNotMatch(list.body, /Brasília é a capital/);
});

test("an answer with no question is titled by its opening sentence", () => {
  assert.equal(g2.answerTitle({ shortAnswer: "Use a regra de FX existente. Ela já cobre o caso." }), "Use a regra de FX existente.");
  assert.equal(g2.answerTitle({}, 2), "Answer 3");
});

test("pressing a title opens that answer, and Double returns to the list", () => {
  const context = withAnswers();
  let state = g2.defaultState({ route: "mobile_meeting_copilot", activePage: 4 });
  // Go back to the first answer asked, exactly the reported flow: I asked about
  // the capital, then asked something else, now I want the capital back.
  state = g2.reduceGesture(state, "scroll_down", context).state;
  assert.equal(state.selectedItemIndex, 1);
  state = g2.reduceGesture(state, "scroll_up", context).state;
  assert.equal(state.selectedItemIndex, 0);

  const opened = g2.reduceGesture(state, "tap", context);
  assert.equal(opened.state.route, "mobile_meeting_answer");
  const detail = g2.renderG2Display(opened.state, context);
  assert.match(detail.body, /Brasília é a capital do Brasil/);
  assert.match(detail.body, /Desde 1960/);

  const back = g2.reduceGesture(opened.state, "double", context);
  assert.equal(back.state.route, "mobile_meeting_copilot");
});

test("a long answer paginates instead of being cut off", () => {
  const long = { question: "Explique a arquitetura", shortAnswer: "Uma arquitetura híbrida.", keyPoints: ["Estado estruturado primeiro.", "Recuperação direcionada depois.", "Ferramentas determinísticas para exatidão."], spokenAnswer: "Eu usaria uma arquitetura híbrida em vez de um contexto gigante, com estado estruturado primeiro e recuperação direcionada depois, e ferramentas determinísticas para tudo que precisa ser exato." };
  const pages = g2.answerDetailPages(long);
  assert.ok(pages.length >= 2, `expected pagination, got ${pages.length} page(s)`);
  for (const page of pages) assert.ok(page.split("\n").length <= 5);
});

test("the answer list survives the transcript running underneath it", () => {
  const context = withAnswers();
  context.mobileMeeting.transcript = [{ text: "Uma frase que continua chegando.", elapsedMs: 5000 }];
  context.mobileMeeting.activePartial = "e mais uma";
  const list = g2.renderG2Display(g2.defaultState({ route: "mobile_meeting_copilot", activePage: 4 }), context);
  // The list is its own screen: incoming transcript must not push into it.
  assert.doesNotMatch(list.body, /Uma frase que continua chegando|e mais uma/);
  assert.match(list.body, /Qual a capital do Brasil/);
  // And the clock keeps running while you read.
  assert.equal(list.timer, "12:34");
});

// Selected by stable id, never by position: the actions list is ordered by how
// often each item is needed and that order is expected to change.
const menuAt = (context, id) => g2.meetingMenuItems(context).findIndex((item) => item.id === id);


test("no packets is three different failures, and they must read differently", () => {
  // "Waiting for the glasses microphone" was shown for all three at once. The
  // third — the phone hearing you while Even Brain receives nothing — is the
  // one that looked like a dead microphone for days, while Search, which needs
  // no engine session, heard perfectly.
  const notStarted = g2.renderG2Display(root(), liveContext(
    { audio: { packets: 0, speechMs: 0 } },
    { mobileMeetingMicRequested: false, mobileMeetingMicConfirmed: false },
  ));
  assert.match(notStarted.body, /MICROPHONE NOT STARTED/);

  const noPcm = g2.renderG2Display(root(), liveContext(
    { audio: { packets: 0, speechMs: 0 } },
    { mobileMeetingMicRequested: true, mobileMeetingMicConfirmed: false },
  ));
  assert.match(noPcm.body, /Waiting for the glasses microphone/);

  const notDelivered = g2.renderG2Display(root(), liveContext(
    { audio: { packets: 0, speechMs: 0 } },
    { mobileMeetingMicRequested: true, mobileMeetingMicConfirmed: true, mobileMeetingAudioUnsent: 7 },
  ));
  assert.match(notDelivered.body, /EVEN BRAIN IS NOT RECEIVING/);
  assert.match(notDelivered.body, /7 batches unsent/);

  assert.equal(new Set([notStarted.body, noPcm.body, notDelivered.body]).size, 3);
});

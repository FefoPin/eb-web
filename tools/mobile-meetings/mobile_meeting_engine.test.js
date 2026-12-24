"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { MobileMeetingEngine, audioStats, overlapMerge, isQuestion } = require("./mobile_meeting_engine.cjs");

function fixture(options = {}) {
  let now = Date.parse("2026-08-13T10:00:00Z");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "even-mobile-meeting-"));
  const engine = new MobileMeetingEngine({
    storageDir: dir,
    now: () => now,
    audioFlushBytes: 8,
    transcribe: options.transcribe || (async () => ({ text: "Qual foi a decisao principal?", provider: "test", model: "fixture", language: "pt-BR" })),
    generate: options.generate || (async (_system, user) => user.includes("Question:") ? "A decisão foi manter a API.\n- menor risco\n- entrega rápida\n- sem quebra" : "Use a API existente."),
  });
  return { engine, dir, advance: (ms) => { now += ms; } };
}

test("mobile session has independent identity, timer and exact language set", async () => {
  const { engine, advance } = fixture();
  const state = engine.start({ title: "Checkout Weekly", language: "auto", mode: "conversation" });
  assert.match(state.active.id, /^mobile_/);
  assert.equal(state.active.source, "mobile-g2");
  advance(5000); await engine.pause(); advance(4000); await engine.resume(); advance(3000);
  assert.equal(engine.snapshot().active.elapsedMs, 8000);
  assert.throws(() => engine.setLanguage("es"), /invalid/);
  assert.equal(engine.setLanguage("fr").active.language, "fr");
});

test("silence is ignored and final transcript survives reconnect-style state reads", async () => {
  const { engine } = fixture();
  engine.start({ mode: "conversation" });
  assert.equal(engine.ingestAudio(Buffer.alloc(20)).reason, "silence");
  const speech = Buffer.alloc(20); for (let index = 0; index < speech.length; index += 2) speech.writeInt16LE(2000, index);
  assert.equal(engine.ingestAudio(speech).accepted, true);
  await engine.flushAudio();
  assert.equal(engine.snapshot().active.transcript[0].text, "Qual foi a decisao principal?");
  assert.equal(engine.snapshot().active.activePartial, "");
});

test("known silence hallucinations are rejected", async () => {
  const { engine } = fixture({ transcribe: async () => ({ text: "Thank you for watching", provider: "test" }) });
  engine.start({});
  const speech = Buffer.alloc(20); for (let i = 0; i < speech.length; i += 2) speech.writeInt16LE(2500, i);
  engine.ingestAudio(speech); await engine.flushAudio();
  assert.equal(engine.snapshot().active.transcript.length, 0);
  assert.equal(engine.snapshot().active.audio.droppedHallucinations, 1);
});

test("interview is driven only by mobile transcript and prep notes", async () => {
  const prompts = [];
  const { engine } = fixture({ generate: async (system, user) => { prompts.push({ system, user }); return "Resposta natural.\nPonto A\nPonto B\nPonto C"; } });
  engine.start({ title: "Interview", mode: "interview", prepNotes: "Atlas migration" });
  const hint = await engine.createInterviewHint("Como voce entregou o projeto?");
  assert.equal(hint.keyPoints.length, 3);
  assert.match(prompts[0].user, /Atlas migration/);
  assert.doesNotMatch(prompts[0].user, /HTTP transcript/i);
});

test("a detected conversation question automatically publishes a contextual Copilot hint", async () => {
  const prompts = [];
  const { engine } = fixture({
    generate: async (system, user) => {
      prompts.push({ system, user });
      return "Keep the existing FX rule.\nIt already covers this case.\nNo API change is needed.";
    },
  });
  engine.start({ title: "Architecture", mode: "conversation", prepNotes: "Prefer the existing FX rule" });
  const speech = Buffer.alloc(20); for (let i = 0; i < speech.length; i += 2) speech.writeInt16LE(2500, i);
  engine.ingestAudio(speech);
  await engine.flushAudio();
  await engine.copilotQueue;
  const active = engine.snapshot().active;
  assert.equal(active.currentHint.category, "ANSWER");
  assert.equal(active.currentHint.manual, false);
  assert.match(active.currentHint.answer, /existing FX rule/);
  assert.match(prompts[0].user, /Qual foi a decisao principal/);
  assert.match(prompts[0].user, /Prefer the existing FX rule/);
});

test("automatic interview guidance appears without Manual Answer", async () => {
  const { engine } = fixture({ generate: async () => "In my current role I coordinate delivery.\nProduct and engineering alignment\nStakeholder communication" });
  engine.start({ title: "Interview", mode: "interview", prepNotes: "Atlas migration" });
  const speech = Buffer.alloc(20); for (let i = 0; i < speech.length; i += 2) speech.writeInt16LE(2500, i);
  engine.ingestAudio(speech);
  await engine.flushAudio();
  await engine.copilotQueue;
  const active = engine.snapshot().active;
  assert.equal(active.currentHint.category, "INTERVIEW_HINT");
  assert.equal(active.currentHint.manual, false);
  assert.equal(active.interviewHints.length, 1);
});

test("manual answers outrank automatic hints, remain readable, and stale queued hints expire", async () => {
  const { engine, advance } = fixture({ generate: async (_system, user) => user.includes("manual request") ? "Manual direct answer.\nMost important point." : "Automatic lower priority answer." });
  engine.start({ mode: "conversation" });
  const manual = await engine.answer("manual request");
  const shown = engine.snapshot().active.currentHint;
  assert.equal(shown.id, manual.id);
  assert.equal(shown.priority, 100);
  const minimumReadMs = Date.parse(shown.minVisibleUntil) - Date.parse(shown.at);
  assert.ok(minimumReadMs >= 5000 && minimumReadMs <= 15000);

  await engine.answer("automatic question", { automatic: true, category: "ANSWER" });
  assert.equal(engine.snapshot().active.currentHint.id, manual.id);
  assert.match(engine.snapshot().active.pendingHint.answer, /Automatic lower priority/);
  advance(61000);
  const expired = engine.snapshot().active;
  assert.equal(expired.currentHint, null);
  assert.equal(expired.pendingHint, null);
});

test("similar questions are deduplicated during the automatic stability window", async () => {
  let calls = 0;
  const { engine } = fixture({ generate: async () => { calls += 1; return "Stable answer."; } });
  engine.start({ mode: "conversation" });
  assert.equal(engine.scheduleAutomaticGuidance("What is our existing API decision?"), true);
  assert.equal(engine.scheduleAutomaticGuidance("What is our existing API decision now?"), false);
  await engine.copilotQueue;
  assert.equal(calls, 1);
});

test("finish persists source mobile-g2 without touching HTTP meeting files", async () => {
  const { engine, dir, advance } = fixture();
  engine.start({ title: "Independent", language: "en" }); advance(2000);
  const result = await engine.finish();
  assert.equal(result.completed.source, "mobile-g2");
  assert.ok(fs.existsSync(result.completed.files.markdown));
  assert.match(fs.readFileSync(result.completed.files.markdown, "utf8"), /source: mobile-g2/);
  assert.equal(engine.snapshot().active, null);
  assert.ok(fs.existsSync(path.join(dir, "index.json")));
});

test("audio utilities preserve 16-bit PCM semantics and question detection", () => {
  const pcm = Buffer.alloc(4); pcm.writeInt16LE(-1000, 0); pcm.writeInt16LE(2000, 2);
  assert.deepEqual(audioStats(pcm), { mean: 1500, peak: 2000, durationMs: 0 });
  assert.equal(overlapMerge("we chose the API", "the API for lower risk"), "we chose the API. for lower risk");
  assert.equal(isQuestion("Pourquoi ce choix ?"), true);
});

// --- the answer on the glasses waits for the wearer -------------------------

function pcm(ms, level = 6000) {
  const samples = Math.round(ms * 16);
  const buffer = Buffer.alloc(samples * 2);
  for (let i = 0; i < samples; i += 1) buffer.writeInt16LE(Math.round(Math.sin(i / 6) * level), i * 2);
  return buffer;
}

const LONG_ANSWER = "The migration ran in three phases and we kept both systems live for a month so that no customer payment was ever at risk while we moved each country";

test("a new answer waits while the wearer is saying the current one", () => {
  const { engine, advance } = fixture();
  engine.start({ mode: "conversation" });
  const speak = (ms, role = "self") => { for (let left = ms; left > 0; left -= 500) { engine.ingestAudio(pcm(500), { speakerRole: role }); advance(500); } };
  engine.publishHint({ id: "a", question: "How did the migration go?", answer: LONG_ANSWER, priority: 80 });
  advance(3000);
  speak(5000);
  engine.publishHint({ id: "b", question: "Which vendor did you pick?", answer: "We stayed with the current one.", priority: 80 });
  assert.equal(engine.snapshot().active.currentHint.id, "a");
  assert.equal(engine.snapshot().active.pendingHint.id, "b");
  speak(65000);
  assert.equal(engine.snapshot().active.currentHint.id, "a", "neither the clock nor the expiry takes it away mid-sentence");
  assert.equal(engine.tickHints(), false);
  advance(3000);
  assert.equal(engine.tickHints(), true, "the timer brings the next one once they stop");
  assert.equal(engine.snapshot().active.currentHint.id, "b");
});

test("the wearer can ask for the waiting answer at once", () => {
  const { engine } = fixture();
  engine.start({ mode: "conversation" });
  engine.publishHint({ id: "a", question: "How did the migration go?", answer: LONG_ANSWER, priority: 80 });
  engine.publishHint({ id: "b", question: "Which vendor did you pick?", answer: "We stayed with the current one.", priority: 80 });
  engine.showNextHint();
  assert.equal(engine.snapshot().active.currentHint.id, "b");
  assert.equal(engine.snapshot().active.pendingHint, null);
  engine.showNextHint();
  assert.equal(engine.snapshot().active.currentHint.id, "b", "nothing waiting: nothing changes");
});

test("priority does not let an automatic answer interrupt; a request does", () => {
  const { engine, advance } = fixture();
  engine.start({ mode: "interview" });
  engine.publishHint({ id: "a", question: "How did the migration go?", answer: LONG_ANSWER, priority: 80 });
  engine.ingestAudio(pcm(500), { speakerRole: "self" }); advance(500);
  engine.publishHint({ id: "b", question: "Which vendor did you pick?", answer: "We stayed with the current one.", priority: 90 });
  assert.equal(engine.snapshot().active.currentHint.id, "a");
  assert.equal(engine.snapshot().active.pendingHint.id, "b");
  engine.publishHint({ id: "c", question: "What was the total budget?", answer: "It stayed within plan.", priority: 100, manual: true });
  assert.equal(engine.snapshot().active.currentHint.id, "c");
});

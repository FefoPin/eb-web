"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { AnswerStage, holdMsFor } = require("./answer_stage");

const LONG = "The migration ran in three phases and we kept both systems live for a month so that no customer payment was ever at risk while we moved each country";

function fixture() {
  let clock = 1_000_000;
  const changes = [];
  const stage = new AnswerStage({ now: () => clock, onChange: (state) => changes.push(state) });
  // Moves time in half-second steps, the way the capture reports it.
  const run = (ms, voice = null) => {
    for (let left = ms; left > 0; left -= 500) {
      clock += Math.min(500, left);
      if (voice) stage.setVoice({ reliable: true, ...voice });
      stage.tick();
    }
  };
  const voice = { me: { self: true }, them: { other: true }, quiet: {} };
  const start = () => stage.setVoice({ reliable: true });
  const ask = (id, extra = {}) => stage.offer({ id, sessionId: 1, question: `Question ${id}?`, answer: LONG, ...extra });
  return { stage, changes, run, voice, ask, start, wait: (ms) => { clock += ms; } };
}

test("a new question waits while the user is saying the answer, and enters when they finish", () => {
  const { stage, run, voice, ask, start } = fixture();
  start();
  assert.equal(ask("a"), "shown");
  run(3000, voice.quiet);
  run(6000, voice.me);
  assert.equal(ask("b"), "queued");
  assert.equal(stage.snapshot().holdReason, "speaking");
  assert.deepEqual(stage.snapshot().queue.map((item) => item.question), ["Question b?"]);
  run(20000, voice.me);
  assert.equal(stage.current.id, "a", "still talking: the answer stays however long it takes");
  run(2000, voice.quiet);
  assert.equal(stage.current.id, "a", "a breath is not the end");
  run(1500, voice.quiet);
  assert.equal(stage.current.id, "b");
  assert.equal(stage.snapshot().queue.length, 0);
});

test("a long pause in the middle of an answer does not swap it", () => {
  const { stage, run, voice, ask, start } = fixture();
  start();
  ask("a");
  run(4000, voice.me);
  ask("b");
  run(6000, voice.quiet); // most of the answer is still unsaid
  assert.equal(stage.current.id, "a");
  run(4000, voice.me);
  assert.equal(stage.current.id, "a");
});

test("an answer nobody started saying gets time to be read", () => {
  const { stage, run, voice, ask, start } = fixture();
  start();
  ask("a", { answer: "Yes, on Friday." });
  ask("b");
  run(19000, voice.them);
  assert.equal(stage.current.id, "a");
  run(2000, voice.quiet);
  assert.equal(stage.current.id, "b");
});

test("once the other side takes the floor the next answer enters at once", () => {
  const { stage, run, voice, ask, start } = fixture();
  start();
  ask("a");
  run(12000, voice.me);
  run(4000, voice.them);
  run(500, voice.me); // "good question, so…" before the new answer is ready
  assert.equal(ask("b"), "shown");
  assert.equal(stage.current.id, "b");
});

test("without a usable microphone signal: minimum time plus a pause in the room", () => {
  const { stage, run, ask } = fixture();
  ask("a");
  ask("b");
  run(15000);
  assert.equal(stage.snapshot().voiceKnown, false);
  assert.equal(stage.current.id, "a");
  for (let i = 0; i < 20; i += 1) { stage.noteSpeech(); run(1000); }
  assert.equal(stage.current.id, "a", "somebody is still talking");
  run(5000);
  assert.equal(stage.current.id, "b");
});

test("a capture that stops reporting is not read as silence", () => {
  const { stage, run, voice, ask, start } = fixture();
  start();
  ask("a");
  run(5000, voice.me);
  ask("b");
  run(6000); // no reports
  assert.equal(stage.snapshot().voiceKnown, false);
  assert.equal(stage.current.id, "a");
});

test("decisions, tasks and deadlines never take the screen", () => {
  const { stage } = fixture();
  assert.equal(stage.offer({ id: "d0", sessionId: 1, kind: "note", noteType: "DECISION", answer: "Ship on Friday" }), "noted");
  assert.equal(stage.current, null);
  stage.offer({ id: "a", sessionId: 1, question: "When?", answer: LONG });
  stage.offer({ id: "d1", sessionId: 1, kind: "note", noteType: "ACTION", answer: "Send the file" });
  assert.equal(stage.current.id, "a");
  assert.deepEqual(stage.snapshot().notes.map((note) => note.type), ["ACTION", "DECISION"]);
});

test("the second stage of an answer does not move the lines being read", () => {
  const { stage } = fixture();
  stage.offer({ id: "a", sessionId: 1, question: "Why?", answer: LONG, keyPoints: ["first", "second"], payload: { stage: "answer" } });
  assert.equal(stage.offer({ id: "a", sessionId: 1, keyPoints: ["other", "points"], payload: { stage: "detailed" } }), "updated");
  let shown = stage.snapshot().current;
  assert.deepEqual(shown.keyPoints, ["first", "second"]);
  assert.equal(shown.payload.stage, "detailed");

  stage.offer({ id: "b", sessionId: 1, question: "How?", answer: LONG });
  stage.next();
  stage.offer({ id: "b", sessionId: 1, keyPoints: ["late"], payload: {} });
  shown = stage.snapshot().current;
  assert.deepEqual(shown.keyPoints, []);
  assert.deepEqual(shown.lateKeyPoints, ["late"], "they go below the answer instead");
});

test("pin keeps an answer until released, next and previous walk the list", () => {
  const { stage, run, voice, ask, start } = fixture();
  start();
  ask("a");
  assert.equal(stage.pin(true), true);
  ask("b");
  run(120000, voice.quiet);
  assert.equal(stage.current.id, "a");
  assert.equal(stage.snapshot().holdReason, "pinned");
  assert.equal(stage.next(), true);
  assert.equal(stage.current.id, "b");
  assert.equal(stage.pinned, false, "asking for the next one releases the pin");
  assert.equal(stage.previous(), true);
  assert.equal(stage.current.id, "a");
  assert.deepEqual(stage.queue.map((item) => item.id), ["b"]);
  assert.equal(stage.previous(), false);
});

test("releasing the pin lets the next answer in", () => {
  const { stage, run, voice, ask, start } = fixture();
  start();
  ask("a");
  stage.pin(true);
  ask("b");
  run(60000, voice.quiet);
  stage.pin(false);
  run(500, voice.quiet);
  assert.equal(stage.current.id, "b");
});

test("the user's own rhetorical question does not queue behind their answer", () => {
  const { stage, run, voice, start } = fixture();
  start();
  stage.offer({ id: "a", sessionId: 1, question: "How do you prioritise?", answer: LONG });
  run(6000, voice.me);
  stage.noteSegment("so how do we decide what comes first in the backlog");
  assert.equal(stage.offer({ id: "mine", sessionId: 1, question: "How do we decide what comes first in the backlog?", answer: "By value." }), "history");
  assert.equal(stage.queue.length, 0);
  run(8000, voice.them);
  stage.noteSegment("and which countries were included in the rollout");
  assert.equal(stage.askedBy("Which countries were included in the rollout?"), "other");
});

test("only the newest interviewer suggestion waits", () => {
  const { stage } = fixture();
  const suggest = (id) => stage.offer({ id, sessionId: 1, strategy: "interviewer_question", question: "", answer: `Ask ${id}`, latestOnly: true });
  suggest("q1"); suggest("q2"); suggest("q3");
  assert.equal(stage.current.id, "q1");
  assert.deepEqual(stage.queue.map((item) => item.id), ["q3"]);
});

test("the queue is bounded and an old question gives way to a fresher one", () => {
  const { stage, run, voice, ask, start } = fixture();
  start();
  ask("a");
  for (const id of ["b", "c", "d", "e", "f"]) ask(id);
  assert.deepEqual(stage.queue.map((item) => item.id), ["c", "d", "e", "f"]);
  run(100000, voice.me);
  ask("g");
  run(4000, voice.quiet);
  assert.equal(stage.current.id, "g");
  assert.equal(stage.snapshot().canGoBack, true);
});

test("dismissing shows the next one and the dismissed one never returns", () => {
  const { stage, ask } = fixture();
  ask("a"); ask("b");
  assert.equal(stage.dismiss("a"), true);
  assert.equal(stage.current.id, "b");
  assert.equal(ask("a"), "ignored");
  assert.equal(stage.dismiss("unknown"), false);
});

test("a new meeting starts empty", () => {
  const { stage, ask } = fixture();
  ask("a"); ask("b");
  assert.equal(stage.offer({ id: "z", sessionId: 2, question: "New?", answer: "Yes." }), "shown");
  assert.equal(stage.queue.length, 0);
  assert.equal(stage.snapshot().canGoBack, false);
});

test("the minimum time follows the length of the answer", () => {
  assert.equal(holdMsFor("Yes."), 8000);
  assert.ok(holdMsFor(LONG) > 13000 && holdMsFor(LONG) < 18000);
  assert.equal(holdMsFor("word ".repeat(500)), 45000);
});

test("listeners hear about a change of state, not about every tick", () => {
  const { stage, changes, run, voice, ask, start } = fixture();
  start();
  ask("a");
  const before = changes.length;
  run(5000, voice.quiet);
  assert.equal(changes.length, before);
  run(1000, voice.me);
  assert.equal(changes.length, before + 1);
  assert.equal(changes.at(-1).holdReason, "speaking");
});

test("every change has a higher revision, so a late response can be told apart", () => {
  let now = 1000;
  const stage = new AnswerStage({ now: () => now });
  stage.offer({ id: "a", question: "One?", answer: "First." });
  const before = stage.snapshot().rev;
  stage.offer({ id: "b", question: "Two?", answer: "Second." });
  stage.next();
  assert.ok(stage.snapshot().rev > before);
  const last = stage.snapshot().rev;
  stage.reset(2);
  stage.changed();
  assert.ok(stage.snapshot().rev > last, "a new meeting does not start over");
});

"use strict";

// Regression cover for the mobile/G2 session lifecycle: the defects behind the
// ~370-minute zombie meetings reported on 2026-08-22, plus the abandoned-session
// watchdog and the transcript display preference that were added with them.

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { MobileMeetingEngine } = require("./mobile_meeting_engine.cjs");

const MINUTE = 60000;

function fixture(options = {}) {
  let now = options.startAt || Date.parse("2026-08-22T10:00:00Z");
  const dir = options.dir || fs.mkdtempSync(path.join(os.tmpdir(), "even-mobile-lifecycle-"));
  const build = () => new MobileMeetingEngine({
    storageDir: dir,
    now: () => now,
    audioFlushBytes: 1 << 30, // never auto-flush: these tests drive the clock, not STT
    transcribe: async () => ({ text: "Uma frase final.", provider: "test", model: "fixture", language: "pt-BR" }),
    generate: async () => "Resposta.",
  });
  return { dir, build, engine: build(), advance: (ms) => { now += ms; }, at: () => now };
}

function speech(bytes = 640) {
  const buffer = Buffer.alloc(bytes);
  for (let index = 0; index + 1 < buffer.length; index += 2) buffer.writeInt16LE(3000, index);
  return buffer;
}

function drafts(dir) {
  return fs.readdirSync(dir).filter((name) => /^mobile_.*\.json$/.test(name));
}

test("finish deletes the live draft so nothing can resurrect it", async () => {
  const { engine, dir, advance } = fixture();
  engine.start({ title: "Checkout Weekly", mode: "conversation" });
  engine.ingestAudio(speech());
  advance(30000);
  assert.equal(drafts(dir).length, 1, "an active meeting keeps exactly one draft");
  await engine.finish();
  assert.deepEqual(drafts(dir), [], "finish must leave no draft behind");
});

test("a restarted engine never resurrects a finished meeting", async () => {
  const { engine, build, dir, advance } = fixture();
  engine.start({ title: "Busy", mode: "conversation" });
  engine.ingestAudio(speech());
  advance(2 * MINUTE);
  const finished = await engine.finish();
  assert.equal(finished.completed.status, "finished");

  advance(6 * 60 * MINUTE); // six hours later, exactly the reported symptom window
  const restarted = build();
  assert.equal(restarted.snapshot().active, null, "no active meeting after a clean finish");
  const sessions = JSON.parse(fs.readFileSync(path.join(dir, "index.json"), "utf8")).sessions;
  assert.equal(sessions.length, 1, "a finished meeting is recorded exactly once");
  assert.equal(sessions[0].elapsedMs, 2 * MINUTE, "the saved duration is the real one, not the wall clock");
});

test("a long-idle orphan draft is finalised as interrupted, never restored as live", async () => {
  const { engine, build, dir, advance } = fixture();
  engine.start({ title: "Abandoned", mode: "conversation" });
  engine.ingestAudio(speech());
  advance(3 * MINUTE);
  engine.persistDraft();
  assert.equal(drafts(dir).length, 1);

  // The process dies here. Six hours pass before anything starts again.
  advance(6 * 60 * MINUTE);
  const restarted = build();
  assert.equal(restarted.snapshot().active, null, "a six-hour-old draft is not an active meeting");
  assert.deepEqual(drafts(dir), [], "the orphan draft is cleared");

  const sessions = JSON.parse(fs.readFileSync(path.join(dir, "index.json"), "utf8")).sessions;
  assert.equal(sessions.length, 1, "the orphan is preserved, not discarded");
  assert.equal(sessions[0].status, "interrupted");
  assert.equal(sessions[0].endedReason, "orphan_draft");
  assert.ok(sessions[0].elapsedMs <= 4 * MINUTE, `duration billed to real activity, got ${sessions[0].elapsedMs}`);
});

test("a genuinely recent crash is recovered as paused with the dead time excluded", async () => {
  const { engine, build, advance } = fixture();
  engine.start({ title: "Crashed", mode: "conversation" });
  engine.ingestAudio(speech());
  advance(4 * MINUTE);
  engine.persistDraft();

  advance(5 * MINUTE); // inside the 30-minute recovery window
  const restarted = build();
  const active = restarted.snapshot().active;
  assert.ok(active, "a recent interrupted session is offered back");
  assert.equal(active.phase, "PAUSED", "it comes back paused, never silently recording");
  assert.equal(active.interrupted, true);
  assert.ok(active.elapsedMs <= 5 * MINUTE, `elapsed excludes the dead time, got ${active.elapsedMs}`);
});

test("the watchdog ends a session whose owner stopped heartbeating", async () => {
  const { engine, advance } = fixture();
  engine.start({ title: "Left the app", mode: "conversation" });
  engine.noteOwnerHeartbeat();
  engine.ingestAudio(speech());

  advance(2 * MINUTE);
  assert.equal(await engine.runWatchdog(), null, "two minutes of silence is not abandonment");

  advance(2 * MINUTE); // now four minutes with no heartbeat
  const result = await engine.runWatchdog();
  assert.ok(result, "an abandoned session is finalised");
  assert.equal(result.completed.status, "interrupted");
  assert.equal(result.completed.endedReason, "owner_gone");
  assert.equal(engine.snapshot().active, null, "no zombie remains");
  assert.ok(result.completed.elapsedMs <= 5 * MINUTE);
});

test("the watchdog never touches a long meeting that is still being used", async () => {
  const { engine, advance } = fixture();
  engine.start({ title: "Three hour workshop", mode: "conversation" });
  for (let minute = 0; minute < 180; minute += 1) {
    advance(MINUTE);
    engine.noteOwnerHeartbeat();
    engine.ingestAudio(speech());
    assert.equal(await engine.runWatchdog(), null, `killed a live meeting at minute ${minute}`);
  }
  assert.ok(engine.snapshot().active, "a three-hour meeting in active use survives");
});

test("a client that never heartbeats is judged on audio, not on the heartbeat clock", async () => {
  const { engine, advance } = fixture();
  engine.start({ title: "Old client build", mode: "conversation" });
  engine.ingestAudio(speech());

  advance(20 * MINUTE);
  assert.equal(await engine.runWatchdog(), null, "no heartbeat support must not cull a live meeting");

  advance(20 * MINUTE); // 40 minutes with no audio at all
  const result = await engine.runWatchdog();
  assert.equal(result?.completed?.endedReason, "no_audio");
});

test("transcript display is a display-only preference that survives the meeting", async () => {
  const { engine, build } = fixture();
  engine.start({ title: "Toggle", mode: "conversation" });
  assert.equal(engine.snapshot().presentation.transcriptVisible, false);

  const on = engine.updatePresentation({ transcriptVisible: true }, { origin: "iphone", version: 5 });
  assert.equal(on.presentation.transcriptVisible, true);
  assert.equal(on.presentation.origin, "iphone");

  // Transcription itself is untouched by the display flag.
  assert.equal(engine.ingestAudio(speech()).accepted, true);

  // A stale frame from the other surface cannot roll the choice back.
  const stale = engine.updatePresentation({ transcriptVisible: false }, { origin: "g2", version: 2 });
  assert.equal(stale.presentation.transcriptVisible, true, "an older version must not win");

  await engine.finish();
  const next = build();
  assert.equal(next.snapshot().presentation.transcriptVisible, true, "the last choice is remembered");
  const started = next.start({ title: "Second meeting", mode: "conversation" });
  assert.equal(started.presentation.transcriptVisible, true, "and it carries into the next meeting");
});

test("paused sessions are still transcribing-capable but reject audio", async () => {
  const { engine, advance } = fixture();
  engine.start({ title: "Pause discipline", mode: "conversation" });
  engine.ingestAudio(speech());
  await engine.pause();
  assert.equal(engine.ingestAudio(speech()).reason, "not_listening", "paused audio must be rejected");
  advance(MINUTE);
  await engine.resume();
  assert.equal(engine.ingestAudio(speech()).accepted, true, "resume restores capture");
});

test("a session paused and forgotten is eventually finalised", async () => {
  const { engine, advance } = fixture();
  engine.start({ title: "Paused forever", mode: "conversation" });
  engine.ingestAudio(speech());
  await engine.pause();

  advance(30 * MINUTE);
  assert.equal(await engine.runWatchdog(), null, "half an hour paused is still legitimate");

  advance(40 * MINUTE);
  const result = await engine.runWatchdog();
  assert.equal(result?.completed?.endedReason, "paused_too_long");
});

// ---------------------------------------------------------------------------
// Round-1 self-review found these four in the fixes themselves. They are the
// second-order failures: each one re-creates a smaller version of the original
// zombie-session or data-loss bug.
// ---------------------------------------------------------------------------

test("a recovered session's clock stays frozen while it waits to be resumed", async () => {
  const { engine, build, advance } = fixture();
  engine.start({ title: "Frozen clock", mode: "conversation" });
  engine.ingestAudio(speech());
  advance(3 * MINUTE);
  engine.persistDraft();

  advance(2 * MINUTE);
  const restarted = build();
  const atRecovery = restarted.snapshot().active.elapsedMs;
  assert.ok(atRecovery <= 4 * MINUTE, `elapsed at recovery was ${atRecovery}`);

  // Sitting untouched must not make the meeting longer.
  advance(20 * MINUTE);
  assert.equal(restarted.snapshot().active.elapsedMs, atRecovery, "a paused session must not keep counting");

  // Resuming accounts for the whole interruption in one place.
  await restarted.resume();
  advance(MINUTE);
  const afterResume = restarted.snapshot().active.elapsedMs;
  assert.ok(afterResume >= atRecovery + MINUTE - 1000 && afterResume <= atRecovery + MINUTE + 1000, `elapsed after resume was ${afterResume}`);
});

test("a second session is judged on its own heartbeats, not the previous one's", async () => {
  const { engine, advance } = fixture();
  engine.start({ title: "Heartbeating client", mode: "conversation" });
  engine.noteOwnerHeartbeat();
  engine.ingestAudio(speech());
  advance(MINUTE);
  await engine.finish();

  // A different client build that never heartbeats starts the next meeting.
  engine.start({ title: "Silent client", mode: "conversation" });
  engine.ingestAudio(speech());
  advance(5 * MINUTE);
  assert.equal(await engine.runWatchdog(), null, "the previous session's heartbeat must not condemn this one");
  assert.ok(engine.snapshot().active, "the meeting is still running");
});

test("a crash during Finish leaves a recoverable session, not an invisible file", async () => {
  const { engine, build, dir, advance } = fixture();
  engine.start({ title: "Crashed while saving", mode: "conversation" });
  engine.ingestAudio(speech());
  advance(2 * MINUTE);
  // Exactly what persistDraft writes once finish() has set the phase but before
  // the durable record lands.
  const draft = JSON.parse(fs.readFileSync(path.join(dir, `${engine.snapshot().active.id}.json`), "utf8"));
  fs.writeFileSync(path.join(dir, `${draft.id}.json`), JSON.stringify({ ...draft, status: "stopping", phase: "STOPPING" }, null, 2));

  advance(MINUTE);
  const restarted = build();
  assert.ok(restarted.snapshot().active, "a session interrupted mid-save is offered back");
  assert.equal(restarted.snapshot().active.phase, "PAUSED");
  assert.deepEqual(drafts(dir).filter((name) => name !== `${draft.id}.json`), [], "no other draft is left behind");
});

test("a draft that cannot be saved is kept, never deleted", async () => {
  const { engine, build, dir, advance } = fixture();
  engine.start({ title: "Unsaveable", mode: "conversation" });
  engine.ingestAudio(speech());
  advance(MINUTE);
  engine.persistDraft();
  const draftName = drafts(dir)[0];

  // Old enough to be swept, and its title makes the completed-record write fail.
  const raw = JSON.parse(fs.readFileSync(path.join(dir, draftName), "utf8"));
  fs.writeFileSync(path.join(dir, draftName), JSON.stringify({ ...raw, startedAt: null }, null, 2));
  advance(6 * 60 * MINUTE);

  const restarted = build();
  assert.equal(restarted.snapshot().active, null);
  assert.ok(drafts(dir).includes(draftName), "an unsaveable draft survives instead of being discarded");
  const kept = (restarted.snapshot().lifecycle.recoveredDrafts || []).find((item) => item.action === "kept");
  assert.ok(kept, "and the failure is reported rather than silent");
});

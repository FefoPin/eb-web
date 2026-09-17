/**
 * EB-Web Meetings — session lifecycle regression suite.
 *
 * The transition from pressing Stop to a note appearing in 20_Trabalho/Reunioes
 * had NO automated coverage of any kind before 2026-09-14: no test in this repo
 * had ever called runMeetingAction("stop"). Everything that transition does —
 * flush the transcript, close the diagnostics journal, export the note, write
 * the sidecar, append the session index, reset state for the next meeting —
 * shipped unguarded, and three separate defects lived there.
 *
 * These tests export into the REAL vault, because exportMeetingTranscript
 * resolves its own path. Every file they create is removed again, and the
 * session index is restored byte-for-byte.
 */

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

process.env.G2_MEETING_SPAWN_CAPTURE = "0";
// The stop path ends in a live LLM summary. The seam below keeps this suite
// offline and deterministic; production is unaffected.
process.env.G2_SKIP_MEETING_POSTPROCESS = "1";

const provider = require("./g2_static_provider");

// Resolve the meetings folder the way the product does, not by assuming the
// checkout IS the vault. A code-only install has no 20_Trabalho beside it, and
// this suite used to read that directory directly — so it passed here and threw
// ENOENT in a release build, which is the one place it most needed to run.
const MEETINGS_DIR = require("./runtime_paths").vaultPath("20_Trabalho", "Reunioes");
const SESSIONS_INDEX = path.join(MEETINGS_DIR, "_sessions.json");
fs.mkdirSync(MEETINGS_DIR, { recursive: true });

function removeSavedMeeting(notePath) {
  if (!notePath) return;
  const sidecar = `${String(notePath).replace(/\.md$/i, "")}.diagnostics.json`;
  for (const file of [notePath, sidecar]) {
    if (file && fs.existsSync(file)) fs.rmSync(file);
  }
}

/**
 * Snapshot the meetings directory so a test can find exactly what it created.
 *
 * A test cannot predict the filename: the export derives it from the first words
 * of the TRANSCRIPT, not from the title passed to start. That is itself a defect
 * (a hallucinated first line named a real meeting
 * "die-britten-zeigt-aus-der-prasidentschaft-…" while its frontmatter title was
 * correct — see docs/meetings/), but these tests must not depend on it either way.
 */
function snapshotDir() {
  return new Set(fs.readdirSync(MEETINGS_DIR));
}
function createdSince(before) {
  return fs.readdirSync(MEETINGS_DIR)
    .filter((f) => !before.has(f))
    .map((f) => path.join(MEETINGS_DIR, f));
}

function readIndex() {
  if (!fs.existsSync(SESSIONS_INDEX)) return [];
  try {
    const parsed = JSON.parse(fs.readFileSync(SESSIONS_INDEX, "utf8"));
    return Array.isArray(parsed) ? parsed : (Array.isArray(parsed.sessions) ? parsed.sessions : []);
  } catch { return []; }
}

/** Restore the session index byte-for-byte; these tests must not consume its 100-row budget. */
async function withPreservedIndex(fn) {
  const had = fs.existsSync(SESSIONS_INDEX);
  const before = had ? fs.readFileSync(SESSIONS_INDEX) : null;
  try { return await fn(); }
  finally {
    if (had) fs.writeFileSync(SESSIONS_INDEX, before);
    else if (fs.existsSync(SESSIONS_INDEX)) fs.rmSync(SESSIONS_INDEX);
  }
}

function speak(text, sessionId) {
  return provider.commitMeetingTranscriptText(text, {
    sessionId,
    provider: "test",
    model: "test",
    audioLevel: 5000,
    speechEvidence: { known: true, coverage: 1, meanAmplitude: 5000 },
  });
}

test("MEETING_STOPS + SAVE_FINISH_PERSISTS: finishing writes a note and a closed sidecar", async () => {
  await withPreservedIndex(async () => {
    let notePath = null;
    const seen = snapshotDir();
    try {
      await provider.runMeetingAction("start", { title: "EB-Web lifecycle test alpha" });
      assert.equal(provider.meetingSession.recording, true, "start must put the session in recording");

      const sid = provider.meetingSession.sessionId;
      speak("This is the first thing anybody said in the meeting.", sid);
      speak("And this is the second thing, which must also survive.", sid);

      await provider.runMeetingAction("stop");

      const written = createdSince(seen).filter((f) => f.endsWith(".md"));
      assert.equal(written.length, 1, `exactly one note expected, got ${JSON.stringify(written)}`);
      notePath = written[0];

      const body = fs.readFileSync(notePath, "utf8");
      assert.match(body, /first thing anybody said/, "the transcript must reach the saved note");
      assert.match(body, /second thing/, "no committed line may be dropped at save");

      const sidecarPath = notePath.replace(/\.md$/, ".diagnostics.json");
      assert.ok(fs.existsSync(sidecarPath), "a diagnostics sidecar must be written beside the note");
      const diag = JSON.parse(fs.readFileSync(sidecarPath, "utf8"));

      // The defect this guards: end() was never called, so every sidecar in the
      // vault carried endedAt null and measured elapsed as "now minus begin" at
      // report time — which is how one meeting came to report 70:23:17.
      assert.notEqual(diag.session.endedAt, null, "the sidecar must record when the meeting ended");
      assert.ok(
        diag.session.elapsedMs >= 0 && diag.session.elapsedMs < 5 * 60_000,
        `elapsed must be this meeting, not wall clock since it began — got ${diag.session.elapsedMs}ms`,
      );
      assert.ok(
        (diag.timeline || []).some((e) => e.type === "session_ended"),
        "the timeline must close with session_ended",
      );
    } finally {
      removeSavedMeeting(notePath);
      if (provider.meetingSession.recording) await provider.runMeetingAction("stop").catch(() => {});
    }
  });
});

test("NO_ZOMBIE_AFTER_FINISH + SECOND_MEETING_WORKS: state does not leak into the next meeting", async () => {
  await withPreservedIndex(async () => {
    const notes = [];
    const seen = snapshotDir();
    try {
      await provider.runMeetingAction("start", { title: "EB-Web lifecycle test bravo" });
      const firstId = provider.meetingSession.sessionId;
      speak("Content that belongs only to the first meeting.", firstId);
      await provider.runMeetingAction("stop");

      assert.equal(provider.meetingSession.recording, false, "finish must actually stop the runtime");
      assert.equal(provider.meetingSession.startedAt, null, "a finished meeting must not stay started");

      const afterFirst = snapshotDir();
      await provider.runMeetingAction("start", { title: "EB-Web lifecycle test charlie" });
      const secondId = provider.meetingSession.sessionId;
      assert.notEqual(secondId, firstId, "a new meeting must get a new session id");
      assert.ok(
        !String(provider.meetingState.fullTranscriptText || "").includes("belongs only to the first"),
        "the second meeting must not inherit the first meeting's transcript",
      );
      assert.ok(
        provider.meetingSession.totalDurationSec < 5,
        `the timer must restart for a new meeting, got ${provider.meetingSession.totalDurationSec}s`,
      );

      speak("Content that belongs only to the second meeting.", secondId);
      await provider.runMeetingAction("stop");

      for (const f of createdSince(seen)) if (f.endsWith(".md")) notes.push(f);
      assert.equal(notes.length, 2, `each meeting gets its own note, got ${notes.length}`);

      const second = createdSince(afterFirst).filter((f) => f.endsWith(".md"));
      assert.equal(second.length, 1, "the second meeting writes its own note");
      const secondBody = fs.readFileSync(second[0], "utf8");
      assert.ok(
        !secondBody.includes("belongs only to the first"),
        "the second meeting's note must not contain the first meeting's speech",
      );
    } finally {
      for (const n of notes) removeSavedMeeting(n);
      if (provider.meetingSession.recording) await provider.runMeetingAction("stop").catch(() => {});
    }
  });
});

test("PAUSE_HOLDS_THE_MEETING: pause stops the stream and the clock without losing text", async () => {
  await withPreservedIndex(async () => {
    let notePath = null;
    const seen = snapshotDir();
    try {
      await provider.runMeetingAction("start", { title: "EB-Web lifecycle test delta" });
      const sid = provider.meetingSession.sessionId;
      speak("Spoken before the pause.", sid);
      const beforePause = String(provider.meetingState.fullTranscriptText || "");

      await provider.runMeetingAction("pause");

      // Pause is enforced UPSTREAM of the transcript, which is the correct layer:
      // it drops `recording`, tears the streaming socket down and clears the audio
      // buffer, so no further speech can reach the commit at all.
      //
      // commitMeetingTranscriptText itself deliberately does NOT check
      // `recording` — closeStreamingSocket flushes the provider's already
      // finalised buffer through it during the pause transition, and that text
      // belongs in the meeting. Asserting "a direct commit is refused while
      // paused" would therefore be asserting the wrong contract.
      assert.equal(provider.meetingSession.recording, false, "pause must leave the session not recording");
      const stream = provider.streamingSttStateForTests();
      assert.notEqual(stream.status, "live", `pause must stop the STT stream, status=${stream.status}`);

      const elapsedAtPause = provider.meetingSession.totalDurationSec;
      await new Promise((r) => setTimeout(r, 1500));
      assert.equal(
        provider.meetingSession.totalDurationSec,
        elapsedAtPause,
        "the meeting clock must not advance while paused",
      );
      assert.ok(
        String(provider.meetingState.fullTranscriptText || "").includes("before the pause"),
        "pausing must not discard what was already committed",
      );

      await provider.runMeetingAction("resume");
      assert.equal(provider.meetingSession.sessionId, sid, "resume must continue the SAME meeting");
      assert.ok(
        provider.meetingSession.totalDurationSec >= elapsedAtPause,
        `resume must not reset the clock — ${elapsedAtPause}s became ${provider.meetingSession.totalDurationSec}s`,
      );

      speak("Spoken after the resume.", sid);
      const after = String(provider.meetingState.fullTranscriptText || "");
      assert.ok(after.includes("before the pause"), "FINAL_TRANSCRIPT_DOES_NOT_DISAPPEAR across a pause");
      assert.ok(after.includes("after the resume"), "resume must accept transcript again");
      assert.ok(after.length > beforePause.length, "the transcript must grow across a pause/resume cycle");

      await provider.runMeetingAction("stop");
      const written = createdSince(seen).filter((f) => f.endsWith(".md"));
      if (written.length) notePath = written[0];
    } finally {
      removeSavedMeeting(notePath);
      if (provider.meetingSession.recording) await provider.runMeetingAction("stop").catch(() => {});
    }
  });
});

test("LONG_SPEECH_SURVIVES: a long monologue keeps every line, in the note as well as in memory", async () => {
  await withPreservedIndex(async () => {
    let notePath = null;
    const seen = snapshotDir();
    try {
      await provider.runMeetingAction("start", { title: "EB-Web lifecycle test echo" });
      const sid = provider.meetingSession.sessionId;
      const lines = 150;
      for (let i = 0; i < lines; i++) {
        speak(`Segment number ${i} of a long uninterrupted explanation that carries real words.`, sid);
      }
      const text = String(provider.meetingState.fullTranscriptText || "");
      const present = Array.from({ length: lines }, (_, i) => text.includes(`Segment number ${i} `)).filter(Boolean).length;
      assert.equal(present, lines, `every committed line must survive in memory; ${lines - present} went missing`);

      await provider.runMeetingAction("stop");
      const written = createdSince(seen).filter((f) => f.endsWith(".md"));
      assert.equal(written.length, 1, `one note expected, got ${JSON.stringify(written)}`);
      notePath = written[0];
      const body = fs.readFileSync(notePath, "utf8");
      // The canonical transcript must not be trimmed to the HUD window on save.
      assert.ok(body.includes("Segment number 0 "), "the saved note must not truncate the head of a long meeting");
      assert.ok(body.includes(`Segment number ${lines - 1} `), "the saved note must not truncate the tail");
    } finally {
      removeSavedMeeting(notePath);
      if (provider.meetingSession.recording) await provider.runMeetingAction("stop").catch(() => {});
    }
  });
});

test("SESSION_INDEX_ONE_ROW_PER_MEETING: finishing appends exactly one history entry", async () => {
  await withPreservedIndex(async () => {
    let notePath = null;
    const seen = snapshotDir();
    try {
      await provider.runMeetingAction("start", { title: "EB-Web lifecycle test foxtrot" });
      speak("A meeting that should appear once in history.", provider.meetingSession.sessionId);
      await provider.runMeetingAction("stop");

      const written = createdSince(seen).filter((f) => f.endsWith(".md"));
      assert.equal(written.length, 1, "one note expected");
      notePath = written[0];
      // Relative to the VAULT, which is what the index stores. Computing it
      // against the checkout only worked while the two were the same directory.
      const rel = path.relative(require("./runtime_paths").vaultRoot(), notePath).split(path.sep).join("/");

      const mine = readIndex().filter((row) => String(row.file || "").split("\\").join("/") === rel);
      // The defect this guards: readMeetingSessions() rediscovers the .md the
      // save just wrote and synthesises a second row for it (sttProvider "file"),
      // which logMeetingSession then persists. The index held 100 rows covering
      // 51 unique meetings while 113 sat on disk.
      assert.equal(
        mine.length,
        1,
        `a meeting must be indexed once, found ${mine.length}: ${JSON.stringify(mine.map((m) => m.sttProvider))}`,
      );
    } finally {
      removeSavedMeeting(notePath);
      if (provider.meetingSession.recording) await provider.runMeetingAction("stop").catch(() => {});
    }
  });
});

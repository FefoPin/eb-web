const test = require("node:test");
const assert = require("node:assert/strict");
const { MeetingVad, meanAmplitude, bytesToMs } = require("./meeting_vad");

const SAMPLE_RATE = 16000;

function pcm(ms, amplitude, { noise = 0 } = {}) {
  const samples = Math.round(SAMPLE_RATE * ms / 1000);
  const buffer = Buffer.alloc(samples * 2);
  let seed = 12345;
  for (let i = 0; i < samples; i += 1) {
    seed = (seed * 1103515245 + 12345) & 0x7fffffff;
    const jitter = noise ? ((seed % (noise * 2)) - noise) : 0;
    const value = (i % 2 === 0 ? amplitude : -amplitude) + jitter;
    buffer.writeInt16LE(Math.max(-32000, Math.min(32000, Math.round(value))), i * 2);
  }
  return buffer;
}

const SILENCE = (ms) => Buffer.alloc(Math.round(SAMPLE_RATE * ms / 1000) * 2);
const ROOM_TONE = (ms) => pcm(ms, 8, { noise: 6 });
const FAN_NOISE = (ms) => pcm(ms, 22, { noise: 10 });
const SPEECH = (ms) => pcm(ms, 900, { noise: 300 });

function drain(vad, chunks) {
  const forwarded = [];
  for (const chunk of chunks) {
    const result = vad.push(chunk);
    if (result.forward) forwarded.push(result.forward);
  }
  return forwarded.length ? Buffer.concat(forwarded) : Buffer.alloc(0);
}

test("pure silence is never forwarded to the provider", () => {
  const vad = new MeetingVad();
  // 30 s of digital silence, in 100 ms chunks like the real capture.
  const chunks = Array.from({ length: 300 }, () => SILENCE(100));
  const forwarded = drain(vad, chunks);
  // Only keep-alive frames (20 ms every 5 s) may leave, and they are zeros.
  assert.ok(bytesToMs(forwarded.length) < 200, `forwarded ${bytesToMs(forwarded.length)}ms of silence`);
  assert.equal(meanAmplitude(forwarded), 0);
  assert.equal(vad.snapshot().openings, 0);
});

test("2 minutes of room tone never opens the gate", () => {
  const vad = new MeetingVad();
  const chunks = Array.from({ length: 1200 }, () => ROOM_TONE(100));
  drain(vad, chunks);
  assert.equal(vad.snapshot().openings, 0);
});

test("fan noise never opens the gate", () => {
  const vad = new MeetingVad();
  drain(vad, Array.from({ length: 600 }, () => FAN_NOISE(100)));
  assert.equal(vad.snapshot().openings, 0);
});

test("a keyboard click is too short to open the gate", () => {
  const vad = new MeetingVad();
  // 40 ms transient, well under minSpeechMs (120 ms).
  drain(vad, [ROOM_TONE(1000), pcm(40, 3000), ROOM_TONE(1000)]);
  assert.equal(vad.snapshot().openings, 0);
});

test("real speech opens the gate and is forwarded", () => {
  const vad = new MeetingVad();
  drain(vad, [ROOM_TONE(1000), SPEECH(2000), ROOM_TONE(2000)]);
  const snap = vad.snapshot();
  assert.equal(snap.openings, 1);
  assert.ok(snap.speechMs >= 1900, `speechMs=${snap.speechMs}`);
});

test("pre-roll means the first syllable survives the gate", () => {
  const vad = new MeetingVad({ prerollMs: 400, minSpeechMs: 120 });
  drain(vad, [ROOM_TONE(2000)]);
  const before = vad.streamMs;
  vad.push(SPEECH(500));
  // The gate needs minSpeechMs of evidence before opening, but pre-roll
  // replays the audio from before that decision — so more audio is forwarded
  // than elapsed since the decision. Without pre-roll the opening ~120 ms
  // (the first syllable) would be lost.
  const forwardedMs = vad.streamMs - before;
  assert.ok(forwardedMs >= 480, `forwarded ${forwardedMs}ms, expected pre-roll to recover the onset`);
});

test("hangover keeps the gate open through a natural pause mid-sentence", () => {
  const vad = new MeetingVad({ hangoverMs: 700 });
  drain(vad, [SPEECH(1000), SILENCE(300), SPEECH(1000)]);
  // One continuous utterance, not two: a 300 ms breath must not close the gate.
  assert.equal(vad.snapshot().openings, 1);
});

test("the gate closes after the hangover expires", () => {
  const vad = new MeetingVad({ hangoverMs: 700 });
  drain(vad, [SPEECH(1000), SILENCE(2000)]);
  assert.equal(vad.open, false);
  drain(vad, [SPEECH(1000)]);
  assert.equal(vad.snapshot().openings, 2);
});

test("a quiet stretch inside a sentence does not become an utterance boundary", () => {
  // 2026-09-23: 700 ms of quiet speech expired the hangover, the gate injected
  // 400 ms of zeros and reopened immediately; the provider endpointed on the
  // zeros and the answer came out as one-word fragments.
  const vad = new MeetingVad({ hangoverMs: 700, closeConfirmMs: 1000 });
  const QUIET = (ms) => pcm(ms, 20, { noise: 5 });
  const closes = [SPEECH(1000), QUIET(1500), SPEECH(1000)].map((c) => vad.push(c)).filter((r) => r.closed).length;
  assert.equal(closes, 0, "no boundary may be sent for a pause speech interrupts");
  assert.equal(vad.snapshot().openings, 1);
  assert.equal(vad.snapshot().resumes, 1);
  // The held-back audio is replayed, not dropped: the provider hears all of it.
  assert.ok(vad.streamMs >= 3400, `forwarded ${vad.streamMs}ms`);
});

test("a confirmed close still sends its silence block once", () => {
  const vad = new MeetingVad({ hangoverMs: 700, closeConfirmMs: 1000 });
  const results = [SPEECH(1000), SILENCE(3000)].map((chunk) => vad.push(chunk));
  assert.equal(results.filter((r) => r.closed).length, 1);
  assert.equal(vad.open, false);
});

test("closing emits digital silence so the provider can endpoint the utterance", () => {
  const vad = new MeetingVad({ closeSilenceMs: 400 });
  drain(vad, [SPEECH(800)]);
  const beforeClose = vad.streamMs;
  drain(vad, [SILENCE(2000)]);
  // Without this the provider receives one unbroken stream of concatenated
  // speech and may hold tokens non-final indefinitely.
  assert.ok(vad.streamMs - beforeClose >= 400, "expected a silence block on close");
});

// ---------------------------------------------------------------------------
// Audio evidence — the signal that replaced "does the text look foreign"
// ---------------------------------------------------------------------------

test("evidence for a speech window reports full coverage", () => {
  const vad = new MeetingVad();
  drain(vad, [ROOM_TONE(1000)]);
  const start = vad.streamMs;
  drain(vad, [SPEECH(2000)]);
  const end = vad.streamMs;
  const evidence = vad.evidenceForWindow(start, end);
  assert.equal(evidence.known, true);
  assert.ok(evidence.coverage > 0.9, `coverage=${evidence.coverage}`);
  assert.ok(evidence.meanAmplitude > 300, `meanAmplitude=${evidence.meanAmplitude}`);
});

test("evidence for a silent window reports zero coverage", () => {
  const vad = new MeetingVad();
  drain(vad, [SPEECH(1000), SILENCE(4000)]);
  // The keep-alive frames are the only thing on the timeline after the close
  // silence, and they are recorded as non-speech.
  const evidence = vad.evidenceForWindow(vad.streamMs - 300, vad.streamMs);
  assert.equal(evidence.coverage, 0);
});

test("evidence is aligned to the segment, not to the moment the final arrives", () => {
  // The exact failure the old pipeline had: a final for speech that ended a
  // second ago, evaluated while the room is now silent. Aligned evidence must
  // describe the SPEECH, not the current silence.
  const vad = new MeetingVad();
  drain(vad, [ROOM_TONE(500)]);
  const speechStart = vad.streamMs;
  drain(vad, [SPEECH(1500)]);
  const speechEnd = vad.streamMs;
  drain(vad, [SILENCE(3000)]); // provider lag: the final arrives now

  const aligned = vad.evidenceForWindow(speechStart, speechEnd);
  // The window AFTER the utterance — where a hallucination emitted during the
  // silence would be stamped — scores zero.
  const afterwards = vad.evidenceForWindow(speechEnd + 500, vad.streamMs);
  assert.ok(aligned.coverage > 0.9, "the segment's own window is speech");
  assert.equal(afterwards.coverage, 0, "the silence after it is silence");
  // The old code judged the first segment using the second number.
});

test("an unknown window is reported as unknown rather than as silence", () => {
  // §10: when uncertain, preserve speech. An unusable timestamp must not be
  // indistinguishable from measured silence.
  const vad = new MeetingVad();
  drain(vad, [SPEECH(1000)]);
  assert.equal(vad.evidenceForWindow(null, undefined).known, false);
  assert.equal(vad.evidenceForWindow(900000, 901000).known, false);
});

test("the timeline stays bounded across a long meeting", () => {
  const vad = new MeetingVad();
  // 400 turns of speech separated by real pauses ~= a talkative hour.
  for (let i = 0; i < 400; i += 1) drain(vad, [SPEECH(2000), SILENCE(4000)]);
  const snap = vad.snapshot();
  assert.ok(snap.runs <= vad.config.maxRuns, `runs=${snap.runs}`);
  // Two thirds of this meeting is silence; the hangover forwards the first
  // 700 ms of each pause, so roughly half the total should be gated away.
  assert.ok(snap.gatedRatio > 0.4, `expected most silence gated, gatedRatio=${snap.gatedRatio}`);
});

test("disabling the gate restores the previous forward-everything behaviour", () => {
  const vad = new MeetingVad({ enabled: false });
  const input = SILENCE(1000);
  const result = vad.push(input);
  assert.equal(result.forward.length, input.length);
  assert.equal(result.speech, true);
});

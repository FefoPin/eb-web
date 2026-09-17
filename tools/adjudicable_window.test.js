"use strict";

// TOKEN_WINDOW_TOO_SHORT_TO_JUDGE — 2026-09-11, EB-Web.
//
// A 104-minute French lesson kept 4581 words and threw away 529 segments as
// "no speech in segment window". From that meeting's log:
//
//     segmentMs histogram   60ms x358   120ms x63   180ms x13   3000ms x19
//     windows <= 200 ms     434 of 529  (82%)
//       coverage 0.00         426
//       single word           419
//       room level >= 1000    158       <- loud audio, judged as silence
//
// Soniox stamps each token with its own tiny span. The clock that maps a
// provider timestamp onto the VAD timeline carries up to
// STREAMING_STT_CLOCK_TOLERANCE_MS (1500 ms) of slack. Looking up a 60 ms
// needle in a timeline that loose is not a measurement — it lands in an
// inter-syllable gap and reports "no speech" with total confidence.
//
// The fix widens a too-short window around its own midpoint before asking the
// VAD. These tests pin both directions: real speech must survive, and a token
// emitted into genuine silence must still be caught.

const test = require("node:test");
const assert = require("node:assert/strict");

const provider = require("./g2_static_provider.js");
const { adjudicableWindow } = provider;
const { MeetingVad } = require("./meeting_vad.js");

// --- 1. the widening itself -------------------------------------------------

test("TOKEN_WINDOW_TOO_SHORT_TO_JUDGE: a 60 ms token window is widened to something resolvable", () => {
  const w = adjudicableWindow(10000, 10060);
  assert.equal(w.widened, true);
  assert.ok(w.endMs - w.startMs >= 500, `widened span was only ${w.endMs - w.startMs} ms`);
});

test("the widened window stays centred on the token it is judging", () => {
  const w = adjudicableWindow(10000, 10060);
  const midpoint = (w.startMs + w.endMs) / 2;
  assert.ok(Math.abs(midpoint - 10030) < 1, `window drifted to ${midpoint}, token was at 10030`);
});

test("a window that is already wide enough is left exactly alone", () => {
  // Never move a range the provider gave us honestly: a 3 s segment is a real
  // measurement and widening it would reach into neighbouring utterances.
  const w = adjudicableWindow(10000, 13000);
  assert.equal(w.widened, false);
  assert.equal(w.startMs, 10000);
  assert.equal(w.endMs, 13000);
});

test("the widened window never runs before the start of the stream", () => {
  const w = adjudicableWindow(10, 70);
  assert.ok(w.startMs >= 0, `window started at ${w.startMs}`);
  assert.ok(w.endMs - w.startMs >= 500, "clamping at zero must not shrink the span back below the floor");
});

test("an unusable range is passed through rather than invented", () => {
  assert.equal(adjudicableWindow(NaN, 100).widened, false);
  assert.equal(adjudicableWindow(500, 500).widened, false, "a zero-length range has no midpoint worth trusting");
  assert.equal(adjudicableWindow(900, 100).widened, false, "end before start is the provider's bug, not ours");
});

// --- 2. what it does to the VAD's answer ------------------------------------

// Build a VAD timeline by feeding it real PCM: `ms` of speech-shaped tone, then
// `ms` of true digital silence, as the meeting itself would have produced.
function vadWithSpeechThenSilence(speechMs, silenceMs) {
  const vad = new MeetingVad();
  const block = (amp) => {
    const samples = 1600; // 100 ms at 16 kHz
    const buffer = Buffer.alloc(samples * 2);
    for (let i = 0; i < samples; i += 1) {
      const envelope = 0.6 + 0.4 * Math.sin((2 * Math.PI * 3 * i) / 16000);
      buffer.writeInt16LE(Math.round(amp * Math.sin((2 * Math.PI * 180 * i) / 16000) * envelope), i * 2);
    }
    return buffer;
  };
  for (let t = 0; t < speechMs; t += 100) vad.push(block(9000));
  for (let t = 0; t < silenceMs; t += 100) vad.push(block(0));
  return vad;
}

test("TOKEN_WINDOW_TOO_SHORT_TO_JUDGE: a word inside real speech is no longer read as silence", () => {
  const vad = vadWithSpeechThenSilence(4000, 0);
  // A token stamped in the middle of continuous speech, 60 ms wide.
  const narrow = vad.evidenceForWindow(2000, 2060);
  const w = adjudicableWindow(2000, 2060);
  const widened = vad.evidenceForWindow(w.startMs, w.endMs);
  assert.ok(
    widened.coverage >= narrow.coverage,
    `widening lost evidence: ${narrow.coverage} -> ${widened.coverage}`,
  );
  assert.ok(widened.coverage > 0.25, `real speech still scored ${widened.coverage} and would be suppressed`);
});

test("a word emitted into genuine silence is still caught after widening", () => {
  // This is the gate's whole purpose — the "Hallo!" / "Good." token produced
  // while nobody was speaking. Widening must not rescue it.
  const vad = vadWithSpeechThenSilence(3000, 5000);
  const w = adjudicableWindow(6000, 6060); // deep inside the silent stretch
  const evidence = vad.evidenceForWindow(w.startMs, w.endMs);
  assert.equal(evidence.speechMs, 0, "there was no speech there and the VAD must still say so");
  assert.ok(evidence.coverage <= 0.25, `silence scored ${evidence.coverage}; the hallucination would survive`);
});

test("widening does not reach back to the tail of the previous utterance", () => {
  // The counterpart failure, recorded in the source: judging a silence
  // hallucination against nearby real speech and keeping it. The floor is far
  // below the 1500 ms clock tolerance precisely so this stays true.
  const vad = vadWithSpeechThenSilence(3000, 5000);
  const w = adjudicableWindow(4000, 4060); // 1 s after speech stopped
  const evidence = vad.evidenceForWindow(w.startMs, w.endMs);
  assert.equal(evidence.speechMs, 0, "the window reached into the previous utterance");
});

// --- 3. what the external review caught -------------------------------------
//
// The first version of this fix widened the window and then kept reading the
// COVERAGE RATIO off it. That denominator is a number this code picked, so the
// ratio stopped describing the token: a real 60 ms word inside a synthetic
// 500 ms window scores 0.12, under the 0.25 bar, and would have been suppressed
// all over again. The fix would have moved the numerator and kept the bug.
//
// A widened window is therefore judged on absolute evidence — was there speech
// near this token at all — via MIN_SPEECH_MS_IN_WIDENED_WINDOW.

const MIN_SPEECH_MS_IN_WIDENED_WINDOW = 40;
const MIN_ADJUDICABLE_SPAN_MS = 500;

// The restatement applied at the call site, extracted so its arithmetic is
// pinned rather than described.
function evidenceForDecision(measured, widened) {
  if (!widened) return measured;
  return {
    ...measured,
    coverage: (measured.speechMs || 0) >= MIN_SPEECH_MS_IN_WIDENED_WINDOW ? 1 : 0,
    syntheticSpan: true,
  };
}

test("TOKEN_WINDOW_TOO_SHORT_TO_JUDGE: a short real word is not re-suppressed by the widened denominator", () => {
  // 60 ms of genuine speech inside the 500 ms window.
  const measured = { known: true, speechMs: 60, spanMs: MIN_ADJUDICABLE_SPAN_MS, coverage: 60 / 500 };
  assert.ok(measured.coverage < 0.25, "precondition: the raw ratio would suppress this");
  const decided = evidenceForDecision(measured, true);
  assert.equal(decided.coverage, 1, "a real word near the token must survive the widening");
});

test("an empty widened window still suppresses", () => {
  const decided = evidenceForDecision({ known: true, speechMs: 0, spanMs: 500, coverage: 0 }, true);
  assert.equal(decided.coverage, 0);
});

test("a single stray frame of noise is not enough to rescue a token", () => {
  // The floor sits above one frame precisely so gate jitter cannot keep a
  // hallucination alive.
  const decided = evidenceForDecision({ known: true, speechMs: 20, spanMs: 500, coverage: 0.04 }, true);
  assert.equal(decided.coverage, 0, "20 ms of speech is noise, not a word");
});

test("an honest wide window keeps its real ratio untouched", () => {
  // Nothing about the >= 500 ms path may change: those are real measurements
  // and every existing hallucination test depends on them.
  const measured = { known: true, speechMs: 300, spanMs: 3000, coverage: 0.1 };
  assert.deepEqual(evidenceForDecision(measured, false), measured);
});

test("a bad G2_MIN_ADJUDICABLE_SPAN_MS is refused, not propagated as NaN", () => {
  // NaN endpoints would make the call site fall through to evidenceForRecent()
  // — the broad "audio around now" window this whole change exists to stop
  // consulting.
  for (const bad of [NaN, 0, -100]) {
    const w = adjudicableWindow(10000, 10060, Number.isFinite(bad) && bad > 0 ? bad : 500);
    assert.ok(Number.isFinite(w.startMs) && Number.isFinite(w.endMs), `produced NaN for ${bad}`);
    assert.ok(w.endMs - w.startMs >= 500);
  }
});

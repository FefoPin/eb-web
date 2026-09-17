"use strict";

// The HTTP transcript "works fine and then suddenly stops".
//
// Two clocks, and nothing translated between them.
//
// The voice gate deliberately does not forward silence to the streaming
// provider — that is what stopped "Hallo!" and "Szybciej!" appearing out of a
// quiet room. So the provider's clock advances only while somebody is speaking,
// while the VAD's streamMs advances over all audio. They diverge by exactly the
// silence suppressed so far, which grows for the whole meeting.
//
// Every transcript segment was judged by looking its provider timestamps up in
// the VAD timeline. Early on the drift is small and it works. Once the drift
// exceeds a segment's length, every lookup lands in silence and the hygiene
// layer suppresses real speech:
//
//     "reason":"no_speech_in_segment_window:0.00","speechMs":0,"segmentMs":60
//
// 300 of those in one log, alongside continuous vad_speech_start events.
//
// It compounds, too: a suppressed segment never updates lastTranscriptAt, so the
// stall watchdog demotes a provider that is working — 45 demotions in that same
// log — and the reconnect resets the provider clock to zero while streamMs keeps
// counting, after which the drift is the entire elapsed meeting.

const test = require("node:test");
const assert = require("node:assert/strict");
const provider = require("./g2_static_provider.js");

const { recordStreamClockAnchor, providerMsToVadMs, resetStreamClockAnchors, streamingSttStateForTests } = provider;

const BYTES_PER_MS = 32; // 16 kHz mono 16-bit

// Simulates forwarding `speechMs` of audio that began at `vadMs` on the VAD
// clock, exactly as sendPcmToStreamingStt does.
function forward(vadMs, speechMs) {
  recordStreamClockAnchor({ streamStartMs: vadMs });
  streamingSttStateForTests().audioBytesSent += speechMs * BYTES_PER_MS;
}

test("with no audio forwarded there is nothing to translate with, and it says so", () => {
  resetStreamClockAnchors();
  assert.equal(providerMsToVadMs(1000), null, "guessing here would produce a confidently wrong window");
  assert.equal(providerMsToVadMs(undefined), null);
});

test("a provider timestamp maps back to the moment the audio actually happened", () => {
  resetStreamClockAnchors();
  // 10s of speech from 0, then a 30s pause nobody forwards, then more speech.
  forward(0, 10_000);
  forward(40_000, 5_000);

  // The provider has only ever received 15s of audio.
  // Its t=2s is really 2s into the meeting.
  assert.equal(providerMsToVadMs(2_000), 2_000);
  // Its t=12s is 2s into the SECOND run, which began at 40s.
  assert.equal(providerMsToVadMs(12_000), 42_000);
});

test("the drift is the suppressed silence, and it accumulates", () => {
  resetStreamClockAnchors();
  // A realistic meeting: one second of speech, four of silence, repeated.
  let vadMs = 0;
  for (let turn = 0; turn < 60; turn += 1) {
    forward(vadMs, 1_000);
    vadMs += 5_000;
  }
  // Five minutes in, the provider has seen 60s of audio and the meeting is 300s
  // old. Untranslated, the provider's t=59s would be looked up at 59s — four
  // minutes away from where that speech actually happened.
  const mapped = providerMsToVadMs(59_000);
  assert.equal(mapped, 295_000);
  assert.ok(Math.abs(mapped - 59_000) > 200_000, "this is the gap that suppressed real speech");
});

test("a reconnect resets the mapping instead of poisoning it", () => {
  resetStreamClockAnchors();
  forward(0, 10_000);
  forward(120_000, 10_000);
  assert.equal(providerMsToVadMs(15_000), 125_000);

  // The provider's clock restarts at zero on reconnect. Keeping the old anchors
  // is what made the breakage permanent after the first demotion.
  resetStreamClockAnchors();
  forward(200_000, 3_000);

  assert.equal(providerMsToVadMs(1_000), 201_000, "the new stream must map from where it actually resumed");
});

test("a timestamp before the first anchor is clamped, never extrapolated backwards", () => {
  resetStreamClockAnchors();
  forward(90_000, 5_000);
  // The provider cannot legitimately report a time before its own first audio,
  // but a rounding error should land on the first anchor rather than somewhere
  // negative.
  assert.equal(providerMsToVadMs(0), 90_000);
});

test("one anchor covers a continuous run rather than one per buffer", () => {
  resetStreamClockAnchors();
  // 100 consecutive 100ms buffers with no gap: both clocks advance together, so
  // a single anchor describes all of it.
  let vadMs = 0;
  for (let index = 0; index < 100; index += 1) {
    forward(vadMs, 100);
    vadMs += 100;
  }
  assert.equal(streamingSttStateForTests().clockAnchors.length, 1, "a continuous run needs one anchor");
  assert.equal(providerMsToVadMs(5_000), 5_000);
});

test("the anchor list is bounded, so a long meeting cannot grow it forever", () => {
  resetStreamClockAnchors();
  let vadMs = 0;
  for (let turn = 0; turn < 6000; turn += 1) {
    forward(vadMs, 500);
    vadMs += 3_000;
  }
  const anchors = streamingSttStateForTests().clockAnchors;
  assert.ok(anchors.length <= 4096, `anchor list grew to ${anchors.length}`);
  // The recent past is what segments are judged against, and it must stay exact.
  const providerMsNow = streamingSttStateForTests().audioBytesSent / BYTES_PER_MS;
  assert.equal(providerMsToVadMs(providerMsNow - 100), vadMs - 3_000 + 400);
});

// --- The user's bug, end to end ---------------------------------------------
//
// Reported 2026-09-03: "it works fine sometimes but suddenly it breaks and stops
// transcribing". This reproduces the mechanism against the real commit path.

const SAMPLE_RATE = 16000;
const SPEECH = (ms) => {
  const samples = Math.round(SAMPLE_RATE * ms / 1000);
  const buffer = Buffer.alloc(samples * 2);
  let seed = 987654321;
  for (let i = 0; i < samples; i += 1) {
    seed = (seed * 1103515245 + 12345) & 0x7fffffff;
    const value = (i % 2 === 0 ? 900 : -900) + ((seed % 600) - 300);
    buffer.writeInt16LE(Math.max(-32000, Math.min(32000, Math.round(value))), i * 2);
  }
  return buffer;
};
const SILENCE = (ms) => Buffer.alloc(Math.round(SAMPLE_RATE * ms / 1000) * 2);

function feed(buffer, chunkMs = 100) {
  const chunkBytes = Math.round(SAMPLE_RATE * chunkMs / 1000) * 2;
  for (let offset = 0; offset < buffer.length; offset += chunkBytes) {
    provider.handleMeetingAudioChunk({
      type: "meeting_audio_chunk", source: "g2_glasses", sampleRate: SAMPLE_RATE, packets: 1,
      audioBase64: buffer.subarray(offset, offset + chunkBytes).toString("base64"),
    });
  }
}

test("real speech survives after minutes of suppressed silence have moved the clocks apart", () => {
  provider.resetMeetingSession();
  provider.meetingSession.recording = true;
  provider.meetingSession.sessionId = "clock-drift-test";
  resetStreamClockAnchors();
  try {
    // Four turns of speech separated by long pauses. The gate forwards the
    // speech and drops the silence, so after this the provider has heard ~8s
    // while the meeting is ~3 minutes old.
    let providerHeardMs = 0;
    for (let turn = 0; turn < 4; turn += 1) {
      const vadAtTurnStart = provider.meetingVad.snapshot().streamMs;
      recordStreamClockAnchor({ streamStartMs: vadAtTurnStart });
      feed(SPEECH(2000));
      streamingSttStateForTests().audioBytesSent += 2000 * BYTES_PER_MS;
      providerHeardMs += 2000;
      feed(SILENCE(43000));
    }

    const meetingMs = provider.meetingVad.snapshot().streamMs;
    // The gate collapses long silences aggressively, so the drift here is
    // seconds rather than the minutes a real meeting accumulates. It only has
    // to exceed the segment length for the untranslated lookup to land outside
    // the speech, which is the whole failure.
    const drift = meetingMs - providerHeardMs;
    assert.ok(drift > 4_000,
      `the clocks must have drifted for this test to mean anything (${Math.round(meetingMs)} vs ${providerHeardMs})`);

    // Soniox stamps the last turn on its own clock: the final two seconds of
    // audio it received. Untranslated, that window lands ~3 minutes earlier
    // than the speech actually happened, in silence, and the segment is
    // suppressed as "no_speech_in_segment_window:0.00".
    const before = provider.transcriptStore.finalSegments.length;
    const accepted = provider.commitMeetingTranscriptText(
      "Precisamos validar a regra do merchant antes do deploy.",
      {
        sessionId: provider.meetingSession.sessionId,
        provider: "soniox",
        model: "stt-rt-v5",
        startMs: providerHeardMs - 2000,
        endMs: providerHeardMs,
      },
    );

    assert.equal(accepted, true, "real speech must not be suppressed because the two clocks disagree");
    assert.equal(provider.transcriptStore.finalSegments.length, before + 1);
    assert.match(provider.meetingState.fullTranscriptText, /validar a regra do merchant/);
  } finally {
    provider.meetingSession.recording = false;
    provider.resetMeetingSession();
    resetStreamClockAnchors();
  }
});

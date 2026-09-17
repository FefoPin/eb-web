// End-to-end reliability suite for the live meeting transcript.
//
// These drive the REAL provider functions — the same code path a meeting uses —
// rather than the modules in isolation. Each test corresponds to a numbered
// requirement in the production-readiness spec.

process.env.G2_MEETING_SPAWN_CAPTURE = "0";
process.env.G2_STREAMING_STT = "0";

const test = require("node:test");
const assert = require("node:assert/strict");
const provider = require("./g2_static_provider");

const SAMPLE_RATE = 16000;

function pcm(ms, amplitude, noise = 0) {
  const samples = Math.round(SAMPLE_RATE * ms / 1000);
  const buffer = Buffer.alloc(samples * 2);
  let seed = 987654321;
  for (let i = 0; i < samples; i += 1) {
    seed = (seed * 1103515245 + 12345) & 0x7fffffff;
    const jitter = noise ? ((seed % (noise * 2)) - noise) : 0;
    const value = (i % 2 === 0 ? amplitude : -amplitude) + jitter;
    buffer.writeInt16LE(Math.max(-32000, Math.min(32000, Math.round(value))), i * 2);
  }
  return buffer;
}

const SILENCE = (ms) => Buffer.alloc(Math.round(SAMPLE_RATE * ms / 1000) * 2);
const ROOM_TONE = (ms) => pcm(ms, 8, 6);
const FAN = (ms) => pcm(ms, 22, 10);
const SPEECH = (ms) => pcm(ms, 900, 300);

/** Feed audio through the real ingest path (VAD gate included). */
function feed(buffer, chunkMs = 100) {
  const chunkBytes = Math.round(SAMPLE_RATE * chunkMs / 1000) * 2;
  for (let offset = 0; offset < buffer.length; offset += chunkBytes) {
    provider.handleMeetingAudioChunk({
      type: "meeting_audio_chunk",
      source: "g2_glasses",
      sampleRate: SAMPLE_RATE,
      packets: 1,
      audioBase64: buffer.subarray(offset, offset + chunkBytes).toString("base64"),
    });
  }
}

/** Provider-clock position, which is what STT timestamps are relative to. */
const streamMs = () => provider.meetingVad.streamMs;

/** Simulate an STT final for the audio between two provider-clock marks. */
function final(text, from, to, extra = {}) {
  return provider.commitMeetingTranscriptText(text, {
    sessionId: provider.meetingSession.sessionId,
    provider: "soniox",
    model: "stt-rt-v5",
    startMs: from,
    endMs: to,
    ...extra,
  });
}

function startMeeting() {
  provider.resetMeetingSession();
  provider.meetingSession.recording = true;
  provider.meetingClock.start();
  provider.transcriptStore.reset(provider.meetingSession.sessionId);
  provider.meetingVad.reset();
}

function endMeeting() {
  provider.resetMeetingSession();
}

// ===========================================================================
// §39 — SILENCE TESTS
// ===========================================================================

test("TEST A — 30 seconds of pure silence produces no canonical text", () => {
  startMeeting();
  try {
    feed(SILENCE(30000));
    // Whatever the provider might emit for this audio, the gate saw no speech.
    final("Hallo!", 0, streamMs() || 500);
    assert.equal(provider.transcriptStore.finalSegments.length, 0);
    assert.equal(provider.meetingState.fullTranscriptText, "");
  } finally { endMeeting(); }
});

test("TEST B — 2 minutes of pure silence produces no canonical text", () => {
  startMeeting();
  try {
    feed(SILENCE(120000));
    for (const text of ["eep", "Hi.", "Buon giorno."]) final(text, 0, Math.max(500, streamMs()));
    assert.equal(provider.transcriptStore.finalSegments.length, 0);
  } finally { endMeeting(); }
});

test("TEST C — fan noise produces no hallucinated conversation", () => {
  startMeeting();
  try {
    feed(FAN(60000));
    final("Skal vi ta pilaren?", 0, Math.max(500, streamMs()), { detectedLanguage: "no" });
    assert.equal(provider.transcriptStore.finalSegments.length, 0);
    assert.ok(provider.meetingSession.droppedHallucinations >= 1);
  } finally { endMeeting(); }
});

test("TEST D — keyboard typing produces no transcript", () => {
  startMeeting();
  try {
    for (let i = 0; i < 40; i += 1) { feed(ROOM_TONE(200)); feed(pcm(40, 3000)); }
    final("Szybciej!", 0, Math.max(500, streamMs()), { detectedLanguage: "pl" });
    assert.equal(provider.transcriptStore.finalSegments.length, 0);
  } finally { endMeeting(); }
});

test("TEST F — silence AFTER real speech produces no random foreign sentence", () => {
  // The exact 2026-08-07 report: real conversation, then a quiet stretch that
  // filled up with German, Norwegian, Polish and Italian one-liners.
  startMeeting();
  try {
    feed(ROOM_TONE(500));
    const speechFrom = streamMs();
    feed(SPEECH(4000));
    const speechTo = streamMs();
    assert.equal(final("We need to validate the merchant rule before deployment.", speechFrom, speechTo), true);

    feed(SILENCE(60000));
    const observed = [
      ["eep", null], ["Hallo!", "de"], ["Skal vi ta pilaren?", "no"],
      ["Hi.", "en"], ["Szybciej!", "pl"], ["Buon giorno.", "it"],
    ];
    // A provider can only stamp tokens against audio it actually received, so a
    // hallucination during silence lands at the CURRENT end of the stream
    // clock. Because the gate forwards only digital silence while nobody is
    // speaking, that region is measured non-speech.
    for (const [text, detectedLanguage] of observed) {
      const at = streamMs();
      final(text, Math.max(0, at - 400), at, { detectedLanguage });
    }

    assert.equal(provider.transcriptStore.finalSegments.length, 1, "only the real sentence survives");
    assert.match(provider.meetingState.fullTranscriptText, /validate the merchant rule/);
    for (const [text] of observed) {
      assert.doesNotMatch(provider.meetingState.fullTranscriptText, new RegExp(text.replace(/[.*+?^${}()|[\]\\!]/g, "\\$&")));
    }
  } finally { endMeeting(); }
});

test("real speech is kept, and every suppression is reason-coded", () => {
  startMeeting();
  try {
    feed(ROOM_TONE(400));
    const from = streamMs();
    feed(SPEECH(3000));
    const to = streamMs();
    assert.equal(final("The règle métier is already configured.", from, to, { confidence: 0.93 }), true);

    feed(SILENCE(20000));
    final("Guten Tag.", to + 3000, to + 3800, { detectedLanguage: "de" });

    const status = provider.getMeetingStatus();
    const log = status.transcriptCleanup.recentSuppressions;
    assert.ok(log.length >= 1, "suppressions must be traceable");
    assert.ok(log[0].reason, "every suppression carries a reason");
    assert.match(provider.meetingState.fullTranscriptText, /règle métier/);
  } finally { endMeeting(); }
});

// ===========================================================================
// §40 — LANGUAGE TESTS
// ===========================================================================

test("TEST G/H — an unsupported provider language never becomes active", () => {
  startMeeting();
  try {
    feed(ROOM_TONE(400));
    const from = streamMs();
    feed(SPEECH(3000));
    const to = streamMs();
    final("This is the quarterly review and we need to agree the scope today.", from, to, {
      detectedLanguage: "en", confidence: 0.95,
    });

    // Provider claims German, then Italian, during silence.
    feed(SILENCE(15000));
    for (const language of ["de", "it", "pl", "no", "es", "ru", "tr", "zh"]) {
      final("Etwas.", to + 2000, to + 2600, { detectedLanguage: language });
    }

    const runtime = provider.getMeetingStatus().languageRuntime;
    assert.ok(["en", "fr", "pt", null].includes(runtime.currentLanguage), `active=${runtime.currentLanguage}`);
    assert.ok(["en", "fr", "pt", null].includes(runtime.candidateLanguage), `candidate=${runtime.candidateLanguage}`);
    assert.deepEqual(runtime.supportedLanguages, ["en", "fr", "pt-BR"]);
  } finally { endMeeting(); }
});

test("TEST D/E/F — mixed technical vocabulary does not flip the language", () => {
  startMeeting();
  try {
    const sentences = [
      "On doit vérifier l'API Checkout avant le release de la semaine prochaine.",
      "Le payment gateway doit être configuré avec le bon merchant identifier.",
      "Nous allons merger la pull request après la review du business analyst.",
    ];
    for (const sentence of sentences) {
      feed(ROOM_TONE(300));
      const from = streamMs();
      feed(SPEECH(4000));
      const to = streamMs();
      assert.equal(final(sentence, from, to, { detectedLanguage: "fr", confidence: 0.92 }), true,
        `mixed technical French must survive: ${sentence}`);
    }
    assert.equal(provider.transcriptStore.finalSegments.length, 3);
  } finally { endMeeting(); }
});

test("TEST J — a manual language lock is never overridden by detection", () => {
  startMeeting();
  try {
    provider.meetingLanguageState.mode = "manual";
    provider.meetingLanguageState.selectedLanguage = "en";
    provider.meetingSession.language = "en";

    for (let i = 0; i < 6; i += 1) {
      feed(ROOM_TONE(300));
      const from = streamMs();
      feed(SPEECH(4000));
      const to = streamMs();
      final("Nous devons absolument valider la règle avant le déploiement de vendredi.", from, to, {
        detectedLanguage: "fr", confidence: 0.95,
      });
    }
    assert.equal(provider.meetingSession.detectedLanguage, "en", "manual lock must hold");
    assert.equal(provider.getMeetingStatus().languageMode, "manual");
  } finally {
    provider.meetingLanguageState.mode = "auto";
    provider.meetingLanguageState.selectedLanguage = null;
    endMeeting();
  }
});

// ===========================================================================
// §11 — VALID SHORT PHRASES
// ===========================================================================

test("valid short answers survive when the gate confirms speech", () => {
  startMeeting();
  try {
    const phrases = ["Yes.", "No.", "Okay.", "Why?", "Exactly.",
      "Oui.", "Non.", "D'accord.", "Pourquoi?",
      "Sim.", "Não.", "Certo.", "Por quê?"];
    let kept = 0;
    for (const phrase of phrases) {
      feed(ROOM_TONE(1500));
      const from = streamMs();
      feed(SPEECH(700));
      const to = streamMs();
      if (final(phrase, from, to, { confidence: 0.9 })) kept += 1;
    }
    assert.equal(kept, phrases.length, `only ${kept}/${phrases.length} short answers survived`);
  } finally { endMeeting(); }
});

// ===========================================================================
// §38 — LONG SPEECH
// ===========================================================================

function runContinuousSpeech(seconds) {
  startMeeting();
  const wordsPerSecond = 2.5;
  const total = Math.round(seconds * wordsPerSecond);
  const spoken = Array.from({ length: total }, (_, i) => `w${i}`);

  feed(ROOM_TONE(300));
  const from = streamMs();
  let cursor = 0;
  // The speaker never pauses; the provider emits growing hypotheses and only
  // occasionally endpoints.
  for (let index = 1; index <= total; index += 1) {
    feed(SPEECH(400));
    provider.streamingSttState.status = "live";
    provider.streamingSttState.lastPartial = spoken.slice(cursor, index).join(" ");
    provider.broadcastStreamingPartial("soniox");
    if (index % 60 === 0) {
      final(spoken.slice(cursor, index).join(" "), from, streamMs());
      cursor = index;
    }
  }
  if (cursor < total) final(spoken.slice(cursor).join(" "), from, streamMs());
  return { spoken, text: provider.transcriptStore.fullText() };
}

for (const [label, seconds] of [["TEST 1 — 30 seconds", 30], ["TEST 2 — 2 minutes", 120], ["TEST 3 — 5 minutes", 300]]) {
  test(`${label} of continuous speech loses no text`, () => {
    try {
      const { spoken, text } = runContinuousSpeech(seconds);
      const got = text.split(" ").filter(Boolean);
      assert.deepEqual(got, spoken, "the canonical transcript must equal exactly what was said");
      assert.equal(new Set(got).size, got.length, "no word may be duplicated");
    } finally { endMeeting(); }
  });
}

test("previously finalized text is never removed while a long turn continues", () => {
  startMeeting();
  try {
    feed(ROOM_TONE(300));
    const from = streamMs();
    feed(SPEECH(3000));
    assert.equal(final("First committed sentence about the merchant rule.", from, streamMs()), true);
    const anchor = provider.transcriptStore.finalSegments[0];

    // A long turn follows, with many hypotheses and several finals.
    for (let i = 0; i < 200; i += 1) {
      feed(SPEECH(400));
      provider.streamingSttState.status = "live";
      provider.streamingSttState.lastPartial = Array.from({ length: (i % 30) + 1 }, (_, k) => `x${i}_${k}`).join(" ");
      provider.broadcastStreamingPartial("soniox");
      if (i % 25 === 0) final(`chunk ${i} of the long turn`, from, streamMs());
      // The first sentence must be byte-identical at every single step.
      assert.equal(provider.transcriptStore.finalSegments[0].text, anchor.text);
      assert.equal(provider.transcriptStore.finalSegments[0].id, anchor.id);
    }
    assert.match(provider.meetingState.fullTranscriptText, /First committed sentence about the merchant rule\./);
  } finally { endMeeting(); }
});

// ===========================================================================
// §43 — RECONNECT
// ===========================================================================

test("closing the STT socket commits the provider's already-finalized buffer", () => {
  // The precise data-loss bug: connectStreamingProvider() and
  // finishStreamingState() used to overwrite sonioxFinalBuffer, so up to ~180
  // characters of ALREADY-FINALIZED speech died on every reconnect.
  startMeeting();
  try {
    feed(ROOM_TONE(300));
    feed(SPEECH(3000));
    provider.streamingSttState.provider = "soniox";
    provider.streamingSttState.status = "live";
    provider.streamingSttState.sonioxFinalBuffer = "words the provider had already finalized";
    provider.streamingSttState.sonioxFinalSpeakerGroups = [{
      rawSpeaker: null,
      text: "words the provider had already finalized",
      startMs: 0,
      endMs: provider.meetingVad.streamMs,
      confidence: 0.9,
    }];

    provider.closeStreamingSocket("reconnect");

    assert.match(provider.transcriptStore.fullText(), /words the provider had already finalized/);
    assert.equal(provider.streamingSttState.sonioxFinalBuffer, "");
  } finally { endMeeting(); }
});

test("a reconnect replay does not duplicate text and does not reset the timer", () => {
  startMeeting();
  try {
    feed(ROOM_TONE(300));
    const from = streamMs();
    feed(SPEECH(3000));
    const to = streamMs();
    final("We should ship the voucher change on Friday.", from, to);
    const elapsedBefore = provider.meetingClock.elapsedMs();
    const segmentsBefore = provider.transcriptStore.finalSegments.length;

    // Reconnect: new provider session, replays its last final.
    provider.streamingSttState.sessionId = provider.meetingSession.sessionId;
    provider.streamingSttState.reconnects += 1;
    final("We should ship the voucher change on Friday.", from, to);

    assert.equal(provider.transcriptStore.finalSegments.length, segmentsBefore, "replay must not duplicate");
    assert.ok(provider.meetingClock.elapsedMs() >= elapsedBefore, "the timer must not go backwards");
    assert.equal(provider.meetingClock.state, "running");
  } finally { endMeeting(); }
});

// ===========================================================================
// §44 — TIMER, through the real status payload
// ===========================================================================

test("the status payload's elapsed time tracks the meeting, not the STT stream", () => {
  startMeeting();
  try {
    // totalDurationSec — what the dashboard used to read — is 0 on the
    // streaming path. The meeting clock is not.
    provider.meetingClock.startedAtMs = Date.now() - 18 * 60 * 1000;
    const status = provider.getMeetingStatus();
    assert.equal(status.totalDurationSec, 0, "the old source really is always 0 here");
    assert.ok(status.elapsedSec >= 18 * 60 - 2, `elapsedSec=${status.elapsedSec}`);
    assert.equal(status.meetingClock.state, "running");

    // An STT restart must not touch it.
    provider.closeStreamingSocket("rollover");
    provider.streamingSttState.sessionId = 999;
    assert.ok(provider.getMeetingStatus().elapsedSec >= 18 * 60 - 2);
  } finally { endMeeting(); }
});

test("reset is the only thing that zeroes the meeting clock", () => {
  startMeeting();
  provider.meetingClock.startedAtMs = Date.now() - 5 * 60 * 1000;
  assert.ok(provider.meetingClock.elapsedSec() >= 299);
  provider.resetMeetingSession();
  assert.equal(provider.meetingClock.elapsedSec(), 0);
  assert.equal(provider.meetingClock.state, "idle");
});

// ===========================================================================
// §38 TEST 4/5 — long meeting stability
// ===========================================================================

test("a 30-minute meeting keeps state and memory bounded", () => {
  startMeeting();
  try {
    // 180 turns of ~10 s => 30 minutes.
    for (let turn = 0; turn < 180; turn += 1) {
      feed(ROOM_TONE(400));
      const from = streamMs();
      feed(SPEECH(6000));
      const to = streamMs();
      final(`Turn ${turn}: we reviewed the configuration and agreed the next step.`, from, to);
      feed(SILENCE(4000));
    }
    const status = provider.getMeetingStatus();
    assert.equal(provider.transcriptStore.finalSegments.length, 180, "every turn committed");
    // The wire payload is bounded even though the canonical store is not.
    assert.ok(status.speakerSegments.length <= 400);
    assert.match(provider.transcriptStore.fullText(), /Turn 0:/, "the first turn is still there");
    assert.match(provider.transcriptStore.fullText(), /Turn 179:/, "and so is the last");
    // VAD timeline stays bounded.
    assert.ok(status.transcription.vad.runs <= 20000);
    assert.ok(status.transcription.vad.gatedRatio > 0, "silence was gated away");
  } finally { endMeeting(); }
});

// ===========================================================================
// §34 — G2 GLASSES
// ===========================================================================

test("a partial never removes the last final line from the glasses", () => {
  startMeeting();
  try {
    feed(ROOM_TONE(300));
    const from = streamMs();
    feed(SPEECH(3000));
    final("The merchant rule is already configured.", from, streamMs());

    provider.streamingSttState.status = "live";
    for (const hypothesis of ["and after", "and after that we", "and after that we should check"]) {
      provider.streamingSttState.lastPartial = hypothesis;
      provider.broadcastStreamingPartial("soniox");
      const g2 = provider.getMeetingStatus().g2Transcript;
      // The committed sentence stays on the lens as the previous line while the
      // interim occupies the current line. It is never blanked by an interim.
      assert.match(
        `${g2.previousFinal} ${g2.currentFinal} ${g2.displayCurrent}`,
        /merchant rule is already configured|and after/,
      );
      assert.ok(g2.previousFinal || g2.currentFinal, "a final line must remain on the lens");
    }
    assert.match(provider.getMeetingStatus().g2Transcript.previousFinal, /merchant rule is already configured/);
  } finally { endMeeting(); }
});

// ===========================================================================
// §50 — CONSUMERS MUST NOT MUTATE THE CANONICAL TRANSCRIPT
// ===========================================================================

test("QA and Interview copilots cannot change the canonical transcript", () => {
  startMeeting();
  try {
    const said = [];
    for (let i = 0; i < 12; i += 1) {
      feed(ROOM_TONE(300));
      const from = streamMs();
      feed(SPEECH(3000));
      const text = i % 3 === 0
        ? `Can you confirm the voucher balance for case ${i}?`
        : `We agreed to update the specification for item ${i}.`;
      said.push(text);
      final(text, from, streamMs(), { confidence: 0.9 });
    }
    const canonical = provider.transcriptStore.finalSegments.map((segment) => segment.text);
    assert.deepEqual(canonical, said, "the transcript is exactly what was said");

    // The copilots are fire-and-forget consumers; let their queues drain.
    return new Promise((resolve) => setTimeout(() => {
      assert.deepEqual(
        provider.transcriptStore.finalSegments.map((segment) => segment.text),
        said,
        "no consumer may rewrite the canonical transcript",
      );
      endMeeting();
      resolve();
    }, 250));
  } catch (error) {
    endMeeting();
    throw error;
  }
});

test("the canonical transcript is never truncated even past the HUD window", () => {
  startMeeting();
  try {
    for (let i = 0; i < 400; i += 1) {
      feed(ROOM_TONE(200));
      const from = streamMs();
      feed(SPEECH(2000));
      final(`Sentence ${i} carrying enough words to push well past five thousand characters.`, from, streamMs());
      feed(SILENCE(3000));
    }
    const full = provider.meetingState.fullTranscriptText;
    assert.ok(full.length > 5000, `full transcript is ${full.length} chars`);
    assert.match(full, /Sentence 0 /, "the opening of a long meeting must survive");
    assert.match(full, /Sentence 399 /);
    // The HUD window is still bounded — but it is a VIEW, not the transcript.
    assert.ok(provider.meetingState.transcriptText.length <= 5000);
  } finally { endMeeting(); }
});

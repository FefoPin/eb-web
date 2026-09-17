"use strict";

// MEETING_STARTS_WITH_DEAD_AIR — 2026-09-09, EB-Web.
//
// The user recorded a meeting and the first 130 seconds were never transcribed.
// Reconstructed from the session journal it saved
// (20_Trabalho/Reunioes/2026-09-09-15-10-*.diagnostics.json):
//
//     0s   dial soniox
//    15s   connect timeout        -> soniox parked 30 s
//    15s   dial deepgram
//    34s   connect timeout        -> deepgram parked 30 s
//    34s   dial openai-realtime
//    47s   connect timeout        -> openai parked 30 s
//    47s   whole ladder failed    -> recovery scheduled in SIXTY SECONDS
//   112s   dial soniox again      -> timeout again
//   129s   deepgram               -> HTTP 402, no credit
//   130s   openai-realtime        -> connected in 1.3 s
//
// Two independent mistakes made that gap:
//
//   1. The recovery delay did not care whether anything was live. Sixty seconds
//      is the right patience for a shadow probe that might disturb a WORKING
//      stream; it is exactly wrong when the alternative is silence.
//   2. A connect timeout on the session's very first dial parked the provider
//      for 30 s. On a TLS-inspecting network the first handshake of a session is
//      simply slow — the very next dial connected in 1.3 s — so that evidence is
//      about the network, not the provider, and parking all three on it left the
//      retry with nothing to try.

const test = require("node:test");
const assert = require("node:assert/strict");

const provider = require("./g2_static_provider.js");
const { streamingRecoveryDelayMs, noteSttProviderFailure, sttCooldownRemainingMs, clearSttProviderCooldown, streamingSttStateForTests } = provider;

const TIMEOUT = "soniox connect timeout after 12000ms";
const NO_CREDIT = "Unexpected server response: 402";

function coldSession() {
  streamingSttStateForTests().everConnectedThisSession = false;
}
function warmSession() {
  streamingSttStateForTests().everConnectedThisSession = true;
}

// --- 1. the recovery delay --------------------------------------------------

test("MEETING_STARTS_WITH_DEAD_AIR: nothing live means retry in seconds, not a minute", () => {
  const first = streamingRecoveryDelayMs(true, 0);
  assert.ok(first <= 2000, `first dead-air retry waited ${first} ms; the user is talking into nothing`);
  assert.ok(first >= 500, "but not so fast that it spins");
});

test("a shadow probe over a working stream keeps its patience", () => {
  // There is a live provider; the next attempt only tries to UPGRADE it, and
  // can only disturb something that is already working.
  assert.equal(streamingRecoveryDelayMs(false, 0), 60000);
});

test("dead-air retries back off, and settle at the patient cadence", () => {
  const delays = [0, 1, 2, 3, 4, 5, 6, 7, 8].map((attempt) => streamingRecoveryDelayMs(true, attempt));
  for (let index = 1; index < delays.length; index += 1) {
    assert.ok(delays[index] >= delays[index - 1], `attempt ${index} waited less than attempt ${index - 1}`);
  }
  assert.ok(delays.at(-1) <= 60000, "a provider down all meeting must not be probed faster than once a minute");
  assert.ok(delays[0] < delays.at(-1), "the backoff must actually grow");
});

test("an explicit delay is honoured, but never rounded up past what was asked", () => {
  // `all-providers-cooling` computes the soonest cooldown expiry and asks for
  // exactly that. The old 5 s floor could push a dead stream out past it.
  assert.equal(streamingRecoveryDelayMs(true, 0, 1200), 1500, "the dead-air floor still applies");
  assert.equal(streamingRecoveryDelayMs(true, 0, 31000), 31000, "a longer explicit wait is respected");
  assert.equal(streamingRecoveryDelayMs(false, 0, 1200), 5000, "with a live stream the old floor stands");
});

// --- 2. the cold-start cooldown --------------------------------------------

test("MEETING_STARTS_WITH_DEAD_AIR: a cold-start connect timeout parks the provider briefly", () => {
  clearSttProviderCooldown("soniox");
  coldSession();
  const cooldown = noteSttProviderFailure("soniox", TIMEOUT);
  assert.ok(cooldown <= 2000, `a cold-network timeout parked soniox for ${cooldown} ms`);
  assert.ok(sttCooldownRemainingMs("soniox") <= 2000);
  clearSttProviderCooldown("soniox");
});

test("once a provider has connected, a timeout means what it always meant", () => {
  clearSttProviderCooldown("soniox");
  warmSession();
  const cooldown = noteSttProviderFailure("soniox", TIMEOUT);
  assert.ok(cooldown >= 20000, `a timeout on a proven path only parked soniox for ${cooldown} ms`);
  clearSttProviderCooldown("soniox");
  coldSession();
});

test("no credit is never leniently treated, cold or warm", () => {
  // 402 is a fact about the account, not about the network. It must keep its
  // long cooldown or the ladder pays a dead connect on every recovery.
  for (const cold of [true, false]) {
    clearSttProviderCooldown("deepgram");
    if (cold) coldSession(); else warmSession();
    const cooldown = noteSttProviderFailure("deepgram", NO_CREDIT);
    assert.ok(cooldown >= 600000, `402 only parked deepgram for ${cooldown} ms (cold=${cold})`);
  }
  clearSttProviderCooldown("deepgram");
  coldSession();
});

// --- 3. the timeline that motivated all of it -------------------------------

test("MEETING_STARTS_WITH_DEAD_AIR: the replayed timeline recovers in seconds, not minutes", () => {
  for (const name of ["soniox", "deepgram", "openai-realtime"]) clearSttProviderCooldown(name);
  coldSession();

  // The three serial connect timeouts the journal recorded.
  const parked = ["soniox", "deepgram", "openai-realtime"].map((name) => noteSttProviderFailure(name, TIMEOUT));
  for (const cooldown of parked) {
    assert.ok(cooldown <= 2000, "a cold ladder must not park itself out of its own retry");
  }

  // The ladder then schedules recovery with nothing live.
  const wait = streamingRecoveryDelayMs(true, 0);
  const worstCase = Math.max(...parked, wait);
  assert.ok(
    worstCase <= 3000,
    `the retry could not start for ${worstCase} ms; the meeting recorded that long in silence`,
  );

  for (const name of ["soniox", "deepgram", "openai-realtime"]) clearSttProviderCooldown(name);
});

// --- 4. saying it out loud --------------------------------------------------
//
// Fixing the pacing shortens the gap; it cannot abolish it. The second half of
// this bug is that the cockpit never admitted the gap existed. For 130 seconds
// the diagnostic dock read "Ao vivo, aguardando fala..." next to a pulsing
// green dot while the user talked. Every branch of the old STT health machine
// needed prior output to fire, so a ladder that never connected scored clean.

const { computeMeetingHealth, meetingSession } = provider;

// 200 ms of a loud, amplitude-modulated tone: enough energy for the voice gate
// to open, which is the only definition of "someone is talking" this system has.
function speechBlock(amp = 9000) {
  const samples = 3200;
  const buffer = Buffer.alloc(samples * 2);
  for (let i = 0; i < samples; i += 1) {
    const envelope = 0.6 + 0.4 * Math.sin((2 * Math.PI * 3 * i) / 16000);
    buffer.writeInt16LE(Math.round(amp * Math.sin((2 * Math.PI * 180 * i) / 16000) * envelope), i * 2);
  }
  return buffer;
}

// A meeting that has been recording for `ms` with a HEALTHY audio path. Real
// PCM goes in, because capture/PCM health outranks the STT verdict and a test
// that skipped the audio would be asserting against "capture: starting".
function recordingFor(ms, overrides = {}) {
  meetingSession.recording = true;
  meetingSession.startedAt = new Date(Date.now() - ms).toISOString();
  meetingSession.firstSpeechAt = null;
  meetingSession.lastSpeechAt = null;
  meetingSession.lastSttAt = null;
  meetingSession.lastSttError = null;
  streamingSttStateForTests().lastTranscriptAt = null;
  streamingSttStateForTests().lastPartialAt = null;
  for (let i = 0; i < 12; i += 1) {
    provider.rememberPcmChunk(speechBlock(), "pc_mic_plus_system_loopback", { sampleRate: 16000 });
  }
  // Only the clock is faked: the speech above really happened, `ms` ago.
  meetingSession.firstSpeechAt = Date.now() - ms;
  meetingSession.lastSpeechAt = Date.now();
  Object.assign(meetingSession, overrides);
}
function stopRecording() {
  meetingSession.recording = false;
  meetingSession.firstSpeechAt = null;
  meetingSession.lastSpeechAt = null;
  meetingSession.lastSttAt = null;
  meetingSession.lastSttError = null;
  streamingSttStateForTests().lastTranscriptAt = null;
  streamingSttStateForTests().lastPartialAt = null;
}

// This one runs FIRST on purpose: it needs a meeting whose audio never
// arrived, and every later test feeds real PCM into the shared module state.
test("a broken microphone is not reported as a broken transcriber", () => {
  // capture/PCM own the message when the audio path itself is down. Naming STT
  // there sends the user to fix the wrong layer — the mistake that cost three
  // rounds on EB-Display before "waiting for the glasses microphone" was split
  // into three distinct messages.
  //
  // No PCM is fed here on purpose: this is a meeting whose audio never arrived.
  meetingSession.recording = true;
  meetingSession.startedAt = new Date(Date.now() - 45000).toISOString();
  meetingSession.firstSpeechAt = Date.now() - 45000;
  meetingSession.lastSpeechAt = Date.now();
  meetingSession.lastSttAt = null;
  meetingSession.lastSttError = null;
  streamingSttStateForTests().lastTranscriptAt = null;
  streamingSttStateForTests().lastPartialAt = null;

  const health = computeMeetingHealth();
  assert.ok(
    health.capture === "starting" || health.capture === "reconnecting" || health.pcm === "stalled",
    `expected a broken audio path, got capture=${health.capture} pcm=${health.pcm}`,
  );
  assert.equal(health.stt, "dead_air", "the sub-state still records what is true");
  assert.ok(!/GRAVANDO SEM TRANSCREVER/.test(health.message), `audio was down; STT was not the story, but the dock said: ${health.message}`);
  assert.equal(health.deadAirReason, null, "no STT cause may be invented while the audio path is down");
  stopRecording();
});

test("MEETING_STARTS_WITH_DEAD_AIR: speaking into a recorder that transcribes nothing is reported", () => {
  recordingFor(45000);
  const health = computeMeetingHealth();
  assert.equal(health.stt, "dead_air");
  assert.equal(health.overall, "error", "a green dot over lost speech is the bug, not the display of it");
  assert.match(health.message, /GRAVANDO SEM TRANSCREVER/);
  assert.ok(health.deadAirReason, "the alert must carry a cause the user can act on");
  stopRecording();
});

test("the first seconds of a meeting are not an alarm", () => {
  // A healthy dial connected in 1.3 s on the day this broke. Nobody should see
  // a red banner while a normal connect is in flight.
  recordingFor(4000);
  assert.notEqual(computeMeetingHealth().stt, "dead_air");
  stopRecording();
});

test("silence is not dead air", () => {
  // No speech observed at all: the room is quiet, the transcriber is idle, and
  // there is nothing wrong. Only speech that went unanswered counts.
  meetingSession.recording = true;
  meetingSession.startedAt = new Date(Date.now() - 600000).toISOString();
  meetingSession.firstSpeechAt = null;
  meetingSession.lastSttAt = null;
  meetingSession.lastSttError = null;
  assert.notEqual(computeMeetingHealth().stt, "dead_air");
  stopRecording();
});

test("dead air outranks the generic STT error, because it names what was lost", () => {
  recordingFor(45000, { lastSttError: "soniox: connect timeout after 12000ms" });
  const health = computeMeetingHealth();
  assert.equal(health.stt, "dead_air", "'error' alone does not tell the user their words are gone");
  stopRecording();
});

test("once one word has been transcribed, dead air is over", () => {
  recordingFor(45000);
  streamingSttStateForTests().lastTranscriptAt = new Date().toISOString();
  assert.notEqual(computeMeetingHealth().stt, "dead_air");
  streamingSttStateForTests().lastTranscriptAt = null;
  stopRecording();
});

test("a parked provider explains itself by name and cause", () => {
  clearSttProviderCooldown("deepgram");
  warmSession();
  noteSttProviderFailure("deepgram", NO_CREDIT);
  recordingFor(45000);
  const health = computeMeetingHealth();
  assert.match(health.deadAirReason, /deepgram/);
  stopRecording();
  clearSttProviderCooldown("deepgram");
  coldSession();
});

// --- 5. the link, with real audio -------------------------------------------
//
// The two halves above can both be right while the meeting still lies, if the
// thing that notices speech never tells the thing that reports health. That
// link is one branch inside the VAD path, so it is worth proving with PCM
// rather than by setting the flag the branch is supposed to set.

test("MEETING_STARTS_WITH_DEAD_AIR: speech through the real VAD reaches the health machine", () => {
  const { rememberPcmChunk } = provider;
  meetingSession.recording = true;
  meetingSession.firstSpeechAt = null;
  meetingSession.lastSttAt = null;
  meetingSession.lastSttError = null;

  // 200 ms blocks of a loud, amplitude-modulated tone: enough energy for the
  // voice gate to open, which is the only definition of "someone is talking"
  // this system has.
  const block = (amp) => {
    const samples = 3200;
    const buffer = Buffer.alloc(samples * 2);
    for (let i = 0; i < samples; i += 1) {
      const envelope = 0.6 + 0.4 * Math.sin((2 * Math.PI * 3 * i) / 16000);
      buffer.writeInt16LE(Math.round(amp * Math.sin((2 * Math.PI * 180 * i) / 16000) * envelope), i * 2);
    }
    return buffer;
  };
  for (let i = 0; i < 15; i += 1) {
    rememberPcmChunk(block(9000), "pc_mic_plus_system_loopback", { sampleRate: 16000 });
  }

  assert.ok(meetingSession.firstSpeechAt, "the VAD heard speech and nothing recorded that it had");

  // Age it past the alert window; the clock is the only thing being faked.
  meetingSession.firstSpeechAt = Date.now() - 30000;
  const health = computeMeetingHealth();
  assert.equal(health.stt, "dead_air");
  assert.match(health.message, /30s/, "the alert must say how much speech went unrecorded");
  stopRecording();
});

// --- 6. what the external review caught -------------------------------------
//
// Three of these were live defects in the fix above, found by review rather
// than by the suite, so each keeps a test.

test("a silent chunk, a failed transcription or a voice Search must not disarm the alarm", () => {
  // `meetingSession.lastSttAt` is stamped in all three of those places as well
  // as on real output. Reading it as "something was transcribed" would have
  // made this whole alert inert exactly when it was needed.
  recordingFor(45000, { lastSttAt: new Date().toISOString() });
  streamingSttStateForTests().lastTranscriptAt = null;
  streamingSttStateForTests().lastPartialAt = null;
  assert.equal(computeMeetingHealth().stt, "dead_air");
  stopRecording();
});

test("one real word — even a partial — ends the alarm", () => {
  recordingFor(45000);
  streamingSttStateForTests().lastPartialAt = new Date().toISOString();
  assert.notEqual(computeMeetingHealth().stt, "dead_air");
  streamingSttStateForTests().lastPartialAt = null;
  stopRecording();
});

test("a cough at 0:05 does not accuse the system for the rest of the meeting", () => {
  recordingFor(600000);
  meetingSession.lastSpeechAt = Date.now() - 590000; // silence ever since
  assert.notEqual(computeMeetingHealth().stt, "dead_air", "the alarm is about speech happening now");
  stopRecording();
});


test("connected-and-silent is named differently from not-connected", () => {
  // Different failure, different remedy. If the socket is up and audio reached
  // it, the thing to check is what the microphone is actually picking up — so
  // "nenhum provedor conectado" here would send the user to inspect the one
  // component that is demonstrably fine.
  recordingFor(45000);
  const state = streamingSttStateForTests();
  const savedStatus = state.status;
  const savedProvider = state.provider;
  const savedBytes = state.speechBytesSent;

  state.status = "live";
  state.provider = "soniox";
  state.speechBytesSent = 64000;
  assert.match(computeMeetingHealth().deadAirReason, /soniox conectado, recebeu áudio/);

  state.speechBytesSent = 0;
  assert.match(computeMeetingHealth().deadAirReason, /nenhuma fala foi enviada/);

  state.status = savedStatus;
  state.provider = savedProvider;
  state.speechBytesSent = savedBytes;
  stopRecording();
});

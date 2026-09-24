/**
 * EB-Web Meetings — STT ladder recovery regression suite.
 *
 * Every test here reproduces a failure that was MEASURED in a real meeting, and
 * names the production journal it came from. They are written so that a future
 * reader can tell what the system used to do wrong without reading this file's
 * history.
 *
 * The corpus these came from: 20_Trabalho/Reunioes/<slug>.diagnostics.json
 */

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

// The SESSION_HAS_A_CEILING tests end a meeting for real, and the stop path
// appends a row to the vault's _sessions.json. This suite already refuses to
// depend on the developer's real accounts (synthetic keys below); it must not
// depend on — or write into — their real vault either. See the note in
// meeting_abandon_watchdog.test.js: the checkout IS the vault, so without this
// override a local `npm test` files empty meetings into the user's history.
const TEST_VAULT = fs.mkdtempSync(path.join(os.tmpdir(), "even-ladder-vault-"));
process.env.G2_KNOWLEDGE_VAULT = TEST_VAULT;
process.on("exit", () => {
  try { fs.rmSync(TEST_VAULT, { recursive: true, force: true }); } catch {}
});

process.env.G2_STREAMING_STT = process.env.G2_STREAMING_STT || "1";
process.env.G2_MEETING_SPAWN_CAPTURE = "0";
// The ladder's availability premise must not depend on the developer's real
// accounts. Timers are cleared in every test before any connection is opened.
process.env.SONIOX_API_KEY = "synthetic-soniox-test-key";
process.env.DEEPGRAM_API_KEY = "synthetic-deepgram-test-key";
process.env.OPENAI_API_KEY = "synthetic-openai-test-key";
process.env.G2_STREAMING_STT_PROVIDERS = "soniox,deepgram,openai-realtime";

const provider = require("./g2_static_provider.js");
const journal = require("./stt_session_journal.js");

const state = provider.streamingSttStateForTests();

function recordingMeeting({ startedMsAgo = 60_000 } = {}) {
  provider.meetingSession.recording = true;
  provider.meetingSession.startedAt = new Date(Date.now() - startedMsAgo).toISOString();
  provider.meetingSession.sessionId = 999;
  provider.meetingSession.firstSpeechAt = null;
  provider.meetingSession.lastSpeechAt = null;
}

function quiesce() {
  provider.clearStreamingSttRecovery();
  provider.meetingSession.recording = false;
  provider.meetingSession.startedAt = null;
  provider.meetingSession.firstSpeechAt = null;
  provider.meetingSession.lastSpeechAt = null;
  state.status = "idle";
  state.recoveryAttempts = 0;
}

// ---------------------------------------------------------------------------
// RC-2 — a permanent billing failure must be recognised as one.
//
// OpenAI Realtime accepts the WebSocket, is adopted as the live provider, and
// only then says it cannot bill. That sentence used to match no pattern, so it
// classified as `unknown` (30 s) and, once the socket closed behind it, as
// `network_drop` (20 s). A dead account was therefore re-dialled all meeting:
// 2026-09-11-11-31 shows openai-realtime attempts 555, connects 544, finals 70.
// ---------------------------------------------------------------------------
test("NO_CREDIT_CLASSIFICATION: every provider's wording for 'you have not paid' is recognised", () => {
  const wordings = [
    // Deepgram, verbatim from 2026-09-14-09-55 and a dozen other journals.
    "Unexpected server response: 402",
    // OpenAI Realtime, verbatim from 2026-09-14-11-31.
    "You have no credits remaining. Add credits to continue using the API at https://platform.openai.com/settings/organization/billing/.",
    "insufficient_quota",
    "billing_hard_limit_reached",
    "Your credit balance is too low to access this model",
    "You exceeded your current quota",
  ];
  for (const message of wordings) {
    assert.equal(
      journal.classifyProviderFailure(message),
      "provider_no_credit",
      `should be a billing fault, not a transient one: ${message}`,
    );
    assert.equal(journal.isPermanentFailure(message), true, `should be permanent: ${message}`);
  }
});

test("NO_CREDIT_CLASSIFICATION: a real network drop is still a network drop", () => {
  // The widened pattern must not swallow the transient causes it sits next to —
  // otherwise a Wi-Fi blip would park a healthy provider for thirty minutes.
  assert.equal(journal.classifyProviderFailure("closed 1006"), "network_drop");
  assert.equal(journal.classifyProviderFailure("soniox connect timeout after 12000ms"), "connect_timeout");
  assert.equal(journal.classifyProviderFailure("Unexpected server response: 429"), "provider_rate_limited");
  assert.equal(journal.classifyProviderFailure("Unexpected server response: 401"), "provider_bad_key");
  assert.equal(journal.isPermanentFailure("closed 1006"), false);
});

// ---------------------------------------------------------------------------
// RC-1 — dead air must always outrank a speculative upgrade probe.
//
// Adopting a non-preferred provider arms a 60 s (then 120 s) probe to climb back
// to Soniox. When that provider then died seconds later, the close handler asked
// for the 1.5 s dead-air retry and was turned away because a timer already
// existed. Measured on 2026-09-14-11-31: two windows of 118.4 s and 115.3 s, or
// 13.7% of a 29-minute meeting spent with nothing connected at all.
// ---------------------------------------------------------------------------
test("PREEMPTIBLE_RECOVERY: a dead-air retry replaces an armed upgrade probe", () => {
  try {
    recordingMeeting();
    state.status = "live";
    state.recoveryAttempts = 0;

    // A non-preferred provider was adopted: arm the slow upgrade probe.
    assert.equal(provider.scheduleStreamingSttRecovery("openai-realtime-temporary-fallback"), true);
    const armedFor = state.recoveryDueAt - Date.now();
    assert.ok(armedFor > 50_000, `upgrade probe should be patient, was ${armedFor}ms`);

    // That provider now dies. Nothing is transcribing.
    state.status = "error";
    assert.equal(
      provider.scheduleStreamingSttRecovery("openai-realtime-closed"),
      true,
      "the close handler's request must NOT be dropped because a timer exists",
    );
    const nowDueIn = state.recoveryDueAt - Date.now();
    assert.ok(
      nowDueIn < 5_000,
      `dead air must be retried in seconds, not minutes — was ${nowDueIn}ms`,
    );
  } finally {
    quiesce();
  }
});

test("PREEMPTIBLE_RECOVERY: a working stream is never probed harder than its schedule", () => {
  try {
    recordingMeeting();
    state.status = "error";
    state.recoveryAttempts = 0;
    assert.equal(provider.scheduleStreamingSttRecovery("dead-air"), true);
    const firstDueAt = state.recoveryDueAt;

    // A stream comes up. A later request that wants to wait LONGER must not be
    // allowed to push the pending attempt out, and must not re-arm anything.
    state.status = "live";
    assert.equal(
      provider.scheduleStreamingSttRecovery("soniox-temporary-fallback"),
      false,
      "a patient request must not replace a more urgent armed one",
    );
    assert.equal(state.recoveryDueAt, firstDueAt, "the armed deadline must be untouched");
  } finally {
    quiesce();
  }
});

test("PREEMPTIBLE_RECOVERY: nothing is scheduled when no meeting is recording", () => {
  quiesce();
  assert.equal(provider.scheduleStreamingSttRecovery("whatever"), false);
  assert.equal(state.recoveryTimer, null);
});

// ---------------------------------------------------------------------------
// RC-3 — never demote to nowhere.
//
// 2026-09-14-11-31: Soniox had been live for 859 s and had produced 318 finals.
// The stall watchdog fired; Soniox was closed AND parked behind a cooldown that
// doubles per strike; the ladder then walked into Deepgram (402) and OpenAI (no
// credit) and the meeting lost 115 seconds. Then it did it again.
// ---------------------------------------------------------------------------
test("NEVER_DEMOTE_TO_NOWHERE: the sole working provider is not parked by a stall", () => {
  try {
    recordingMeeting();
    // Park every alternative, the way two dead accounts do in production.
    provider.noteSttProviderFailure("deepgram", "Unexpected server response: 402");
    provider.noteSttProviderFailure("openai-realtime", "You have no credits remaining.");
    assert.equal(
      provider.hasAlternativeStreamingProvider("soniox"),
      false,
      "test premise: nothing below soniox should be reachable",
    );

    state.status = "live";
    state.provider = "soniox";
    provider.demoteStreamingSttToFallback("soniox sem texto novo por 42s de fala; usando fallback chunked");

    assert.equal(
      provider.sttCooldownRemainingMs("soniox"),
      0,
      "the only provider that works must stay dialable after a stall",
    );
    assert.equal(state.status, "fallback", "the chunked fallback still takes over — that half is useful");
  } finally {
    provider.noteSttProviderFailure("deepgram", "closed 1006", Date.now() - 10 * 60_000);
    provider.noteSttProviderFailure("openai-realtime", "closed 1006", Date.now() - 10 * 60_000);
    quiesce();
  }
});

test("NEVER_DEMOTE_TO_NOWHERE: a stall IS still punished when a real alternative exists", () => {
  try {
    recordingMeeting();
    // Deepgram reachable: demoting soniox is a genuine choice, so it must cost.
    assert.equal(provider.hasAlternativeStreamingProvider("soniox"), true);

    state.status = "live";
    state.provider = "soniox";
    provider.demoteStreamingSttToFallback("soniox sem texto novo por 42s de fala; usando fallback chunked");

    assert.ok(
      provider.sttCooldownRemainingMs("soniox") > 0,
      "with somewhere better to go, a stalling provider should still be parked",
    );
  } finally {
    provider.noteSttProviderFailure("soniox", "closed 1006", Date.now() - 10 * 60_000);
    quiesce();
  }
});

// ---------------------------------------------------------------------------
// RC-5 — a meeting must end even when the microphone never stops.
//
// The original guard measured absence of FRAMES. On EB-Web the source is
// pc_mic_plus_system_loopback, which delivers frames whether or not a human is
// present, so it could only ever detect a dead capture. 2026-09-11-11-31 ran
// 70 h 23 m and delivered 3 971 984 packets. That stuck `recording` flag also
// made the launcher refuse every code-stale restart for three days.
// ---------------------------------------------------------------------------
test("SESSION_HAS_A_CEILING: a meeting nobody ended is finalised despite live audio", async () => {
  try {
    recordingMeeting({ startedMsAgo: 13 * 3600_000 });
    provider.setLastAudioChunkAtForTests(Date.now() - 20_000); // frames still flowing
    await provider.meetingWatchdogTick();
    assert.equal(
      provider.meetingSession.recording,
      false,
      "a 13-hour session must be closed even while audio flows",
    );
  } finally {
    provider.setLastAudioChunkAtForTests(null);
    quiesce();
  }
});

test("SESSION_HAS_A_CEILING: an empty room is finalised once speech stops", async () => {
  try {
    recordingMeeting({ startedMsAgo: 2 * 3600_000 });
    provider.setLastAudioChunkAtForTests(Date.now() - 20_000);
    // Somebody spoke early on, then the room emptied.
    provider.meetingSession.firstSpeechAt = Date.now() - 2 * 3600_000;
    provider.meetingSession.lastSpeechAt = Date.now() - 50 * 60_000;
    await provider.meetingWatchdogTick();
    assert.equal(provider.meetingSession.recording, false, "50 minutes without a word is an empty room");
  } finally {
    provider.setLastAudioChunkAtForTests(null);
    quiesce();
  }
});

test("SESSION_HAS_A_CEILING: a long meeting people are still speaking in is left alone", async () => {
  try {
    recordingMeeting({ startedMsAgo: 5 * 3600_000 }); // the vault's longest real session is 5h16m
    provider.setLastAudioChunkAtForTests(Date.now() - 20_000);
    provider.meetingSession.firstSpeechAt = Date.now() - 5 * 3600_000;
    provider.meetingSession.lastSpeechAt = Date.now() - 30_000;
    await provider.meetingWatchdogTick();
    assert.equal(
      provider.meetingSession.recording,
      true,
      "a genuinely long meeting with recent speech must never be culled",
    );
  } finally {
    provider.setLastAudioChunkAtForTests(null);
    quiesce();
  }
});

test("SESSION_HAS_A_CEILING: a quiet meeting where nobody has spoken yet is left alone", async () => {
  try {
    recordingMeeting({ startedMsAgo: 4 * 3600_000 });
    provider.setLastAudioChunkAtForTests(Date.now() - 20_000);
    // firstSpeechAt stays null: the silence rule has no baseline and must not guess.
    await provider.meetingWatchdogTick();
    assert.equal(provider.meetingSession.recording, true);
  } finally {
    provider.setLastAudioChunkAtForTests(null);
    quiesce();
  }
});

// ---------------------------------------------------------------------------
// The diagnostics sidecar must describe a FINISHED session.
//
// `end()` was written the day the journal was and never called, so every
// .diagnostics.json in the vault carries "endedAt": null and measures elapsed as
// "now minus begin" at report time. That is how one meeting reported 70:23:17.
// ---------------------------------------------------------------------------
test("DIAGNOSTICS_CLOSE_THE_SESSION: elapsed freezes when the meeting ends", () => {
  const j = new journal.SttSessionJournal({ maxEvents: 50 });
  const t0 = 1_000_000;
  j.begin({ sessionId: 1, title: "t", providerOrder: ["soniox"], now: t0 });
  j.record("provider_connected", { provider: "soniox", model: "stt-rt-v5", now: t0 + 1_000 });
  j.countFinal("soniox");
  j.end(t0 + 600_000); // a ten-minute meeting

  // Report built much later, as the real export does.
  const snap = j.snapshot(t0 + 99_000_000);
  assert.equal(snap.endedAt !== null, true, "endedAt must be stamped");
  assert.equal(snap.elapsedMs, 600_000, "elapsed must be the meeting, not the wall clock since");

  const report = j.buildReport({ now: t0 + 99_000_000 });
  assert.equal(report.session.elapsedMs, 600_000);
  assert.ok(report.coveragePct <= 100, `coverage must stay sane, got ${report.coveragePct}`);
});

test("DIAGNOSTICS_CLOSE_THE_SESSION: productivePct separates connected from working", () => {
  const j = new journal.SttSessionJournal({ maxEvents: 50 });
  const t0 = 1_000_000;
  j.begin({ sessionId: 2, title: "t", providerOrder: ["soniox", "openai-realtime"], now: t0 });
  // A credit-dead provider holds the socket for half the meeting and says nothing.
  j.record("provider_connected", { provider: "openai-realtime", model: "gpt-realtime-whisper", now: t0 });
  j.record("provider_closed", { provider: "openai-realtime", message: "closed 1006", now: t0 + 300_000 });
  // The working one transcribes the other half.
  j.record("provider_connected", { provider: "soniox", model: "stt-rt-v5", now: t0 + 300_000 });
  j.countFinal("soniox");
  j.end(t0 + 600_000);

  const report = j.buildReport({ now: t0 + 600_000 });
  assert.ok(report.coveragePct > 90, `connected time should still read high, got ${report.coveragePct}`);
  assert.ok(
    report.productivePct < 60,
    `time on a provider that produced nothing must not count as working, got ${report.productivePct}`,
  );
});

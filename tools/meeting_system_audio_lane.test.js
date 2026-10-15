/**
 * EB-Web Meetings — system-audio (loopback) lane regression suite.
 *
 * 2026-09-28 15:37 (2 h 27 m, Teams) and 2026-09-29 09:50 (Gecko daily): the
 * user's own voice was transcribed, the remote participants were not. The
 * capture log shows why: a Bluetooth headset switched to Hands-Free, the
 * restarted capture never opened the endpoint Teams now played into, and the
 * loopback lane delivered no blocks (`loop_blocks=0`) for the rest of the
 * meeting. Upstream of that, the provider saw only faint mic noise, every STT
 * provider "stalled", and the watchdog walked Soniox <-> Deepgram 44 times.
 *
 * The capture fix lives in meeting_audio_capture.py (see its Python tests,
 * driven below). This suite pins the provider's half: the lost lane must be
 * visible, and it must not be blamed on the STT provider.
 */

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawnSync } = require("node:child_process");

// The checkout IS the vault; never let a test write into it.
const TEST_VAULT = fs.mkdtempSync(path.join(os.tmpdir(), "even-sysaudio-vault-"));
process.env.G2_KNOWLEDGE_VAULT = TEST_VAULT;
process.on("exit", () => {
  try { fs.rmSync(TEST_VAULT, { recursive: true, force: true }); } catch {}
});

process.env.G2_STREAMING_STT = process.env.G2_STREAMING_STT || "1";
process.env.G2_MEETING_SPAWN_CAPTURE = "0";
process.env.SONIOX_API_KEY = "synthetic-soniox-test-key";
process.env.DEEPGRAM_API_KEY = "synthetic-deepgram-test-key";
process.env.OPENAI_API_KEY = "synthetic-openai-test-key";
process.env.G2_STREAMING_STT_PROVIDERS = "soniox,deepgram,openai-realtime";

const provider = require("./g2_static_provider.js");

const state = provider.streamingSttStateForTests();
const pc = provider.audioSourceStats.pc_mic_plus_system_loopback;

function recording() {
  provider.meetingSession.recording = true;
  provider.meetingSession.startedAt = new Date(Date.now() - 600_000).toISOString();
  provider.meetingSession.sessionId = 4242;
}

function quiesce() {
  provider.clearStreamingSttRecovery();
  provider.meetingSession.recording = false;
  provider.handlePcAudioState({ recording: false });
  state.status = "idle";
  state.recoveryAttempts = 0;
  provider.noteSttProviderFailure("soniox", "closed 1006", Date.now() - 10 * 60_000);
}

const TELEMETRY = {
  recording: true, micPeak: 0.03, loopPeak: 0, loopBlocksMixed: 74,
  loopEndpoints: ["Speakers (Realtek(R) Audio)", "LG HDR 4K (HD Audio Driver for Display Audio)"],
};

test("SYSTEM_AUDIO_LOST: a lane that delivered and then went quiet is reported lost", () => {
  const fakeCapture = {};
  try {
    recording();
    provider.audioCaptureSocketsForTests().add(fakeCapture);
    provider.handlePcAudioState({ ...TELEMETRY, loopPeak: 0.3, loopMsSinceBlock: 40 });
    assert.equal(pc.loopLost, false);
    provider.handlePcAudioState({ ...TELEMETRY, loopMsSinceBlock: 20_000 });
    assert.equal(pc.loopLost, true);
    pc.lastPacketAt = Date.now(); // mic PCM keeps flowing, as it did on 2026-09-28
    const health = provider.computeMeetingHealth();
    assert.equal(health.loopback, "lost");
    assert.match(health.message, /Áudio do sistema .* sem sinal há 20s/);
    assert.deepEqual(health.loopEndpoints, TELEMETRY.loopEndpoints);
  } finally {
    provider.audioCaptureSocketsForTests().delete(fakeCapture);
    quiesce();
  }
});

test("SYSTEM_AUDIO_LOST: an in-person meeting that never had system audio is never 'lost'", () => {
  try {
    recording();
    // The capture reports silence since its own start and no block ever.
    provider.handlePcAudioState({ ...TELEMETRY, loopHasBlocks: false, loopMsSinceBlock: 4_000 });
    provider.handlePcAudioState({ ...TELEMETRY, loopHasBlocks: false, loopMsSinceBlock: 600_000 });
    assert.equal(pc.loopLost, false);
    assert.notEqual(provider.computeMeetingHealth().loopback, "lost");
  } finally { quiesce(); }
});

test("SYSTEM_AUDIO_LOST: a capture restart that never gets a block is still recognised (2026-09-28 14:00)", () => {
  try {
    recording();
    // Before the headset switch: the lane is delivering.
    provider.handlePcAudioState({ ...TELEMETRY, loopHasBlocks: true, loopPeak: 0.23, loopMsSinceBlock: 30 });
    // The supervisor restarted the capture; the new process has no block yet.
    provider.handlePcAudioState({ ...TELEMETRY, loopHasBlocks: false, loopMsSinceBlock: 3_000 });
    assert.equal(pc.loopLost, false, "a few seconds after a restart is not yet a loss");
    provider.handlePcAudioState({ ...TELEMETRY, loopHasBlocks: false, loopMsSinceBlock: 16_000 });
    assert.equal(pc.loopLost, true);
  } finally { quiesce(); }
});

test("SYSTEM_AUDIO_LOST: the lane coming back clears the alert", () => {
  try {
    recording();
    provider.handlePcAudioState({ ...TELEMETRY, loopMsSinceBlock: 10 });
    provider.handlePcAudioState({ ...TELEMETRY, loopMsSinceBlock: 30_000 });
    assert.equal(pc.loopLost, true);
    provider.handlePcAudioState({ ...TELEMETRY, loopPeak: 0.2, loopMsSinceBlock: 20 });
    assert.equal(pc.loopLost, false);
  } finally { quiesce(); }
});

test("SYSTEM_AUDIO_LOST: a stall while the lane is lost does not park the provider", () => {
  try {
    recording();
    assert.equal(provider.hasAlternativeStreamingProvider("soniox"), true, "premise: deepgram is reachable");
    provider.handlePcAudioState({ ...TELEMETRY, loopMsSinceBlock: 10 });
    provider.handlePcAudioState({ ...TELEMETRY, loopMsSinceBlock: 25_000 });
    state.status = "live";
    state.provider = "soniox";
    provider.demoteStreamingSttToFallback("soniox sem texto novo por 92s de fala; usando fallback chunked");
    assert.equal(provider.sttCooldownRemainingMs("soniox"), 0,
      "the provider did not fail — the remote audio stopped reaching it; it must stay dialable");
  } finally { quiesce(); }
});

test("SYSTEM_AUDIO_LOST: with the lane healthy, a genuine stall is still punished", () => {
  try {
    recording();
    provider.handlePcAudioState({ ...TELEMETRY, loopPeak: 0.3, loopMsSinceBlock: 30 });
    state.status = "live";
    state.provider = "soniox";
    provider.demoteStreamingSttToFallback("soniox sem texto novo por 92s de fala; usando fallback chunked");
    assert.ok(provider.sttCooldownRemainingMs("soniox") > 0);
  } finally { quiesce(); }
});

test("SYSTEM_AUDIO_LOST: the saved report says how long the remote side was missing", () => {
  const { SttSessionJournal } = require("./stt_session_journal.js");
  const journal = new SttSessionJournal();
  const t0 = Date.now();
  journal.record("session_started", { now: t0 });
  journal.record("system_audio_lost", { now: t0 + 1_000, endpoints: ["Speakers (Realtek(R) Audio)"], msSinceBlock: 15_000 });
  journal.record("system_audio_restored", { now: t0 + 61_000 });
  journal.record("system_audio_lost", { now: t0 + 100_000, endpoints: [], msSinceBlock: 15_000 });
  const snap = journal.snapshot(t0 + 130_000);
  assert.equal(snap.systemAudioLosses, 2);
  assert.equal(snap.systemAudioLostMs, 60_000 + 30_000, "an open loss counts up to now");
  const lost = snap.events.find((event) => event.type === "system_audio_lost");
  assert.deepEqual(lost.endpoints, ["Speakers (Realtek(R) Audio)"]);
  assert.equal(lost.msSinceBlock, 15_000);
});

// 2026-10-03: two recordings on 2026-09-30 kept running for hours after the
// Teams call ended. The capture now reports which call apps are playing and
// where; the provider uses that to name an uncaptured endpoint, to stop calling
// a finished call "lost", and to end a recording 30 min after the call ended.
const CALL = { active: true, apps: ["ms-teams.exe"], endpoints: ["Speakers (Realtek(R) Audio)"], uncaptured: [] };

test("CALL_STATE: Teams playing on an uncaptured endpoint is named in the health", () => {
  const fakeCapture = {};
  try {
    recording();
    provider.audioCaptureSocketsForTests().add(fakeCapture);
    provider.handlePcAudioState({ ...TELEMETRY, loopPeak: 0.2, loopMsSinceBlock: 20, callAudio: { ...CALL, endpoints: ["Headset (soundcore P31i Hands-Free)"], uncaptured: ["Headset (soundcore P31i Hands-Free)"] } });
    assert.ok(pc.callUncapturedSince, "the episode is opened");
    pc.callUncapturedSince = Date.now() - 6_000;
    pc.lastPacketAt = Date.now();
    const health = provider.computeMeetingHealth();
    assert.equal(health.loopback, "call_uncaptured");
    assert.match(health.message, /ms-teams\.exe está tocando em Headset \(soundcore P31i Hands-Free\)/);
    assert.deepEqual(health.callUncaptured, ["Headset (soundcore P31i Hands-Free)"]);
    // Teams moves to a captured output: the episode closes.
    provider.handlePcAudioState({ ...TELEMETRY, loopPeak: 0.2, loopMsSinceBlock: 20, callAudio: CALL });
    assert.equal(pc.callUncapturedSince, null);
  } finally {
    provider.audioCaptureSocketsForTests().delete(fakeCapture);
    quiesce();
  }
});

test("CALL_STATE: after the call ends, a quiet system lane is not 'lost'", () => {
  try {
    recording();
    provider.handlePcAudioState({ ...TELEMETRY, loopPeak: 0.3, loopMsSinceBlock: 40, callAudio: CALL });
    provider.handlePcAudioState({ ...TELEMETRY, loopMsSinceBlock: 60_000, callAudio: { active: false, apps: [], endpoints: [], uncaptured: [] } });
    assert.equal(pc.loopLost, false, "the call is over; silence is expected");
    // A restarted capture says nothing until its first session read: the last
    // known state holds, so this is still "call ended", not "lost".
    provider.handlePcAudioState({ ...TELEMETRY, loopMsSinceBlock: 60_000 });
    assert.equal(pc.loopLost, false);
    assert.equal(pc.callKnown, true);
  } finally { quiesce(); }
});

test("CALL_STATE: the call-ended clock only runs once a call was seen in this meeting", () => {
  try {
    recording();
    const idle = { active: false, apps: [], endpoints: [], uncaptured: [] };
    provider.handlePcAudioState({ ...TELEMETRY, loopMsSinceBlock: 40, callAudio: idle });
    assert.equal(provider.callEndedForMs(), null, "an in-person meeting never ends this way");
    provider.handlePcAudioState({ ...TELEMETRY, loopMsSinceBlock: 40, callAudio: CALL });
    assert.equal(provider.callEndedForMs(), 0);
    provider.handlePcAudioState({ ...TELEMETRY, loopMsSinceBlock: 40, callAudio: idle });
    pc.lastCallActiveAt = Date.now() - 31 * 60_000;
    assert.ok(provider.callEndedForMs() > 30 * 60_000);
    assert.ok(provider.computeMeetingHealth().callEndedForMs > 30 * 60_000);
  } finally { quiesce(); }
  assert.equal(provider.callEndedForMs(), null, "the next meeting starts clean");
});

test("CALL_STATE: the watchdog has a call_ended reason gated on a seen call", () => {
  const source = fs.readFileSync(path.join(__dirname, "g2_static_provider.js"), "utf8");
  assert.match(source, /callEndedMs > WATCHDOG_CALL_ENDED_MS/);
  assert.match(source, /\? "call_ended"/);
});

// 2026-10-14: every glasses/app context build re-read the whole vault (13-20 s,
// synchronous) about once a minute and froze the provider; meetings lost up to
// half their audio. The vault half of the context is now built once and shared.
test("PROVIDER_NEVER_FREEZES: the glasses/app context reads the vault once, not on every call", async () => {
  provider.invalidateSnapshotContextForTests();
  const first = await provider.g2HeavyContextForTests("primary");
  const t0 = Date.now();
  const again = await provider.g2HeavyContextForTests("primary");
  assert.equal(again, first, "a second call is served from the cache");
  assert.ok(Date.now() - t0 < 50, "and costs nothing");
  provider.invalidateSnapshotContextForTests(); // what every action write does
  const rebuilt = await provider.g2HeavyContextForTests("primary");
  assert.notEqual(rebuilt, first, "an action change is visible on the next call");
});

test("PROVIDER_NEVER_FREEZES: the context builder no longer reads actions or chats itself", () => {
  const source = fs.readFileSync(path.join(__dirname, "g2_static_provider.js"), "utf8");
  const body = source.split("async function buildG2SimulatorContext(")[1].split("\nasync function ")[0].split("\nfunction ")[0];
  for (const heavy of ["listActions(", "businessOverview(", "todayDigestCached(", "brainStatus(", "buildTodayPayload("]) {
    assert.ok(!body.includes(heavy), `${heavy} is back in the per-call path`);
  }
});

test("NO_GENERIC_PERSON_LABELS: Deepgram does not request diarization by default", () => {
  const source = fs.readFileSync(path.join(__dirname, "g2_static_provider.js"), "utf8");
  assert.match(source, /diarize: DEEPGRAM_ENABLE_DIARIZATION \? "true" : "false"/);
  assert.match(source, /DEEPGRAM_ENABLE_DIARIZATION = process\.env\.G2_DEEPGRAM_DIARIZATION === "1"/);
  assert.match(source, /SONIOX_ENABLE_DIARIZATION = process\.env\.G2_SONIOX_DIARIZATION === "1"/);
});

// The capture's own signal/device logic is Python. Run its unittest suite when
// a Python with numpy is available (the Windows install always has one in
// .venv); skip — visibly — elsewhere, e.g. a Mac, which uses browser audio.
function pythonWithNumpy() {
  const root = path.join(__dirname, "..");
  const candidates = [
    path.join(root, ".venv", "Scripts", "python.exe"),
    path.join(root, ".venv", "bin", "python"),
    "python3",
    "python",
  ];
  for (const candidate of candidates) {
    if (candidate.includes(path.sep) && !fs.existsSync(candidate)) continue;
    const probe = spawnSync(candidate, ["-c", "import numpy"], { encoding: "utf8" });
    if (probe.status === 0) return candidate;
  }
  return null;
}

const python = pythonWithNumpy();
test("capture mixer/resampler/endpoint-watch Python suite", { skip: python ? false : "no Python with numpy" }, () => {
  const run = spawnSync(python, ["-m", "unittest", "-q", path.join(__dirname, "test_meeting_audio_capture.py")], {
    encoding: "utf8", cwd: path.join(__dirname, ".."),
  });
  assert.equal(run.status, 0, `${run.stdout}\n${run.stderr}`);
});

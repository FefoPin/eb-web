"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { PipelineMonitor, stageOf } = require("./meeting_pipeline");

function monitorAt(start = Date.parse("2026-09-23T10:00:00Z")) {
  let now = start;
  const monitor = new PipelineMonitor({ now: () => now });
  return { monitor, advance: (ms) => { now += ms; }, now: () => now };
}

test("logged events land on the stage that emitted them", () => {
  assert.equal(stageOf("vad_speech_end"), "gate");
  assert.equal(stageOf("streaming_stt_cooldown"), "stt");
  assert.equal(stageOf("transcript_segment_suppressed"), "filters");
  assert.equal(stageOf("transcript_committed"), "transcript");
  assert.equal(stageOf("capture_forced_restart"), "capture");
  assert.equal(stageOf("mode_suggestion"), "copilot");
  assert.equal(stageOf("brain_search"), null);
});

test("a flapping voice gate is flagged on its own node", () => {
  const { monitor, advance } = monitorAt();
  for (let i = 0; i < 12; i += 1) { monitor.record({ event: "vad_speech_end" }); advance(1000); }
  const view = monitor.snapshot({ recording: true, health: {}, routing: {}, vad: {} });
  const gate = view.nodes.find((node) => node.id === "gate");
  assert.equal(gate.status, "warn");
  assert.ok(view.alerts.some((alert) => alert.stage === "gate"));
  // Per-frame events are counted, not listed one row each.
  assert.equal(view.events.length, 0);
});

test("speech sent with no text back turns the STT node red", () => {
  const { monitor, now } = monitorAt();
  const view = monitor.snapshot({
    recording: true,
    health: {},
    vad: {},
    routing: {
      streaming: {
        status: "live", provider: "soniox", model: "stt-rt-v5",
        connectedAt: new Date(now() - 120_000).toISOString(),
        lastTranscriptAt: new Date(now() - 60_000).toISOString(),
        lastSpeechSentAt: new Date(now() - 1000).toISOString(),
        providerOrder: ["soniox", "deepgram"],
        cooldowns: { deepgram: { remainingMs: 20_000, cause: "provider_idle_timeout" } },
      },
    },
  });
  const stt = view.nodes.find((node) => node.id === "stt");
  assert.equal(stt.status, "error");
  assert.match(stt.reason, /sem texto/);
  assert.deepEqual(stt.providers.map((p) => p.state), ["active", "cooldown"]);
});

test("nothing is flagged while no meeting is recording", () => {
  const { monitor } = monitorAt();
  monitor.record({ event: "streaming_stt_error", message: "boom" });
  const view = monitor.snapshot({ recording: false });
  assert.ok(view.nodes.every((node) => node.status === "idle"));
  assert.equal(view.events[0].level, "error");
});

// 2026-09-28: the others' audio stopped reaching the capture after a Bluetooth
// headset switched to Hands-Free. The pipeline must say so on the Capture node,
// walk the user through the check in order, and tell the STT node NOT to
// switch provider (every provider looks mute when the audio is missing).
const LOST_HEALTH = {
  pcSocketUp: true, pcMicPeak: 0.03, pcLoopPeak: 0, loopback: "lost", loopMsSinceBlock: 92_000,
  loopTelemetry: true, loopHasBlocks: false, loopEverReceived: true,
  loopEndpoints: ["Speakers (Realtek(R) Audio)", "LG HDR 4K (HD Audio Driver for Display Audio)"],
  loopFailedEndpoints: ["Headset (soundcore P31i Hands-Free)"],
  msSinceAudioPacket: 40,
};

test("SYSTEM_AUDIO_VISIBLE: a lost system lane turns Capture red with a step-by-step check", () => {
  const { monitor } = monitorAt();
  monitor.record({ event: "capture_device_change", kind: "endpoints", appeared: "Headset (soundcore P31i Hands-Free)", handsFree: true });
  monitor.record({ event: "system_audio_lost", msSinceBlock: 15_000 });
  const view = monitor.snapshot({ language: "pt", recording: true, health: LOST_HEALTH, routing: { streaming: { status: "live", provider: "soniox" } }, vad: {} });
  const capture = view.nodes.find((node) => node.id === "capture");
  assert.equal(capture.status, "error");
  assert.match(capture.reason, /som dos outros participantes parou de chegar há 92 s/);
  assert.match(capture.advice, /microfone do computador ou da câmera/);
  const byLabel = Object.fromEntries(capture.checks.map((check) => [check.label, check]));
  assert.equal(byLabel["Programa de captura conectado"].status, "ok");
  assert.equal(byLabel["Seu microfone"].status, "ok");
  assert.equal(byLabel["Som dos outros na chamada (som do computador)"].status, "error");
  assert.equal(byLabel["Saídas de som sendo ouvidas"].status, "warn");
  assert.equal(byLabel["Fone Bluetooth em modo Hands-Free"].status, "error");
  const stt = view.nodes.find((node) => node.id === "stt");
  assert.match(stt.advice, /Não troque de provedor/);
  assert.ok(view.events.some((event) => event.name === "system_audio_lost" && /parou de chegar/.test(event.plain)));
  assert.ok(view.events.some((event) => event.name === "capture_device_change" && /Hands-Free/.test(event.plain)));
});

test("CALL_STATE_VISIBLE: Teams on an uncaptured output turns Capture red and names it", () => {
  const { monitor } = monitorAt();
  const health = {
    ...LOST_HEALTH, loopback: "call_uncaptured", loopMsSinceBlock: 20, loopHasBlocks: true, pcLoopPeak: 0.1, loopFailedEndpoints: [],
    callKnown: true, callActive: true, callApps: ["ms-teams.exe"], callUncaptured: ["Headset (soundcore P31i Hands-Free)"],
  };
  monitor.record({ event: "system_audio_call_uncaptured", apps: "ms-teams.exe", endpoints: "Headset (soundcore P31i Hands-Free)" });
  const view = monitor.snapshot({ language: "pt", recording: true, health, routing: {}, vad: {} });
  const capture = view.nodes.find((node) => node.id === "capture");
  assert.equal(capture.status, "error");
  assert.match(capture.reason, /ms-teams\.exe está tocando em Headset/);
  const call = capture.checks.find((check) => check.label === "Chamada ativa (Teams, Zoom…)");
  assert.equal(call.status, "error");
  assert.match(call.fix, /No Teams/);
  assert.ok(view.events.some((event) => event.name === "system_audio_call_uncaptured" && /não está sendo capturado/.test(event.plain)));
});

// 2026-10-14: meetings reached the provider with 53-79% of their audio for two
// weeks while every other check said "ok". The share that arrived is now a line.
test("AUDIO_RECEIVED_VISIBLE: missing audio turns the capture check red with the percentage", () => {
  const { monitor } = monitorAt();
  const health = { ...LOST_HEALTH, loopback: "receiving", loopMsSinceBlock: 20, loopHasBlocks: true, pcLoopPeak: 0.2, loopFailedEndpoints: [], audioReceivedPct: 53 };
  const view = monitor.snapshot({ language: "pt", recording: true, health, routing: {}, vad: {} });
  const line = view.nodes.find((node) => node.id === "capture").checks.find((check) => check.label === "Áudio chegando completo");
  assert.equal(line.status, "error");
  assert.match(line.detail, /53% da reunião chegou/);
  const ok = monitor.snapshot({ language: "en", recording: true, health: { ...health, audioReceivedPct: 99 }, routing: {}, vad: {} });
  assert.equal(ok.nodes.find((node) => node.id === "capture").checks.find((check) => /All the audio/.test(check.label)).status, "ok");
});

test("CALL_STATE_VISIBLE: an ended call says when the recording will stop by itself", () => {
  const { monitor } = monitorAt();
  const health = { ...LOST_HEALTH, loopback: "silent", loopFailedEndpoints: [], callKnown: true, callActive: false, callEndedForMs: 12 * 60_000 };
  monitor.record({ event: "meeting_abandoned_finalised", reason: "call_ended", idleMinutes: 31 });
  const view = monitor.snapshot({ language: "en", recording: true, health, routing: {}, vad: {} });
  const call = view.nodes.find((node) => node.id === "capture").checks.find((check) => /Active call/.test(check.label));
  assert.equal(call.status, "warn");
  assert.match(call.detail, /ended 12 min ago/);
  assert.ok(view.events.some((event) => /call ended 31 min ago/.test(event.plain)));
});

test("SYSTEM_AUDIO_VISIBLE: before the call plays anything, the system lane is neutral, not red", () => {
  const { monitor } = monitorAt();
  const health = { ...LOST_HEALTH, loopback: "silent", loopEverReceived: false, loopFailedEndpoints: [], loopMsSinceBlock: 30_000 };
  const view = monitor.snapshot({ language: "en", recording: true, health, routing: {}, vad: {} });
  const capture = view.nodes.find((node) => node.id === "capture");
  const lane = capture.checks.find((check) => /The others on the call/.test(check.label));
  assert.equal(lane.status, "idle");
  assert.notEqual(capture.status, "error");
});

test("SYSTEM_AUDIO_VISIBLE: the macOS browser path (no lane telemetry) gets no lane checks", () => {
  const { monitor } = monitorAt();
  const view = monitor.snapshot({ recording: true, health: { pcSocketUp: true, pcMicPeak: 0.2 }, routing: {}, vad: {} });
  const capture = view.nodes.find((node) => node.id === "capture");
  assert.equal(capture.checks.length, 2);
});

test("SYSTEM_AUDIO_VISIBLE: a Hands-Free switch from an earlier meeting does not warn in the next one", () => {
  const { monitor, advance } = monitorAt();
  monitor.record({ event: "capture_device_change", kind: "endpoints", appeared: "Headset (x Hands-Free)", handsFree: true });
  advance(60 * 60_000);
  monitor.startSession(2);
  advance(20 * 60_000); // well past the 10-minute rate window
  const health = { pcSocketUp: true, pcMicPeak: 0.2, loopTelemetry: true, loopEndpoints: ["Speakers"], loopHasBlocks: true, loopMsSinceBlock: 100, pcLoopPeak: 0.3 };
  const view = monitor.snapshot({ language: "en", recording: true, health, routing: {}, vad: {} });
  const capture = view.nodes.find((node) => node.id === "capture");
  assert.ok(!capture.checks.some((check) => /Hands-Free/.test(check.label)));
});

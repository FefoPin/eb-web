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

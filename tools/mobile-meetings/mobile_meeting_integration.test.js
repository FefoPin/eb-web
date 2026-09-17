"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { spawn } = require("child_process");
const WebSocket = require("ws");

function waitFor(url, timeout = 10000) {
  const end = Date.now() + timeout;
  return new Promise((resolve, reject) => {
    const poll = async () => {
      try { const response = await fetch(url); if (response.ok) return resolve(response); } catch {}
      if (Date.now() > end) return reject(new Error(`timeout ${url}`));
      setTimeout(poll, 100);
    };
    poll();
  });
}
function nextMessage(ws, predicate, timeout = 8000) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => { cleanup(); reject(new Error("message timeout")); }, timeout);
    const onMessage = (raw) => { const value = JSON.parse(raw.toString()); if (predicate(value)) { cleanup(); resolve(value); } };
    const cleanup = () => { clearTimeout(timer); ws.off("message", onMessage); };
    ws.on("message", onMessage);
  });
}

test("app protocol records mobile PCM independently while HTTP meeting state stays unchanged", async (t) => {
  const port = 43211;
  const storage = fs.mkdtempSync(path.join(os.tmpdir(), "even-mobile-e2e-"));
  const child = spawn(process.execPath, [path.join(__dirname, "mobile_meeting_server.cjs")], {
    cwd: path.join(__dirname, "..", ".."),
    env: { ...process.env, MOBILE_MEETING_PORT: String(port), MOBILE_MEETING_STORAGE_DIR: storage, MOBILE_MEETING_TEST_STT_TEXT: "Qual foi a decisao principal?", MOBILE_MEETING_TEST_COPILOT_TEXT: "Use the existing FX rule first.\nIt already covers this scenario.\nNo API change is required." },
    stdio: "ignore",
  });
  t.after(() => { child.kill(); fs.rmSync(storage, { recursive: true, force: true }); });
  await waitFor(`http://127.0.0.1:${port}/health`);
  let httpBefore = null;
  try { httpBefore = await (await fetch("http://127.0.0.1:4011/v1/meeting/status")).json(); } catch {}

  const ws = new WebSocket(`ws://127.0.0.1:${port}/v1/mobile-meeting/stream`);
  await new Promise((resolve, reject) => { ws.once("open", resolve); ws.once("error", reject); });
  t.after(() => ws.close());
  ws.send(JSON.stringify({ type: "mobile_meeting_command", action: "start", requestId: "start-1", title: "E2E Mobile", language: "pt-BR", mode: "conversation" }));
  const started = await nextMessage(ws, (item) => item.type === "mobile_meeting_command_result" && item.requestId === "start-1");
  assert.equal(started.state.active.source, "mobile-g2");
  const pcm = Buffer.alloc(64000); for (let index = 0; index < pcm.length; index += 2) pcm.writeInt16LE(1800, index);
  ws.send(JSON.stringify({ type: "mobile_meeting_audio", requestId: "audio-1", pcmBase64: pcm.toString("base64") }));
  const firstAck = await nextMessage(ws, (item) => item.type === "mobile_meeting_audio_ack" && item.requestId === "audio-1");
  await nextMessage(ws, (item) => item.type === "mobile_meeting_state" && item.reason === "transcript_final");
  ws.send(JSON.stringify({ type: "mobile_meeting_audio", requestId: "audio-1", pcmBase64: pcm.toString("base64") }));
  const duplicateAck = await nextMessage(ws, (item) => item.type === "mobile_meeting_audio_ack" && item.requestId === "audio-1");
  assert.deepEqual(duplicateAck, firstAck, "retry receives the cached ACK and cannot duplicate transcript audio");
  ws.send(JSON.stringify({ type: "mobile_meeting_command", action: "pause", requestId: "pause-1" }));
  const paused = await nextMessage(ws, (item) => item.type === "mobile_meeting_command_result" && item.requestId === "pause-1");
  assert.equal(paused.state.active.phase, "PAUSED");
  ws.send(JSON.stringify({ type: "mobile_meeting_audio", requestId: "audio-paused", pcmBase64: pcm.toString("base64") }));
  const pausedAudio = await nextMessage(ws, (item) => item.type === "mobile_meeting_audio_ack" && item.requestId === "audio-paused");
  assert.equal(pausedAudio.accepted, false);
  assert.equal(pausedAudio.reason, "not_listening");

  const rapidDone = nextMessage(ws, (item) => item.type === "mobile_meeting_command_result" && item.requestId === "rapid-4");
  for (const [requestId, action] of [["rapid-1", "resume"], ["rapid-2", "pause"], ["rapid-3", "resume"], ["rapid-4", "resume"]]) {
    ws.send(JSON.stringify({ type: "mobile_meeting_command", action, requestId }));
  }
  const rapid = await rapidDone;
  assert.equal(rapid.state.active.phase, "LISTENING");
  assert.equal(rapid.state.active.id, started.state.active.id);
  assert.equal(rapid.state.active.transcript.length, 1);
  ws.send(JSON.stringify({ type: "mobile_meeting_command", action: "answer", requestId: "answer-1" }));
  const answered = await nextMessage(ws, (item) => item.type === "mobile_meeting_command_result" && item.requestId === "answer-1");
  assert.equal(answered.ok, true);
  assert.match(answered.state.active.currentHint.answer, /existing FX rule/);
  ws.send(JSON.stringify({ type: "mobile_meeting_command", action: "finish", requestId: "finish-1" }));
  const finished = await nextMessage(ws, (item) => item.type === "mobile_meeting_command_result" && item.requestId === "finish-1");
  assert.equal(finished.result.completed.transcript[0].text, "Qual foi a decisao principal?");
  assert.equal(finished.result.completed.source, "mobile-g2");
  ws.send(JSON.stringify({ type: "mobile_meeting_audio", requestId: "audio-finished", pcmBase64: pcm.toString("base64") }));
  const finishedAudio = await nextMessage(ws, (item) => item.type === "mobile_meeting_audio_ack" && item.requestId === "audio-finished");
  assert.equal(finishedAudio.accepted, false);
  if (httpBefore) {
    const httpAfter = await (await fetch("http://127.0.0.1:4011/v1/meeting/status")).json();
    assert.equal(httpAfter.recording, httpBefore.recording);
    assert.equal(httpAfter.sessionId, httpBefore.sessionId);
    assert.equal(httpAfter.transcript, httpBefore.transcript);
  }
});

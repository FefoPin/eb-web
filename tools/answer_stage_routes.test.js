"use strict";

process.env.G2_MEETING_SPAWN_CAPTURE = "0";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const WebSocket = require("ws");
const provider = require("./g2_static_provider");

const ANSWER = "The migration ran in three phases and we kept both systems live for a month so that no customer payment was ever at risk.";
const event = (id, extra = {}) => ({
  id, type: "QUESTION", sessionId: provider.meetingSession.sessionId, triggerText: `What about ${id}?`,
  suggestedResponse: ANSWER, suggestion: ANSWER, keyPoints: ["three phases"], sources: [], detectedAt: new Date().toISOString(), ...extra,
});

test("the server owns which answer is on screen, for every client", async (t) => {
  const server = provider.createServer();
  provider.setupWebSocketServer(server);
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const base = `127.0.0.1:${server.address().port}`;
  const wasRecording = provider.meetingSession.recording;
  const sockets = [];
  t.after(() => {
    provider.meetingSession.recording = wasRecording;
    provider.answerStage.reset();
    for (const ws of sockets) ws.terminate();
    server.closeAllConnections?.();
    server.close();
  });
  const open = (route) => new Promise((resolve, reject) => {
    const ws = new WebSocket(`ws://${base}${route}`);
    sockets.push(ws);
    ws.once("open", () => resolve(ws)); ws.once("error", reject);
  });
  const stage = () => fetch(`http://${base}/v1/answers/stage`).then((r) => r.json()).then((d) => d.stage);
  const act = (body) => fetch(`http://${base}/v1/answers/stage`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });

  const pushes = [];
  const panel = await open("/v1/meeting/stream");
  panel.on("message", (raw) => { const m = JSON.parse(raw); if (m.type === "answer_stage") pushes.push(m.stage); });
  provider.answerStage.reset(provider.meetingSession.sessionId);

  provider.qaEngine.onEvent(event("a"));
  provider.qaEngine.onEvent(event("b"));
  provider.qaEngine.onEvent(event("d", { type: "DECISION", suggestion: "Ship on Friday", suggestedResponse: "" }));
  let state = await stage();
  assert.equal(state.current.id, "a");
  assert.equal(state.current.payload.triggerText, "What about a?");
  assert.deepEqual(state.queue.map((item) => item.question), ["What about b?"]);
  assert.deepEqual(state.notes.map((note) => note.text), ["Ship on Friday"]);

  // A cue from a meeting that already ended must not reach this one's screen.
  provider.qaEngine.onEvent(event("old", { sessionId: provider.meetingSession.sessionId - 1 }));
  assert.equal((await stage()).queue.length, 1);

  // The capture's voice report arrives on the audio socket while recording.
  provider.meetingSession.recording = true;
  const capture = await open("/v1/audio/stream");
  capture.send(JSON.stringify({ type: "voice_activity", self: true, other: false, reliable: true }));
  for (let i = 0; i < 40 && !(await stage()).voiceKnown; i += 1) await new Promise((resolve) => setTimeout(resolve, 25));
  state = await stage();
  assert.equal(state.voiceKnown, true);
  assert.equal(state.holdReason, "speaking");

  assert.equal((await (await act({ action: "pin" })).json()).stage.pinned, true);
  assert.equal((await (await act({ action: "next" })).json()).stage.current.id, "b");
  assert.equal((await (await act({ action: "previous" })).json()).stage.current.id, "a");
  assert.equal((await act({ action: "constructor" })).status, 400);

  await fetch(`http://${base}/v1/qa/a/dismiss`, { method: "POST", headers: { "content-type": "application/json" }, body: "{}" });
  await act({ action: "dismiss", id: "a" });
  assert.equal((await stage()).current.id, "b");
  assert.equal(pushes.at(-1).current.id, "b", "every open panel is told");
});

test("nothing in the panels replaces the answer behind the queue's back", () => {
  for (const file of ["meeting_dashboard.html", "meeting_mini.html", "brain_dashboard.html"]) {
    const html = fs.readFileSync(path.join(__dirname, file), "utf8");
    assert.match(html, /"answer_stage"/, file);
    assert.doesNotMatch(html, /data\.type === "(qa_event|live_hint|interview_hint)"/, file);
  }
});

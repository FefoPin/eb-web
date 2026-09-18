"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawn } = require("node:child_process");
const { once } = require("node:events");
const { WebSocket } = require("ws");

const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
async function until(fn) {
  for (let i = 0; i < 80; i++) { const value = await fn(); if (value) return value; await delay(50); }
  throw new Error("Timed out waiting for audio state");
}

test("browser PCM lifecycle: permission gate, ownership, origin, disconnect pause, resume and saved transcript", { timeout: 30000 }, async t => {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), "ebweb-browser-test-"));
  const env = { ...process.env };
  for (const key of Object.keys(env)) if (/(?:KEY|TOKEN|SECRET)$/.test(key)) delete env[key];
  Object.assign(env, {
    EVEN_BRAIN_DATA_DIR: path.join(temp, "settings"), G2_KNOWLEDGE_VAULT: path.join(temp, "vault"),
    EVEN_BRAIN_NO_LEGACY: "1", EVEN_BRAIN_NO_AUTO_MIGRATE: "1", G2_MEETING_AUDIO_BACKEND: "browser",
    G2_MEETING_SPAWN_CAPTURE: "0", G2_STREAMING_STT: "0", G2_PROVIDER_BACKGROUND_JOBS: "0",
    G2_SKIP_MEETING_POSTPROCESS: "1", G2_TEST_DISABLE_INTERACTION_LOG: "1",
    G2_TEST_FAKE_STT_TEXT: "This synthetic meeting discusses calendar preparation and the next product review.",
  });
  fs.mkdirSync(env.G2_KNOWLEDGE_VAULT, { recursive: true });
  const child = spawn(process.execPath, ["-e", `
    const provider = require('./tools/g2_static_provider');
    const server = provider.createServer();
    provider.setupWebSocketServer(server);
    process.on('message', message => {
      if (message === 'simulate-stalled-browser') {
        provider.setLastAudioChunkAtForTests(Date.now() - 20000);
        provider.meetingWatchdogTick();
      }
    });
    server.listen(0, '127.0.0.1', () => process.send({port: server.address().port}));
  `], { cwd: path.join(__dirname, ".."), env, stdio: ["ignore", "pipe", "pipe", "ipc"], windowsHide: true });
  let log = "";
  child.stdout.on("data", data => { log += data; });
  child.stderr.on("data", data => { log += data; });
  const sockets = [];
  t.after(async () => {
    sockets.forEach(socket => socket.terminate());
    if (child.exitCode === null) { const closed = once(child, "exit"); child.kill(); await closed; }
    fs.rmSync(temp, { recursive: true, force: true });
  });
  const [{ port }] = await Promise.race([
    once(child, "message"),
    once(child, "exit").then(() => { throw new Error(`Provider exited: ${log}`); }),
  ]);
  const base = `http://127.0.0.1:${port}`;
  const control = async body => {
    const response = await fetch(base + "/v1/meeting/control", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
    return { code: response.status, body: await response.json() };
  };
  const status = async () => (await fetch(base + "/v1/meeting/status")).json();
  const connect = async id => {
    const socket = new WebSocket(base.replace("http", "ws") + "/v1/audio/stream?browserCapture=" + id, { origin: base });
    sockets.push(socket);
    await once(socket, "open");
    const ready = once(socket, "message");
    socket.send(JSON.stringify({ type: "browser_audio_ready" }));
    assert.equal(JSON.parse(String((await ready)[0])).type, "browser_audio_ready");
    return socket;
  };
  assert.equal((await (await fetch(base + "/v1/meeting/audio-capture")).json()).backend, "browser");
  for (const asset of ["browser-audio.js", "browser-audio-worklet.js"]) assert.equal((await fetch(base + "/v1/meeting/" + asset)).status, 200);
  assert.equal((await control({ action: "start" })).code, 409);
  assert.equal((await status()).recording, false);

  const hostile = new WebSocket(base.replace("http", "ws") + "/v1/audio/stream?browserCapture=foreign-origin-0001", { origin: "https://example.com" });
  sockets.push(hostile);
  await once(hostile, "error");

  const first = await connect("browser-capture-0001");
  const started = await control({ action: "start", browserCaptureId: "browser-capture-0001", meetingTitle: "Synthetic Mac call", calendarEvent: { id: "demo-event", title: "Synthetic calendar event" } });
  assert.equal(started.code, 200);
  assert.equal(started.body.recording, true);
  assert.equal(started.body.calendarEvent.id, "demo-event");
  assert.equal(started.body.captureRunning, false, "no Windows Python process on the browser path");
  const sessionId = started.body.sessionId;
  const second = await connect("browser-capture-0002");
  assert.equal((await control({ action: "start", browserCaptureId: "browser-capture-0002" })).code, 409);
  const pcm = Buffer.alloc(2048);
  for (let i = 0; i < 1024; i++) pcm.writeInt16LE(Math.round(Math.sin(i * 0.1) * 8000), i * 2);
  second.send(pcm);
  await delay(80);
  assert.equal((await status()).audioPackets, 0, "unclaimed tab audio cannot contaminate the meeting");
  for (let i = 0; i < 80; i++) first.send(pcm);
  await until(async () => (await status()).audioPackets >= 80);
  first.close();
  const paused = await until(async () => { const s = await status(); return !s.recording && s.startedAt && s; });
  assert.equal(paused.sessionId, sessionId);
  await until(async () => (await status()).transcriptText.includes("synthetic meeting"));
  const resumed = await control({ action: "start", browserCaptureId: "browser-capture-0002" });
  assert.equal(resumed.code, 200);
  assert.equal(resumed.body.sessionId, sessionId, "resume preserves the session");
  assert.match(resumed.body.transcriptText, /synthetic meeting/);
  child.send("simulate-stalled-browser");
  await until(async () => !(await status()).recording);
  assert.equal((await status()).sessionId, sessionId, "a hung audio renderer pauses without losing the session");
  const stopped = await control({ action: "stop" });
  assert.equal(stopped.code, 200);
  assert.equal(stopped.body.recording, false);
  assert.ok(stopped.body.lastSaved?.path, log);
  const note = fs.readFileSync(path.join(env.G2_KNOWLEDGE_VAULT, stopped.body.lastSaved.path), "utf8");
  assert.match(note, /synthetic meeting/);
});

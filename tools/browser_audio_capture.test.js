"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const { BrowserMeetingCapture, VoiceActivity } = require("./browser_audio_capture");
const { MeetingPcmEncoder } = require("./browser_audio_worklet");
const { audioCapturePlatform } = require("./meeting_audio_platform");

function fixture(options = {}) {
  const tracks = [];
  const requests = [];
  const contexts = [];
  const sockets = [];
  const track = kind => { const item = { kind, stopped: false, stop() { this.stopped = true; } }; tracks.push(item); return item; };
  class Stream {
    constructor(items) { this.items = items; }
    getTracks() { return this.items; }
    getAudioTracks() { return this.items.filter(item => item.kind === "audio"); }
  }
  const node = () => ({ connect(next) { return next; }, disconnect() {}, gain: { value: 1 } });
  class Context {
    constructor() { this.audioWorklet = { addModule: async () => { if (options.workletError) throw new Error("worklet unavailable"); } }; this.destination = node(); this.state = "running"; contexts.push(this); }
    async resume() {}
    async close() { this.state = "closed"; }
    createMediaStreamSource() { return node(); }
    createGain() { return node(); }
  }
  class Socket {
    constructor(url) { this.url = url; this.readyState = 1; this.bufferedAmount = 0; this.sent = []; sockets.push(this); queueMicrotask(() => this.onopen?.()); }
    send(value) { this.sent.push(value); if (typeof value === "string") queueMicrotask(() => this.onmessage?.({ data: '{"type":"browser_audio_ready"}' })); }
    close() { this.readyState = 3; this.onclose?.(); }
  }
  const env = {
    isSecureContext: true, location: { href: "http://localhost:4011/v1/meeting/dashboard" },
    crypto: { randomUUID: () => "00000000-0000-4000-8000-000000000001" },
    navigator: { mediaDevices: {
      getDisplayMedia(constraints) {
        requests.push(["display", constraints]);
        if (options.cancel) return Promise.reject(new Error("Permission denied"));
        return Promise.resolve(new Stream(options.noSharedAudio ? [track("video")] : [track("audio"), track("video")]));
      },
      getUserMedia(constraints) {
        requests.push(["microphone", constraints]);
        if (options.micDenied) return Promise.reject(new Error("Microphone denied"));
        return Promise.resolve(new Stream([track("audio")]));
      },
    } },
    MediaStream: Stream, AudioContext: Context, WebSocket: Socket,
    AudioWorkletNode: class { constructor() { Object.assign(this, node()); this.port = {}; } },
    setTimeout, clearTimeout,
  };
  const errors = [];
  const capture = new BrowserMeetingCapture(env, message => errors.push(message));
  return { capture, env, tracks, contexts, sockets, requests, errors };
}

test("Mac and Linux automatically select browser audio; Windows retains native capture", () => {
  assert.equal(audioCapturePlatform({}, "darwin").backend, "browser");
  assert.equal(audioCapturePlatform({}, "linux").backend, "browser");
  assert.equal(audioCapturePlatform({}, "win32").backend, "windows");
  assert.equal(audioCapturePlatform({ G2_MEETING_AUDIO_BACKEND: "browser" }, "win32").backend, "browser");
  assert.throws(() => audioCapturePlatform({ G2_MEETING_AUDIO_BACKEND: "windows" }, "darwin"), /not available/);
});

for (const inputRate of [16000, 44100, 48000]) test(`PCM resampling at ${inputRate} Hz preserves duration and little-endian amplitude across render quanta`, () => {
  const chunks = [];
  const encoder = new MeetingPcmEncoder(inputRate, bytes => chunks.push(Buffer.from(bytes)), 160);
  for (let offset = 0; offset < inputRate; offset += 128) {
    const data = new Float32Array(Math.min(128, inputRate - offset)).fill(0.25);
    encoder.push([data, data]);
  }
  const pcm = Buffer.concat(chunks);
  assert.equal(pcm.length, 32000);
  for (let i = 0; i < pcm.length; i += 2) assert.equal(pcm.readInt16LE(i), 8192);
});

test("shared capture requests display permission first, waits for Start, sends only PCM and releases every source on Stop", async () => {
  const f = fixture();
  const pending = f.capture.prepare();
  assert.equal(f.requests[0][0], "display", "display prompt must retain user activation");
  await pending;
  const socket = f.sockets[0];
  const bytes = new ArrayBuffer(2048);
  f.capture.worklet.port.onmessage({ data: bytes });
  assert.equal(socket.sent.length, 1, "no audio before the server starts the meeting");
  socket.onmessage({ data: '{"command":"start"}' });
  f.capture.worklet.port.onmessage({ data: bytes });
  assert.equal(socket.sent[1], bytes);
  socket.onmessage({ data: '{"command":"stop"}' });
  assert.ok(f.tracks.every(item => item.stopped));
  assert.equal(f.contexts[0].state, "closed");
  assert.equal(socket.readyState, 3);
});

for (const [option, error] of [["cancel", /Permission denied/], ["noSharedAudio", /No call audio/], ["micDenied", /Microphone denied/], ["workletError", /worklet unavailable/]]) {
  test(`${option}: failure releases tracks and does not silently start microphone-only recording`, async () => {
    const f = fixture({ [option]: true });
    await assert.rejects(f.capture.prepare(), error);
    assert.ok(f.tracks.every(item => item.stopped));
    assert.ok(f.contexts.every(item => item.state === "closed"));
    assert.equal(f.capture.active, false);
    assert.equal(f.sockets.length, 0);
  });
}

test("microphone-only mode is explicit and does not ask to share a screen", async () => {
  const f = fixture();
  await f.capture.prepare({ mode: "microphone" });
  assert.equal(f.requests.length, 1);
  assert.equal(f.requests[0][0], "microphone");
  await f.capture.stop();
});

test("ending sharing while the microphone prompt is open aborts setup", async () => {
  const f = fixture();
  const getMicrophone = f.env.navigator.mediaDevices.getUserMedia;
  f.env.navigator.mediaDevices.getUserMedia = async constraints => {
    f.tracks[0].readyState = "ended";
    return getMicrophone(constraints);
  };
  await assert.rejects(f.capture.prepare(), /ended during setup/);
  assert.ok(f.tracks.every(track => track.stopped));
  assert.equal(f.sockets.length, 0);
});

test("desktop call mode requires distinct explicit inputs, without applying speech filtering to loopback", async () => {
  const f = fixture();
  await assert.rejects(f.capture.prepare({ mode: "input", loopback: "virtual" }), /explicit microphone/);
  await f.capture.prepare({ mode: "input", microphone: "physical", loopback: "virtual" });
  assert.equal(f.requests[1][1].audio.deviceId.exact, "virtual");
  assert.equal(f.requests[1][1].audio.echoCancellation, false);
  await f.capture.stop();
});

test("sharing ended and transport backpressure both close capture instead of buffering stale meeting audio", async () => {
  for (const reason of ["ended", "backpressure", "disconnect", "suspended"]) {
    const f = fixture();
    await f.capture.prepare();
    f.sockets[0].onmessage({ data: '{"command":"start"}' });
    if (reason === "ended") f.tracks[0].onended();
    if (reason === "disconnect") f.sockets[0].close();
    if (reason === "suspended") { f.contexts[0].state = "suspended"; f.contexts[0].onstatechange(); }
    if (reason === "backpressure") { f.sockets[0].bufferedAmount = 300000; f.capture.worklet.port.onmessage({ data: new ArrayBuffer(2048) }); }
    assert.equal(f.capture.active, false, reason);
    assert.ok(f.tracks.every(item => item.stopped), reason);
    assert.equal(f.errors.length, 1, reason);
  }
});

// --- whose voice is it ------------------------------------------------------

const speech = i => 0.05 + 0.04 * Math.sin(i * 1.7) * Math.sin(i * 0.31);

test("voice activity: tells the microphone from the call, and admits when it cannot", () => {
  const voice = new VoiceActivity();
  let state;
  for (let i = 0; i < 40; i++) state = voice.feed(speech(i), 0);
  assert.deepEqual(state, { self: true, other: false, reliable: false }, "no call heard yet: maybe one room");
  for (let i = 0; i < 40; i++) state = voice.feed(0.0005, speech(i));
  assert.deepEqual(state, { self: false, other: true, reliable: true });
  for (let i = 0; i < 40; i++) state = voice.feed(speech(i), 0.0005);
  assert.deepEqual(state, { self: true, other: false, reliable: true });
  for (let i = 0; i < 12; i++) state = voice.feed(0.0005, 0.0005);
  assert.deepEqual(state, { self: false, other: false, reliable: true });
  for (let i = 0; i < 60; i++) state = voice.feed(speech(i - 2) * 0.4, speech(i));
  assert.deepEqual(state, { self: false, other: true, reliable: false }, "loudspeakers: the microphone hears the call");
});

test("voice activity is reported on change, on the audio clock, and only with a separate call", async () => {
  for (const mode of ["tab", "microphone"]) {
    const f = fixture();
    const levels = [0, 0];
    let made = 0;
    f.env.AudioContext.prototype.createAnalyser = () => {
      const lane = made++;
      return { connect() {}, disconnect() {}, getFloatTimeDomainData(buffer) { buffer.fill(levels[lane]); } };
    };
    await f.capture.prepare({ mode });
    const socket = f.sockets[0];
    f.capture.active = true;
    const block = count => { for (let i = 0; i < count; i++) f.capture.worklet.port.onmessage({ data: new ArrayBuffer(2) }); };
    const reports = () => socket.sent.filter(item => typeof item === "string").map(item => JSON.parse(item)).filter(item => item.type === "voice_activity");
    block(4);
    levels[0] = 0.05;
    block(4);
    if (mode === "microphone") assert.equal(reports().length, 0);
    else {
      assert.deepEqual(reports().map(item => item.self), [false, true]);
      block(30);
      assert.equal(reports().length, 4, "about one a second while nothing changes");
    }
    await f.capture.stop();
    assert.equal(f.capture.analysers.length, 0);
  }
});

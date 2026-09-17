"use strict";

// Regression suite for a total, silent audio failure on real hardware.
//
// Reported symptoms, 2026-08-31:
//   Search        — "não chegou nenhum som, áudio insuficiente", every attempt
//   Conversation  — captured nothing that was actually said, decided the
//                   speaker was Spanish, and the hints returned nothing
//
// One cause under both. The app decoded every frame with
// `new Uint8Array(value || [])`, which returns Uint8Array(0) for a base64
// string, and the SDK's own type says the host sends base64:
//
//     audioPcm: Uint8Array（宿主侧 Uint8List 经 JSON 后多为 number[] 或 base64 字符串）
//
// Every packet arrived. Every packet became zero bytes. No throw, no warning.
// Search saw < 1600 bytes and said "áudio insuficiente"; the meeting engine
// never reached its 32000-byte flush threshold, so nothing was ever transcribed,
// and whatever fragments did survive were short enough for the transcriber to
// guess a language from noise.

const test = require("node:test");
const assert = require("node:assert/strict");
const { decodeAudioFrame, audioFrameDiagnostics, resetAudioFrameDiagnostics } = require("./mobile_audio_frame.cjs");

// A quarter-second of 16 kHz mono s16le, so the assertions are about a real
// frame size rather than four bytes.
function pcm(samples = 4000) {
  const bytes = new Uint8Array(samples * 2);
  for (let index = 0; index < samples; index += 1) {
    const value = Math.round(8000 * Math.sin((2 * Math.PI * 440 * index) / 16000));
    bytes[index * 2] = value & 0xff;
    bytes[index * 2 + 1] = (value >> 8) & 0xff;
  }
  return bytes;
}

test("the exact failure: a base64 frame decodes to audio, not to nothing", () => {
  const original = pcm();
  const asBase64 = Buffer.from(original).toString("base64");

  // What the app did before.
  assert.equal(new Uint8Array(asBase64 || []).length, 0, "precondition: the old decode really did lose everything");

  const decoded = decodeAudioFrame(asBase64);
  assert.equal(decoded.length, original.length);
  assert.deepEqual(Array.from(decoded.slice(0, 32)), Array.from(original.slice(0, 32)), "the samples must survive byte for byte");
});

test("every shape the host can legitimately send survives", () => {
  const original = pcm(64);
  const shapes = {
    "Uint8Array": original,
    "ArrayBuffer": original.buffer.slice(0),
    "number[]": Array.from(original),
    "base64": Buffer.from(original).toString("base64"),
    "Buffer-through-JSON": { type: "Buffer", data: Array.from(original) },
    "numeric-keyed object": Object.fromEntries(Array.from(original).map((byte, index) => [index, byte])),
    "wrapped": { pcm: Buffer.from(original).toString("base64") },
  };
  for (const [label, value] of Object.entries(shapes)) {
    const decoded = decodeAudioFrame(value);
    assert.equal(decoded.length, original.length, `${label}: expected ${original.length} bytes, got ${decoded.length}`);
    assert.deepEqual(Array.from(decoded.slice(0, 8)), Array.from(original.slice(0, 8)), `${label}: bytes differ`);
  }
});

test("an Int16Array is read as bytes, not as samples", () => {
  // A host that thinks in samples sends Int16Array. Reading .length there would
  // halve the frame and quietly corrupt the audio rather than lose it.
  const samples = Int16Array.from([1000, -1000, 32000, -32000]);
  const decoded = decodeAudioFrame(samples);
  assert.equal(decoded.length, 8, "four 16-bit samples are eight bytes");
  assert.deepEqual(Array.from(decoded), Array.from(new Uint8Array(samples.buffer)));
});

test("base64 with the whitespace a JSON transport can introduce still decodes", () => {
  const original = pcm(32);
  const wrapped = Buffer.from(original).toString("base64").replace(/(.{40})/g, "$1\n");
  assert.equal(decodeAudioFrame(wrapped).length, original.length);
});

test("silence is preserved, not mistaken for a decode failure", () => {
  // A frame of true silence is 3200 zero bytes and must arrive as 3200 zero
  // bytes. Collapsing it to an empty frame would make the silence gate and the
  // capture diagnostics disagree about what happened.
  const silence = new Uint8Array(3200);
  assert.equal(decodeAudioFrame(Buffer.from(silence).toString("base64")).length, 3200);
});

test("an empty or missing frame is empty, and says nothing alarming", () => {
  for (const value of [null, undefined, "", new Uint8Array(0), []]) {
    assert.equal(decodeAudioFrame(value).length, 0);
  }
});

// --- the diagnostics, which are the other half of the fix --------------------

test("frames that arrive but decode to nothing are reported, not swallowed", () => {
  resetAudioFrameDiagnostics();
  for (let index = 0; index < 5; index += 1) decodeAudioFrame({ some: "shape nobody expected" });

  const stats = audioFrameDiagnostics();
  assert.equal(stats.frames, 5, "the frames did arrive");
  assert.equal(stats.bytes, 0, "and none of them carried audio");
  assert.equal(stats.allFramesEmpty, true, "this is the flag that separates a decode bug from a dead microphone");
  assert.ok(stats.unknownShapes.length > 0, "the unrecognised shape must be named so it can be added");
});

test("a working microphone does not raise the all-empty flag", () => {
  resetAudioFrameDiagnostics();
  decodeAudioFrame(Buffer.from(pcm(100)).toString("base64"));
  const stats = audioFrameDiagnostics();
  assert.equal(stats.allFramesEmpty, false);
  assert.equal(stats.byShape.base64, 1);
  assert.ok(stats.bytes > 0);
});

test("no frames at all is a capture problem, and is not confused with a decode one", () => {
  resetAudioFrameDiagnostics();
  const stats = audioFrameDiagnostics();
  assert.equal(stats.frames, 0);
  assert.equal(stats.allFramesEmpty, false, "nothing arrived, so nothing was mis-decoded");
});

test("the shape of every frame is counted, so a host change is visible", () => {
  resetAudioFrameDiagnostics();
  decodeAudioFrame(pcm(10));
  decodeAudioFrame(Buffer.from(pcm(10)).toString("base64"));
  decodeAudioFrame(Array.from(pcm(10)));
  const { byShape } = audioFrameDiagnostics();
  assert.deepEqual(byShape, { uint8array: 1, base64: 1, "number-array": 1 });
});

test("a string that is not base64 is refused rather than turned into noise", () => {
  resetAudioFrameDiagnostics();
  // Returning plausible-looking bytes here would put invented audio into a
  // transcript, which is worse than returning nothing.
  assert.equal(decodeAudioFrame("<<not audio>>").length, 0);
  assert.ok(audioFrameDiagnostics().unknownShapes.length > 0);
});

// --- the whole chain, with the shape that broke it ---------------------------
//
// The unit tests above prove the decoder. This proves the path: a base64 frame
// exactly as the Even App host delivers it, through the decode the app performs
// in its onEvenHubEvent handler, into the meeting engine, out as a transcript
// segment. Against the old decoder the engine receives zero bytes, never
// reaches its flush threshold, and produces nothing — which is precisely what
// the glasses did.
test("a base64 frame from the host reaches the transcript", async () => {
  const fs = require("fs");
  const os = require("os");
  const path = require("path");
  const { MobileMeetingEngine } = require("./mobile-meetings/mobile_meeting_engine.cjs");

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "even-audio-chain-"));
  const engine = new MobileMeetingEngine({
    storageDir: dir,
    now: () => Date.parse("2026-08-31T10:00:00Z"),
    transcribe: async (audio) => ({
      // Answer with what actually arrived, so the assertion is about the bytes
      // and not about a fixture string.
      text: `recebi ${audio.length} bytes de audio da reuniao`,
      provider: "test", model: "fixture",
    }),
    generate: async () => "ok",
  });
  engine.start({ mode: "conversation", language: "pt-BR" });

  // 64000 bytes = two seconds at 16 kHz mono s16le, the engine's flush size.
  const hostFrame = Buffer.from(pcm(32000)).toString("base64");
  const decoded = decodeAudioFrame(hostFrame);
  assert.equal(decoded.length, 64000, "precondition: the frame decoded");

  const verdict = engine.ingestAudio(Buffer.from(decoded));
  assert.equal(verdict.accepted, true, "real speech must pass the silence gate");

  await engine.flushAudio("test");
  await engine.transcriptionQueue;

  const transcript = engine.snapshot().active.transcript;
  assert.equal(transcript.length, 1, "the meeting must have a transcript segment");
  assert.match(transcript[0].text, /recebi 64000 bytes/, `the engine received the wrong number of bytes: ${transcript[0].text}`);
  assert.ok(engine.snapshot().active.audio.bytes >= 64000, "the session's own byte counter must agree");
});

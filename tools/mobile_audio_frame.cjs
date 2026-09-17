"use strict";

// Decoding one audio frame from the Even App host.
//
// This exists because of a total, silent audio failure. Search reported "não
// ouvi áudio suficiente" on every attempt and Conversation recorded nothing,
// while the microphone opened correctly and the glasses showed LISTENING.
//
// The app decoded every frame with:
//
//     new Uint8Array(value || [])
//
// which is correct for a Uint8Array, an ArrayBuffer and a number[], and returns
// an EMPTY ARRAY for a base64 string — `new Uint8Array("AbCd…")` reads the
// string as a length, gets NaN, and produces Uint8Array(0). No throw, no
// warning. Every packet arrived and every packet became zero bytes.
//
// The SDK says so plainly, in the type it publishes for the payload:
//
//     audioPcm: Uint8Array（宿主侧 Uint8List 经 JSON 后多为 number[] 或 base64 字符串）
//     "host-side Uint8List, after JSON, is usually number[] OR A BASE64 STRING"
//
// So the wire shape depends on the host build. It worked for months on one Even
// App version and stopped when the phone updated, with nothing to see anywhere.
//
// Two rules follow, and both are the point of this module:
//   1. Accept every shape the host can legitimately send.
//   2. Never return an empty frame silently. An unknown shape is counted and
//      named so "no audio" is answerable instead of mysterious.

// Rolling counters. Cheap, allocation-free, and the only way to tell "the user
// said nothing" apart from "every frame was dropped".
const diagnostics = {
  frames: 0,
  bytes: 0,
  byShape: Object.create(null),
  unknownShapes: [],
  emptyFrames: 0,
};

function note(shape, length) {
  diagnostics.frames += 1;
  diagnostics.bytes += length;
  diagnostics.byShape[shape] = (diagnostics.byShape[shape] || 0) + 1;
  if (!length) diagnostics.emptyFrames += 1;
}

function rememberUnknown(value) {
  const describe = value === null
    ? "null"
    : Array.isArray(value)
      ? "array"
      : `${typeof value}${value && typeof value === "object" ? `:${Object.keys(value).slice(0, 4).join("|")}` : ""}`;
  if (!diagnostics.unknownShapes.includes(describe)) diagnostics.unknownShapes.push(describe);
  return describe;
}

const BASE64 = /^[A-Za-z0-9+/\r\n]+={0,2}$/;

function decodeBase64(text) {
  const clean = text.replace(/\s+/g, "");
  if (typeof Buffer !== "undefined") {
    const buffer = Buffer.from(clean, "base64");
    return new Uint8Array(buffer.buffer, buffer.byteOffset, buffer.byteLength);
  }
  // Browser path: the glasses app runs in a WebView, where Buffer does not exist.
  const binary = atob(clean);
  const out = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index += 1) out[index] = binary.charCodeAt(index);
  return out;
}

/**
 * One PCM frame, whatever shape the host sent it in.
 *
 * Handles: Uint8Array, any other TypedArray/DataView, ArrayBuffer, number[],
 * base64 string, and the `{type:"Buffer",data:[…]}` shape a Node Buffer takes
 * when it goes through JSON. Anything else returns an empty frame AND is
 * recorded in `audioFrameDiagnostics()` under `unknownShapes`.
 */
function decodeAudioFrame(value) {
  if (value == null) { note("null", 0); return new Uint8Array(0); }

  if (value instanceof Uint8Array) { note("uint8array", value.length); return value; }

  if (value instanceof ArrayBuffer) {
    const out = new Uint8Array(value);
    note("arraybuffer", out.length);
    return out;
  }

  // Int16Array is the shape a host that thinks in samples would send. Reading
  // its bytes, not its elements, is what keeps the PCM intact.
  if (ArrayBuffer.isView(value)) {
    const out = new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
    note("typedarray", out.length);
    return out;
  }

  if (typeof value === "string") {
    const text = value.trim();
    if (!text) { note("empty-string", 0); return new Uint8Array(0); }
    if (!BASE64.test(text)) {
      // Not base64 and not empty: refusing to guess is better than returning
      // plausible garbage into a transcript.
      rememberUnknown(value);
      note("string:unrecognised", 0);
      return new Uint8Array(0);
    }
    try {
      const out = decodeBase64(text);
      note("base64", out.length);
      return out;
    } catch {
      rememberUnknown(value);
      note("base64:failed", 0);
      return new Uint8Array(0);
    }
  }

  if (Array.isArray(value)) {
    const out = Uint8Array.from(value, (byte) => Number(byte) & 0xff);
    note("number-array", out.length);
    return out;
  }

  if (typeof value === "object") {
    // A Node Buffer that has been through JSON.stringify.
    if (Array.isArray(value.data)) {
      const out = Uint8Array.from(value.data, (byte) => Number(byte) & 0xff);
      note("buffer-json", out.length);
      return out;
    }
    // Some hosts wrap the payload one level down.
    for (const key of ["audioPcm", "pcm", "bytes", "buffer", "value"]) {
      if (value[key] != null && value[key] !== value) return decodeAudioFrame(value[key]);
    }
    // An object with numeric keys is an array that lost its type through JSON.
    const keys = Object.keys(value);
    if (keys.length && keys.every((key) => /^\d+$/.test(key))) {
      const out = new Uint8Array(keys.length);
      for (const key of keys) out[Number(key)] = Number(value[key]) & 0xff;
      note("numeric-keys", out.length);
      return out;
    }
  }

  rememberUnknown(value);
  note("unknown", 0);
  return new Uint8Array(0);
}

function audioFrameDiagnostics() {
  return {
    frames: diagnostics.frames,
    bytes: diagnostics.bytes,
    emptyFrames: diagnostics.emptyFrames,
    byShape: { ...diagnostics.byShape },
    unknownShapes: [...diagnostics.unknownShapes],
    // The number that answers "is the microphone working". Frames arriving with
    // zero bytes is a decode problem; no frames at all is a capture problem.
    // Before this module existed the two were indistinguishable.
    allFramesEmpty: diagnostics.frames > 0 && diagnostics.bytes === 0,
  };
}

function resetAudioFrameDiagnostics() {
  diagnostics.frames = 0;
  diagnostics.bytes = 0;
  diagnostics.emptyFrames = 0;
  diagnostics.byShape = Object.create(null);
  diagnostics.unknownShapes = [];
}

module.exports = { decodeAudioFrame, audioFrameDiagnostics, resetAudioFrameDiagnostics };

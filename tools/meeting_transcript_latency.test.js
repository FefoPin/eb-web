/**
 * TRANSCRIPT_KEEPS_UP — the live transcript must show every word Soniox has
 * already recognised, not wait for a sentence boundary.
 *
 * 2026-09-30, "o transcript tá lento": Soniox finalised words were held in
 * sonioxFinalBuffer until a sentence ended, 180 characters accumulated or 220 ms
 * of provider silence — and the screen showed only the non-final tail. Replaying
 * a continuous sentence: 24 words spoken, 1 on screen, 23 hidden (~8 s behind).
 */

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const TEST_VAULT = fs.mkdtempSync(path.join(os.tmpdir(), "even-latency-vault-"));
process.env.G2_KNOWLEDGE_VAULT = TEST_VAULT;
process.env.G2_STREAMING_STT = process.env.G2_STREAMING_STT || "1";
process.env.G2_MEETING_SPAWN_CAPTURE = "0";
process.env.SONIOX_API_KEY = "synthetic-soniox-test-key";
process.on("exit", () => { try { fs.rmSync(TEST_VAULT, { recursive: true, force: true }); } catch {} });

const provider = require("./g2_static_provider.js");
const state = provider.streamingSttStateForTests();

function liveMeeting() {
  provider.resetMeetingSession?.();
  provider.transcriptStore.reset?.();
  provider.meetingSession.recording = true;
  provider.meetingSession.sessionId = 5150;
  provider.meetingSession.startedAt = new Date().toISOString();
  state.status = "live";
  state.provider = "soniox";
  state.sonioxFinalBuffer = "";
  state.sonioxNonFinalText = "";
  state.lastPartial = "";
  const ws = { readyState: 1, send() {}, close() {} };
  state.ws = ws;
  return (tokens) => provider.handleStreamingMessage(JSON.stringify({ tokens }), ws);
}

function stop() {
  if (state.sonioxFlushTimer) { clearTimeout(state.sonioxFlushTimer); state.sonioxFlushTimer = null; }
  provider.meetingSession.recording = false;
  state.status = "idle";
  state.ws = null;
}

const SPOKEN = "so the idea today is to walk through the new merchant page and agree what we need. then we look at the approval flow before the release on friday.";

test("TRANSCRIPT_KEEPS_UP: finalised words are on screen while the sentence is still going", () => {
  const send = liveMeeting();
  try {
    const words = SPOKEN.split(" ");
    let behindWorst = 0;
    for (let i = 0; i < words.length; i += 1) {
      const tokens = [];
      if (i > 0) tokens.push({ text: ` ${words[i - 1]}`, is_final: true, start_ms: i * 350 - 300, end_ms: i * 350 - 100 });
      tokens.push({ text: ` ${words[i]}`, is_final: false, start_ms: i * 350, end_ms: i * 350 + 200 });
      send(tokens);
      const onScreen = provider.liveTranscriptText().replace(/\s+/g, " ").trim().split(" ").filter(Boolean).length;
      behindWorst = Math.max(behindWorst, (i + 1) - onScreen);
    }
    assert.equal(behindWorst, 0, "the screen fell behind the speaker");
  } finally { stop(); }
});

test("TRANSCRIPT_KEEPS_UP: after the buffer flushes, nothing is shown twice and nothing is lost", () => {
  const send = liveMeeting();
  try {
    const words = SPOKEN.split(" ");
    for (let i = 0; i < words.length; i += 1) {
      const tokens = [];
      if (i > 0) tokens.push({ text: ` ${words[i - 1]}`, is_final: true });
      tokens.push({ text: ` ${words[i]}`, is_final: false });
      send(tokens);
      const shown = provider.liveTranscriptText().toLowerCase().replace(/[.,]/g, "").split(/\s+/).filter(Boolean);
      for (let k = 1; k < shown.length; k += 1) assert.notEqual(shown[k], shown[k - 1], `"${shown[k]}" shown twice`);
    }
    send([{ text: ` ${words[words.length - 1]}`, is_final: true }, { text: "<end>", is_final: true }]);
    assert.equal(provider.liveTranscriptText().replace(/\s+/g, " ").trim(), SPOKEN);
  } finally { stop(); }
});

test("TRANSCRIPT_KEEPS_UP: a socket closing mid-sentence commits the finals once and leaves no stale live text", () => {
  const send = liveMeeting();
  try {
    send([{ text: " the merchant", is_final: true }, { text: " code goes", is_final: true }, { text: " in the bo", is_final: false }]);
    assert.match(provider.liveTranscriptText(), /the merchant code goes in the bo/);
    provider.closeStreamingSocket("test-reconnect");
    const after = provider.liveTranscriptText().replace(/\s+/g, " ").trim();
    assert.equal(after, "the merchant code goes", "finals committed once; the dead non-final tail is gone");
    assert.equal(state.sonioxNonFinalText, "");
  } finally { stop(); }
});

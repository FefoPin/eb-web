"use strict";

// A meeting nobody is in must not stay "recording" forever.
//
// Found 2026-09-03: a session started at 12:00 was still recording two and a
// half hours later, holding 1.5 seconds of audio, with none since. The mobile
// engine grew this protection after the 370-minute sessions; the HTTP side
// never did — its watchdog only restarted the capture process, which it would
// have kept doing indefinitely.
//
// The second cost was invisible: the launcher refuses to restart the provider
// while a meeting is recording, to protect a live transcript. A stuck flag
// therefore blocked every code-change restart, permanently — which is exactly
// how a provider ends up running four-day-old code.

process.env.G2_MEETING_SPAWN_CAPTURE = "0";
process.env.G2_STREAMING_STT = "0";

const test = require("node:test");
const assert = require("node:assert/strict");
const provider = require("./g2_static_provider.js");

const ABANDON_MS = Number(process.env.G2_WATCHDOG_ABANDON_MS || 1800000);

function recordingSince(startedMsAgo, lastAudioMsAgo) {
  provider.resetMeetingSession();
  provider.meetingSession.recording = true;
  provider.meetingSession.sessionId = "watchdog-test";
  provider.meetingSession.startedAt = new Date(Date.now() - startedMsAgo).toISOString();
  provider.setLastAudioChunkAtForTests(lastAudioMsAgo === null ? null : Date.now() - lastAudioMsAgo);
}

test("a meeting with no audio for over half an hour is finalised", async () => {
  recordingSince(3 * 60 * 60 * 1000, ABANDON_MS + 60_000);
  await provider.meetingWatchdogTick();
  assert.equal(provider.meetingSession.recording, false, "the abandoned session must be ended");
});

test("a meeting that is merely quiet is left alone", () => {
  // A real meeting delivers frames continuously even when the room is silent,
  // so recent frames mean somebody is still there however little is said.
  recordingSince(4 * 60 * 60 * 1000, 20_000);
  provider.meetingWatchdogTick();
  assert.equal(provider.meetingSession.recording, true, "a long meeting with live audio must never be culled");
});

test("a meeting that has only just started is never culled", () => {
  // No audio has arrived yet because it began two seconds ago.
  recordingSince(2_000, null);
  provider.meetingWatchdogTick();
  assert.equal(provider.meetingSession.recording, true);
});

test("a session that never received any audio is still bounded by its start time", async () => {
  // The exact shape of the stuck session: started, one burst, then nothing.
  // Without falling back to startedAt, a meeting that never produced a single
  // frame would have no clock to be judged against and would live forever.
  recordingSince(ABANDON_MS + 120_000, null);
  await provider.meetingWatchdogTick();
  assert.equal(provider.meetingSession.recording, false);
});

test("the watchdog does nothing when no meeting is recording", () => {
  provider.resetMeetingSession();
  provider.meetingSession.recording = false;
  assert.doesNotThrow(() => provider.meetingWatchdogTick());
  assert.equal(provider.meetingSession.recording, false);
});

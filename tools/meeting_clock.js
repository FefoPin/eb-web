"use strict";

/**
 * The meeting clock.
 *
 * The dashboard used to compute elapsed time as
 *
 *     durationBaseSec = status.totalDurationSec || 0
 *     durationBaseAtMs = Date.now()                    // re-stamped every poll
 *     elapsed = durationBaseSec + (Date.now() - durationBaseAtMs) / 1000
 *
 * `totalDurationSec` counts *seconds of audio handed to the batch Whisper
 * fallback*. When Soniox streaming owns transcription — the normal case —
 * `transcribePendingAudio()` returns early and that counter is never
 * incremented, so it stays at exactly 0 for the whole meeting. And because
 * `durationBaseAtMs` was re-stamped on every 2-second status poll, the wall
 * clock term never got a chance to grow either. The timer therefore sat near
 * zero and jumped around with STT state: it was measuring the STT stream, not
 * the meeting.
 *
 * A meeting's duration belongs to the meeting. This clock is owned by the
 * meeting session and knows nothing about STT sessions, sockets, languages,
 * translation, or copilots — none of them can reach it.
 */

const STATES = Object.freeze({
  IDLE: "idle",
  RUNNING: "running",
  PAUSED: "paused",
  ENDED: "ended",
});

class MeetingClock {
  constructor() {
    this.reset();
  }

  reset() {
    this.startedAtMs = null;
    this.endedAtMs = null;
    this.pausedAtMs = null;
    this.totalPausedMs = 0;
    return this;
  }

  get state() {
    if (this.endedAtMs !== null) return STATES.ENDED;
    if (this.pausedAtMs !== null) return STATES.PAUSED;
    if (this.startedAtMs !== null) return STATES.RUNNING;
    return STATES.IDLE;
  }

  get running() {
    return this.state === STATES.RUNNING;
  }

  /**
   * Start the meeting. Idempotent on purpose: a second `start` while already
   * running is a no-op rather than a reset, so a duplicated control message or a
   * reconnecting client can never zero the timer.
   */
  start(now = Date.now()) {
    if (this.startedAtMs !== null && this.endedAtMs === null) {
      // Resume rather than restart.
      if (this.pausedAtMs !== null) return this.resume(now);
      return this;
    }
    this.startedAtMs = now;
    this.endedAtMs = null;
    this.pausedAtMs = null;
    this.totalPausedMs = 0;
    return this;
  }

  pause(now = Date.now()) {
    if (this.startedAtMs === null || this.endedAtMs !== null || this.pausedAtMs !== null) return this;
    this.pausedAtMs = now;
    return this;
  }

  resume(now = Date.now()) {
    if (this.pausedAtMs === null) return this;
    this.totalPausedMs += Math.max(0, now - this.pausedAtMs);
    this.pausedAtMs = null;
    return this;
  }

  stop(now = Date.now()) {
    if (this.startedAtMs === null) return this;
    if (this.pausedAtMs !== null) this.resume(now);
    if (this.endedAtMs === null) this.endedAtMs = now;
    return this;
  }

  /**
   * Elapsed meeting time. Paused time is excluded, which is the semantic the
   * product already implies: the header reads "Paused" and the number stops.
   * Wall-clock-since-start remains available as `wallClockMs()` for the export.
   */
  elapsedMs(now = Date.now()) {
    if (this.startedAtMs === null) return 0;
    const end = this.endedAtMs !== null ? this.endedAtMs : (this.pausedAtMs !== null ? this.pausedAtMs : now);
    return Math.max(0, end - this.startedAtMs - this.totalPausedMs);
  }

  wallClockMs(now = Date.now()) {
    if (this.startedAtMs === null) return 0;
    const end = this.endedAtMs !== null ? this.endedAtMs : now;
    return Math.max(0, end - this.startedAtMs);
  }

  elapsedSec(now = Date.now()) {
    return Math.floor(this.elapsedMs(now) / 1000);
  }

  /**
   * Serialized form. This is what travels in the status payload and what a
   * refreshed browser rebuilds its timer from, so a reload shows the real
   * meeting duration instead of restarting at 00:00.
   */
  toJSON(now = Date.now()) {
    return {
      state: this.state,
      startedAt: this.startedAtMs === null ? null : new Date(this.startedAtMs).toISOString(),
      startedAtMs: this.startedAtMs,
      endedAt: this.endedAtMs === null ? null : new Date(this.endedAtMs).toISOString(),
      pausedAt: this.pausedAtMs === null ? null : new Date(this.pausedAtMs).toISOString(),
      totalPausedMs: this.totalPausedMs,
      elapsedMs: this.elapsedMs(now),
      elapsedSec: this.elapsedSec(now),
      // Lets a client correct for clock skew and for the age of the snapshot
      // instead of assuming the payload arrived instantly.
      serverNowMs: now,
    };
  }

  /** Rebuild from a persisted snapshot after a crash or a service restart. */
  restore(data = {}) {
    if (!data || typeof data !== "object") return this;
    const started = data.startedAtMs ?? (data.startedAt ? Date.parse(data.startedAt) : null);
    const ended = data.endedAtMs ?? (data.endedAt ? Date.parse(data.endedAt) : null);
    const paused = data.pausedAtMs ?? (data.pausedAt ? Date.parse(data.pausedAt) : null);
    this.startedAtMs = Number.isFinite(started) ? started : null;
    this.endedAtMs = Number.isFinite(ended) ? ended : null;
    this.pausedAtMs = Number.isFinite(paused) ? paused : null;
    this.totalPausedMs = Number.isFinite(Number(data.totalPausedMs)) ? Number(data.totalPausedMs) : 0;
    return this;
  }
}

module.exports = { MeetingClock, MEETING_CLOCK_STATES: STATES };

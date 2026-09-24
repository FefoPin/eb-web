"use strict";

/**
 * Voice activity gate for the live meeting stream, plus the speech timeline the
 * rest of the pipeline uses as *audio evidence*.
 *
 * Two jobs, deliberately in one place because they must share one clock:
 *
 * 1. GATING. A streaming STT model that is handed silence does not return
 *    nothing — it returns its most likely short utterance, in whichever of its
 *    ~60 languages fits the noise best. That is where "Hallo!", "Szybciej!" and
 *    "Buon giorno." came from: nobody spoke, but the provider was still being
 *    asked to decode. The cheapest correct fix is to stop asking.
 *
 * 2. EVIDENCE. The old pipeline judged a finalized segment against
 *    `meetingSession.lastAudioLevel` — the level of the audio arriving *right
 *    now*. Provider finals lag their audio by 1-2 s, so at every turn boundary
 *    the evidence was exactly backwards: real speech that ended a moment ago was
 *    judged against fresh silence (and suppressed), while a hallucination
 *    produced during silence was judged against the tail of real speech (and
 *    kept). This module records speech runs on the *provider stream clock* —
 *    the same clock the provider stamps its tokens with — so a segment can be
 *    matched against the audio it actually came from.
 *
 * The provider stream clock counts only audio we forwarded. Because gating
 * removes silence, that clock drifts away from wall clock, which is fine and
 * intended: token timestamps and the speech timeline share it exactly.
 */

const SAMPLE_RATE = 16000;
const BYTES_PER_SAMPLE = 2;

function meanAmplitude(buffer, offset = 0, length = buffer.length) {
  const end = Math.min(buffer.length, offset + length);
  const samples = Math.floor((end - offset) / BYTES_PER_SAMPLE);
  if (samples <= 0) return 0;
  let sum = 0;
  for (let i = 0; i < samples; i += 1) sum += Math.abs(buffer.readInt16LE(offset + i * BYTES_PER_SAMPLE));
  return sum / samples;
}

function bytesToMs(bytes, sampleRate = SAMPLE_RATE) {
  return (bytes / BYTES_PER_SAMPLE) * 1000 / sampleRate;
}

function msToBytes(ms, sampleRate = SAMPLE_RATE) {
  return Math.max(0, Math.round(ms * sampleRate / 1000)) * BYTES_PER_SAMPLE;
}

const DEFAULTS = Object.freeze({
  enabled: true,
  frameMs: 20,
  speechAmplitude: 60,
  silenceAmplitude: 35,
  noiseFloorFactor: 2.5,
  noiseFloorAdaptMs: 3000,
  minSpeechMs: 120,
  hangoverMs: 700,
  prerollMs: 400,
  keepAliveSilenceMs: 5000,
  // Emitted when the gate closes so the provider sees a real pause and
  // endpoints the utterance. Without it the provider receives one unbroken
  // stream of concatenated speech and may hold tokens non-final indefinitely.
  closeSilenceMs: 400,
  // How long the gate must STAY closed before that silence block is sent.
  // Without it a quiet stretch inside a sentence (a far-end speaker through
  // loopback, a hesitation) expired the hangover, the gate injected 400 ms of
  // zeros mid-sentence and reopened 50 ms later. The provider endpointed on the
  // zeros every time: on 2026-09-23 a 48-minute interview had 304 gate closes,
  // 237 of them followed by speech within 1 s, and Soniox turned the candidate's
  // answers into "In my. Career. I started at." fragments. A close that speech
  // interrupts inside this window is undone: the real audio held back is
  // replayed and the provider hears one continuous utterance.
  closeConfirmMs: 1000,
  // Bound on retained timeline runs. Evidence lookups only ever touch the
  // recent past; this keeps a 2-hour meeting from growing without limit.
  maxRuns: 20000,
});

class MeetingVad {
  constructor(options = {}) {
    this.config = { ...DEFAULTS, ...options };
    this.sampleRate = Number(options.sampleRate) || SAMPLE_RATE;
    this.frameBytes = Math.max(BYTES_PER_SAMPLE, msToBytes(this.config.frameMs, this.sampleRate));
    this.reset();
  }

  reset() {
    this.carry = Buffer.alloc(0);
    this.preroll = [];
    this.prerollBytes = 0;
    this.open = false;
    this.candidateSpeechMs = 0;
    this.hangoverRemainingMs = 0;
    // Tentative close: the hangover expired but the utterance boundary has not
    // been confirmed yet (see `closeConfirmMs`).
    this.closing = false;
    this.closingMs = 0;
    this.closingFrames = [];
    this.noiseFloor = null;
    // Provider stream clock: milliseconds of audio actually forwarded.
    this.streamMs = 0;
    this.runs = [];
    this.msSinceKeepAlive = 0;
    this.pushSpeechBytes = 0;
    this.stats = {
      framesIn: 0,
      framesForwarded: 0,
      framesGated: 0,
      speechMs: 0,
      gatedMs: 0,
      openings: 0,
      // Closes undone because speech resumed inside `closeConfirmMs`.
      resumes: 0,
      keepAliveFrames: 0,
    };
  }

  get prerollBytesTarget() {
    return msToBytes(this.config.prerollMs, this.sampleRate);
  }

  /**
   * Update the adaptive noise floor.
   *
   * Asymmetric on purpose: it falls quickly toward a new quiet level and rises
   * slowly, so a loud passage cannot drag the floor up and gate the speaker
   * out. It is also hard-capped (see `noiseFloorCeiling`) — the adaptive term
   * may only ever RAISE the bar in a noisy room, never far enough to reject
   * ordinary speech.
   *
   * The first frame seeds the floor at the quiet end rather than at whatever
   * happened to arrive: a meeting that opens mid-sentence used to seed it at
   * speech level (~900), pushing the open threshold to ~2250 and gating the
   * speaker out entirely.
   */
  updateNoiseFloor(amplitude, frameMs) {
    const ceiling = this.noiseFloorCeiling();
    if (this.noiseFloor === null) {
      this.noiseFloor = Math.min(amplitude, this.config.silenceAmplitude);
      return;
    }
    const slow = Math.min(1, frameMs / Math.max(frameMs, this.config.noiseFloorAdaptMs));
    const alpha = amplitude > this.noiseFloor ? slow : slow * 8;
    this.noiseFloor = Math.min(ceiling, this.noiseFloor + (amplitude - this.noiseFloor) * alpha);
  }

  noiseFloorCeiling() {
    return this.config.speechAmplitude;
  }

  /** Threshold to OPEN the gate: absolute floor and adaptive floor must both pass. */
  openThreshold() {
    const adaptive = this.noiseFloor === null ? 0 : this.noiseFloor * this.config.noiseFloorFactor;
    return Math.max(this.config.speechAmplitude, adaptive);
  }

  /** Threshold to STAY open. Lower than the open threshold on purpose: a single
   *  threshold clips the quiet tail off every sentence. */
  closeThreshold() {
    const adaptive = this.noiseFloor === null ? 0 : this.noiseFloor * this.config.noiseFloorFactor * 0.6;
    return Math.max(this.config.silenceAmplitude, adaptive);
  }

  recordRun(speech, durationMs, amplitude) {
    if (durationMs <= 0) return;
    const last = this.runs[this.runs.length - 1];
    if (last && last.speech === speech) {
      const totalMs = last.endMs - last.startMs + durationMs;
      last.meanAmplitude = ((last.meanAmplitude * (last.endMs - last.startMs)) + (amplitude * durationMs)) / Math.max(1, totalMs);
      last.peakAmplitude = Math.max(last.peakAmplitude, amplitude);
      last.endMs += durationMs;
      return;
    }
    this.runs.push({
      speech,
      startMs: this.streamMs - durationMs,
      endMs: this.streamMs,
      meanAmplitude: amplitude,
      peakAmplitude: amplitude,
    });
    if (this.runs.length > this.config.maxRuns) this.runs.splice(0, this.runs.length - this.config.maxRuns);
  }

  /** Forward `buffer` to the provider clock and timeline as `speech` audio. */
  emit(out, buffer, speech, amplitude) {
    if (!buffer || !buffer.length) return;
    out.push(buffer);
    const durationMs = bytesToMs(buffer.length, this.sampleRate);
    this.streamMs += durationMs;
    this.recordRun(speech, durationMs, amplitude);
    if (speech) this.stats.speechMs += durationMs;
    // Per-push tally of how much of what we forwarded was MEASURED speech, as
    // opposed to hangover tail, close silence or keep-warm silence. The stall
    // watchdog downstream needs that distinction: bytes on the wire are not
    // evidence that anybody spoke.
    this.pushSpeechBytes += speech ? buffer.length : 0;
  }

  silenceBuffer(ms) {
    return Buffer.alloc(msToBytes(ms, this.sampleRate));
  }

  clearClosing() {
    this.closing = false;
    this.closingMs = 0;
    this.closingFrames = [];
  }

  /** Immediate close (closeConfirmMs = 0): the trailing frame is still
   *  forwarded, then a block of true digital silence gives the provider the
   *  pause it needs to endpoint the utterance. */
  closeNow(out, frame, amplitude, result) {
    this.emit(out, frame, false, amplitude);
    this.stats.framesForwarded += 1;
    const closeSilence = this.silenceBuffer(this.config.closeSilenceMs);
    if (closeSilence.length) this.emit(out, closeSilence, false, 0);
    result.closed = true;
    this.msSinceKeepAlive = 0;
  }

  /**
   * Feed captured PCM. Returns what should be sent to the provider, plus the
   * gate state for observability.
   *
   * When the gate is disabled everything is forwarded and the whole stream is
   * recorded as speech, which restores the pre-fix behaviour exactly.
   */
  push(chunk) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk || []);
    this.pushSpeechBytes = 0;
    const streamStartMs = this.streamMs;
    const result = {
      forward: null,
      speech: this.open,
      opened: false,
      closed: false,
      resumed: false,
      amplitude: 0,
      noiseFloor: this.noiseFloor,
      streamMs: this.streamMs,
      streamStartMs,
      speechBytes: 0,
      gatedMs: 0,
    };
    if (!buffer.length) return result;

    if (!this.config.enabled) {
      const amplitude = meanAmplitude(buffer);
      const out = [];
      this.emit(out, buffer, true, amplitude);
      result.forward = buffer;
      result.speech = true;
      result.amplitude = amplitude;
      result.streamMs = this.streamMs;
      result.speechBytes = this.pushSpeechBytes;
      return result;
    }

    const input = this.carry.length ? Buffer.concat([this.carry, buffer]) : buffer;
    const frameCount = Math.floor(input.length / this.frameBytes);
    this.carry = input.subarray(frameCount * this.frameBytes);

    const out = [];
    let amplitudeSum = 0;
    const frameMs = bytesToMs(this.frameBytes, this.sampleRate);

    for (let index = 0; index < frameCount; index += 1) {
      const frame = input.subarray(index * this.frameBytes, (index + 1) * this.frameBytes);
      const amplitude = meanAmplitude(frame);
      amplitudeSum += amplitude;
      this.stats.framesIn += 1;

      if (!this.open) {
        // Adapt the noise floor only while closed — otherwise loud speech would
        // drag the floor up and gate the speaker out mid-sentence.
        this.updateNoiseFloor(amplitude, frameMs);

        if (amplitude >= this.openThreshold()) {
          this.candidateSpeechMs += frameMs;
        } else {
          // A lone loud frame (key click, door) does not survive minSpeechMs.
          this.candidateSpeechMs = 0;
        }

        if (this.candidateSpeechMs >= this.config.minSpeechMs && this.closing) {
          // Speech resumed before the close was confirmed: it was a pause
          // inside the utterance, not its end. Replay the held-back audio so
          // the provider hears it continuously, and send no boundary.
          this.open = true;
          this.hangoverRemainingMs = this.config.hangoverMs;
          this.candidateSpeechMs = 0;
          this.stats.resumes += 1;
          result.resumed = true;
          const held = Buffer.concat(this.closingFrames);
          this.clearClosing();
          if (held.length) this.emit(out, held, false, meanAmplitude(held));
          this.stats.framesForwarded += Math.round(bytesToMs(held.length, this.sampleRate) / frameMs);
          this.msSinceKeepAlive = 0;
        } else if (this.candidateSpeechMs >= this.config.minSpeechMs) {
          this.open = true;
          this.hangoverRemainingMs = this.config.hangoverMs;
          this.candidateSpeechMs = 0;
          this.stats.openings += 1;
          result.opened = true;
          // Replay pre-roll so the first syllable is not lost to the gate. This
          // is why gating adds no onset latency.
          if (this.preroll.length) {
            const preroll = Buffer.concat(this.preroll);
            this.emit(out, preroll, true, meanAmplitude(preroll));
          }
          this.preroll = [];
          this.prerollBytes = 0;
          this.msSinceKeepAlive = 0;
        }
      } else if (amplitude >= this.closeThreshold()) {
        this.hangoverRemainingMs = this.config.hangoverMs;
      } else {
        this.hangoverRemainingMs -= frameMs;
        if (this.hangoverRemainingMs <= 0) {
          this.open = false;
          if (this.config.closeConfirmMs > 0) {
            this.closing = true;
            this.closingMs = 0;
            this.closingFrames = [];
          } else {
            this.closeNow(out, frame, amplitude, result);
            continue;
          }
        }
      }

      if (this.open) {
        // Forwarding and speech-measurement are separate decisions. The
        // hangover deliberately forwards the quiet tail of a turn so the
        // provider hears the whole sentence, but the timeline must record what
        // was actually MEASURED — otherwise up to `hangoverMs` of silence after
        // every turn would count as audio evidence, and a hallucination landing
        // there would look fully corroborated.
        this.emit(out, frame, amplitude >= this.closeThreshold(), amplitude);
        this.stats.framesForwarded += 1;
      } else if (this.closing) {
        // Held back, not forwarded: if speech resumes these frames are
        // replayed; if it does not, they were the silence after the turn.
        this.closingFrames.push(Buffer.from(frame));
        this.closingMs += frameMs;
        // An onset already under way at the deadline is allowed to finish
        // proving itself (at most minSpeechMs more) before the boundary is sent.
        if (this.closingMs >= this.config.closeConfirmMs && this.candidateSpeechMs === 0) {
          const held = this.closingFrames;
          this.clearClosing();
          const closeSilence = this.silenceBuffer(this.config.closeSilenceMs);
          if (closeSilence.length) this.emit(out, closeSilence, false, 0);
          result.closed = true;
          this.msSinceKeepAlive = 0;
          // The tail of the held audio is the pre-roll for the next onset.
          for (const heldFrame of held) {
            this.preroll.push(heldFrame);
            this.prerollBytes += heldFrame.length;
          }
          while (this.prerollBytes > this.prerollBytesTarget && this.preroll.length > 1) {
            this.prerollBytes -= this.preroll.shift().length;
          }
        }
      } else {
        this.stats.framesGated += 1;
        this.stats.gatedMs += frameMs;
        result.gatedMs += frameMs;
        this.preroll.push(Buffer.from(frame));
        this.prerollBytes += frame.length;
        while (this.prerollBytes > this.prerollBytesTarget && this.preroll.length > 1) {
          this.prerollBytes -= this.preroll.shift().length;
        }
        // Keep the provider socket warm with real digital silence rather than
        // with room noise: zeros carry no phonetic content to hallucinate on.
        this.msSinceKeepAlive += frameMs;
        if (this.config.keepAliveSilenceMs > 0 && this.msSinceKeepAlive >= this.config.keepAliveSilenceMs) {
          this.msSinceKeepAlive = 0;
          this.stats.keepAliveFrames += 1;
          this.emit(out, this.silenceBuffer(this.config.frameMs), false, 0);
        }
      }
    }

    result.forward = out.length ? Buffer.concat(out) : null;
    result.speech = this.open;
    result.amplitude = frameCount ? amplitudeSum / frameCount : 0;
    result.noiseFloor = this.noiseFloor;
    result.streamMs = this.streamMs;
    result.speechBytes = this.pushSpeechBytes;
    return result;
  }

  /**
   * Audio evidence for a provider-stamped segment.
   *
   * `coverage` is the fraction of the segment's time range that the gate
   * classified as speech. A finalized segment produced from real speech scores
   * near 1.0; a hallucination emitted while the gate was closed scores 0.
   *
   * When the provider gives no usable timestamps, `known` is false and the
   * caller must fall back to a non-destructive default (keep the text) rather
   * than guessing.
   */
  evidenceForWindow(startMs, endMs) {
    const from = Number(startMs);
    const to = Number(endMs);
    if (!Number.isFinite(from) || !Number.isFinite(to) || to <= from) {
      return { known: false, coverage: 0, speechMs: 0, spanMs: 0, peakAmplitude: 0, meanAmplitude: 0 };
    }
    let speechMs = 0;
    let weightedAmplitude = 0;
    let peak = 0;
    let covered = 0;
    for (const run of this.runs) {
      if (run.endMs <= from) continue;
      if (run.startMs >= to) break;
      const overlap = Math.min(run.endMs, to) - Math.max(run.startMs, from);
      if (overlap <= 0) continue;
      covered += overlap;
      weightedAmplitude += run.meanAmplitude * overlap;
      peak = Math.max(peak, run.peakAmplitude);
      if (run.speech) speechMs += overlap;
    }
    const spanMs = to - from;
    return {
      known: covered > 0,
      coverage: spanMs > 0 ? speechMs / spanMs : 0,
      speechMs,
      spanMs,
      peakAmplitude: peak,
      meanAmplitude: covered > 0 ? weightedAmplitude / covered : 0,
    };
  }

  /** Evidence for "the audio around now", used when the provider gave no timestamps. */
  evidenceForRecent(windowMs = 3000) {
    return this.evidenceForWindow(Math.max(0, this.streamMs - windowMs), this.streamMs);
  }

  snapshot() {
    return {
      enabled: this.config.enabled,
      open: this.open,
      streamMs: Math.round(this.streamMs),
      noiseFloor: this.noiseFloor === null ? null : Math.round(this.noiseFloor * 10) / 10,
      openThreshold: Math.round(this.openThreshold()),
      runs: this.runs.length,
      ...this.stats,
      speechMs: Math.round(this.stats.speechMs),
      gatedMs: Math.round(this.stats.gatedMs),
      gatedRatio: this.stats.framesIn ? Math.round((this.stats.framesGated / this.stats.framesIn) * 1000) / 1000 : 0,
    };
  }
}

module.exports = { MeetingVad, meanAmplitude, bytesToMs, msToBytes, VAD_DEFAULTS: DEFAULTS };

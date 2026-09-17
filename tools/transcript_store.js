"use strict";

/**
 * The canonical transcript.
 *
 * The old pipeline represented the transcript as two mutable strings
 * (`transcriptText`, capped at 5000 chars, and `fullTranscriptText`) plus an
 * array of speaker segments that `appendSpeakerSegment` mutated in place. There
 * was no concept of "committed", so nothing in the system could promise that a
 * finalized sentence would still be there a minute later.
 *
 * This module makes that promise structurally:
 *
 *   - `finalSegments` is append-only. A committed segment's `text` is never
 *     rewritten by later provider output. The only in-place changes allowed are
 *     the narrow, traceable ones from §14 (punctuation repair, exact-duplicate
 *     collapse, speaker enrichment) and each one is recorded in the segment's
 *     `revisions` array.
 *   - `activePartial` is the single mutable cell. A provider hypothesis can only
 *     ever replace *it*.
 *   - Every discarded input leaves a reason code. Nothing is dropped silently.
 *
 * Long turns are handled by stable-prefix committing (§15/§16): once an
 * utterance is long enough to be at risk, words that have survived several
 * consecutive provider hypotheses are committed as their own segment and only
 * the unstable tail stays mutable. A speaker can then talk for five minutes
 * without any of it depending on the provider eventually deciding to endpoint.
 */

const { normalizeToSupported } = require("./transcription_config");

const REASONS = Object.freeze({
  KEEP_REAL_SPEECH: "KEEP_REAL_SPEECH",
  KEEP_UNCERTAIN: "KEEP_UNCERTAIN",
  DROP_EMPTY: "DROP_EMPTY",
  DROP_STALE_SESSION: "DROP_STALE_SESSION",
  DROP_PROVIDER_DUPLICATE: "DROP_PROVIDER_DUPLICATE",
  DROP_RECONNECT_REPLAY: "DROP_RECONNECT_REPLAY",
  DROP_ALREADY_COMMITTED_PREFIX: "DROP_ALREADY_COMMITTED_PREFIX",
  REVISION_PUNCTUATION: "REVISION_PUNCTUATION",
  REVISION_PROVIDER_REVISED_STABLE_PREFIX: "REVISION_PROVIDER_REVISED_STABLE_PREFIX",
});

const SOURCES = Object.freeze({
  PROVIDER_FINAL: "provider_final",
  STABLE_PREFIX: "stable_prefix",
  UTTERANCE_TIMEOUT: "utterance_timeout",
});

function clean(value) {
  return String(value == null ? "" : value).replace(/\s+/g, " ").trim();
}

function normalizeForCompare(value) {
  return clean(value)
    .toLowerCase()
    .normalize("NFD")
    .replace(/[̀-ͯ]/g, "")
    .replace(/[^\p{L}\p{N} ]/gu, "")
    .trim();
}

function words(value) {
  const text = clean(value);
  return text ? text.split(" ") : [];
}

function commonPrefixLength(a, b) {
  const limit = Math.min(a.length, b.length);
  let index = 0;
  while (index < limit && a[index] === b[index]) index += 1;
  return index;
}

const DEFAULTS = Object.freeze({
  stablePrefix: true,
  stablePrefixUpdates: 3,
  stablePrefixTailWords: 4,
  // Short sentences ride the ordinary final path, which carries zero revision
  // risk. Stable-prefix committing only engages once an utterance is long
  // enough that waiting for an endpoint is the bigger danger.
  stablePrefixMinWords: 40,
  maxUtteranceMs: 15000,
  // A repeat of the same words inside this window with an overlapping time
  // range is a provider replay. Outside it, a speaker simply repeated
  // themselves and the transcript must show both.
  replayWindowMs: 20000,
  segmentWindow: 150,
});

let sequence = 0;

class TranscriptStore {
  constructor(options = {}) {
    this.config = { ...DEFAULTS, ...options };
    this.reset();
  }

  reset(meetingSessionId = null) {
    this.meetingSessionId = meetingSessionId;
    this.finalSegments = [];
    this.activePartial = null;
    this.utterance = this.newUtterance();
    this.seenProviderSegmentIds = new Set();
    this.metrics = {
      committed: 0,
      committedStablePrefix: 0,
      droppedEmpty: 0,
      droppedProviderDuplicate: 0,
      droppedReconnectReplay: 0,
      droppedStaleSession: 0,
      droppedAlreadyCommittedPrefix: 0,
      providerRevisedStablePrefix: 0,
      punctuationRepairs: 0,
      partialUpdates: 0,
    };
    return this;
  }

  newUtterance() {
    return {
      id: `utt-${++sequence}`,
      startedAtMs: null,
      committedWords: [],
      previousWords: [],
      stableCounts: [],
    };
  }

  // -------------------------------------------------------------------------
  // Partial hypotheses
  // -------------------------------------------------------------------------

  /**
   * Replace the active partial. Returns any segment that stable-prefix
   * committing decided was now durable enough to leave the mutable cell.
   *
   * NOTE: this touches `activePartial` and may APPEND to `finalSegments`. It can
   * never modify or remove an existing final segment.
   */
  applyPartial(text, meta = {}) {
    const partial = clean(text);
    const now = Number(meta.now) || Date.now();
    const result = { changed: false, committed: [], partial: "" };
    if (!partial) {
      if (this.activePartial) { this.activePartial = null; result.changed = true; }
      return result;
    }
    this.metrics.partialUpdates += 1;
    if (this.utterance.startedAtMs === null) this.utterance.startedAtMs = now;

    const incoming = words(partial);
    const alreadyCommitted = this.utterance.committedWords.length;

    // Stable-prefix committing is only sound when the provider's partials are
    // CUMULATIVE — i.e. each hypothesis is the whole utterance so far, so the
    // eventual final extends what we already committed and the prefix can be
    // subtracted. Soniox sends the opposite: its `is_final` tokens accumulate in
    // the provider buffer and the partial carries only the still-unstable tail,
    // which is NOT a prefix of the final. Chunking that tail and then committing
    // the final would put the same words in twice. Callers must declare the
    // protocol rather than let this guess (§17).
    const cumulative = meta.cumulativePartials !== false;
    // Committing without knowing the audio was speech would route text around
    // the hallucination gate that the final path applies.
    const audioBacked = meta.speechEvidence ? meta.speechEvidence.known !== true || meta.speechEvidence.coverage > 0 : true;

    if (this.config.stablePrefix && cumulative && audioBacked) {
      const previous = this.utterance.previousWords;
      const shared = commonPrefixLength(previous, incoming);
      const counts = this.utterance.stableCounts;
      for (let index = 0; index < incoming.length; index += 1) {
        counts[index] = index < shared ? (counts[index] || 0) + 1 : 0;
      }
      counts.length = incoming.length;
      this.utterance.previousWords = incoming;

      const forced = this.utterance.startedAtMs !== null
        && now - this.utterance.startedAtMs >= this.config.maxUtteranceMs;
      const eligible = incoming.length >= this.config.stablePrefixMinWords || forced;

      if (eligible) {
        // Never commit into the tail the provider is still revising.
        const ceiling = Math.max(0, incoming.length - this.config.stablePrefixTailWords);
        let stableUpTo = 0;
        while (stableUpTo < ceiling && (counts[stableUpTo] || 0) >= this.config.stablePrefixUpdates) {
          stableUpTo += 1;
        }
        if (stableUpTo > alreadyCommitted) {
          const chunk = incoming.slice(alreadyCommitted, stableUpTo).join(" ");
          const segment = this.appendSegment(chunk, {
            ...meta,
            now,
            source: forced ? SOURCES.UTTERANCE_TIMEOUT : SOURCES.STABLE_PREFIX,
            utteranceId: this.utterance.id,
          });
          if (segment) {
            this.utterance.committedWords = incoming.slice(0, stableUpTo);
            this.metrics.committedStablePrefix += 1;
            if (forced) this.utterance.startedAtMs = now;
            result.committed.push(segment);
          }
        }
      }
    }

    const tail = words(partial).slice(this.utterance.committedWords.length).join(" ");
    const next = tail
      ? { id: this.utterance.id, text: tail, updatedAt: new Date(now).toISOString(), speakerLabel: meta.speakerLabel || null }
      : null;
    const changed = (next?.text || "") !== (this.activePartial?.text || "");
    this.activePartial = next;
    result.changed = changed || result.committed.length > 0;
    result.partial = next?.text || "";
    return result;
  }

  // -------------------------------------------------------------------------
  // Finals
  // -------------------------------------------------------------------------

  /**
   * Commit a provider final. Clears only the partial belonging to this
   * utterance; every previously committed segment is untouched by construction.
   */
  commitFinal(text, meta = {}) {
    const incoming = clean(text);
    const now = Number(meta.now) || Date.now();
    if (!incoming) {
      this.metrics.droppedEmpty += 1;
      return { committed: false, reason: REASONS.DROP_EMPTY, segment: null };
    }
    if (meta.meetingSessionId !== undefined && meta.meetingSessionId !== null
      && this.meetingSessionId !== null && meta.meetingSessionId !== this.meetingSessionId) {
      this.metrics.droppedStaleSession += 1;
      return { committed: false, reason: REASONS.DROP_STALE_SESSION, segment: null };
    }

    // Strip whatever stable-prefix committing already made durable for this
    // utterance, so the final does not re-emit those words.
    let remainder = incoming;
    const committedWords = this.utterance.committedWords;
    if (committedWords.length) {
      const finalWords = words(incoming);
      const shared = commonPrefixLength(committedWords, finalWords);
      if (shared < committedWords.length) {
        // The provider revised words we already committed. Data safety wins:
        // the committed segment stays, we note the revision, and we only add
        // the part of the final that is genuinely new.
        this.metrics.providerRevisedStablePrefix += 1;
        const owner = [...this.finalSegments].reverse()
          .find((segment) => segment.utteranceId === this.utterance.id);
        if (owner) {
          owner.revisions.push({
            at: new Date(now).toISOString(),
            reason: REASONS.REVISION_PROVIDER_REVISED_STABLE_PREFIX,
            providerText: incoming,
          });
        }
      }
      remainder = finalWords.slice(shared).join(" ");
      if (!remainder) {
        this.metrics.droppedAlreadyCommittedPrefix += 1;
        this.clearUtterance(now);
        return { committed: false, reason: REASONS.DROP_ALREADY_COMMITTED_PREFIX, segment: null };
      }
    }

    const duplicate = this.findDuplicate(remainder, meta, now);
    if (duplicate) {
      this.metrics[duplicate.reason === REASONS.DROP_PROVIDER_DUPLICATE
        ? "droppedProviderDuplicate" : "droppedReconnectReplay"] += 1;
      this.clearUtterance(now);
      return { committed: false, reason: duplicate.reason, segment: duplicate.segment };
    }

    const segment = this.appendSegment(remainder, {
      ...meta,
      now,
      source: meta.source || SOURCES.PROVIDER_FINAL,
      utteranceId: this.utterance.id,
    });
    this.clearUtterance(now);
    return { committed: Boolean(segment), reason: REASONS.KEEP_REAL_SPEECH, segment };
  }

  clearUtterance(now = Date.now()) {
    this.activePartial = null;
    this.utterance = this.newUtterance();
    this.utterance.startedAtMs = null;
    return now;
  }

  /**
   * Provider replays after a reconnect look exactly like a legitimate repeat,
   * except that they carry the same text over an OVERLAPPING time range. A
   * speaker who repeats themselves does so at a different time. That is the only
   * distinction we are allowed to draw — never text similarity alone (§30).
   */
  findDuplicate(text, meta, now) {
    const providerSegmentId = meta.providerSegmentId ? String(meta.providerSegmentId) : null;
    if (providerSegmentId) {
      if (this.seenProviderSegmentIds.has(providerSegmentId)) {
        return { reason: REASONS.DROP_PROVIDER_DUPLICATE, segment: null };
      }
      this.seenProviderSegmentIds.add(providerSegmentId);
    }
    const signature = normalizeForCompare(text);
    if (!signature) return null;
    const startMs = Number(meta.startMs);
    const endMs = Number(meta.endMs);
    for (let index = this.finalSegments.length - 1; index >= 0; index -= 1) {
      const segment = this.finalSegments[index];
      if (now - segment.committedAtMs > this.config.replayWindowMs) break;
      if (segment.signature !== signature) continue;
      // Same words inside the replay window. Only a time-range overlap (or a
      // missing range, which a reconnect replay typically has) makes it a
      // replay rather than a genuine repetition.
      if (!Number.isFinite(startMs) || !Number.isFinite(endMs)
        || !Number.isFinite(segment.startMs) || !Number.isFinite(segment.endMs)) {
        return { reason: REASONS.DROP_RECONNECT_REPLAY, segment };
      }
      if (startMs < segment.endMs && endMs > segment.startMs) {
        return { reason: REASONS.DROP_RECONNECT_REPLAY, segment };
      }
    }
    return null;
  }

  appendSegment(text, meta = {}) {
    const value = clean(text);
    if (!value) return null;
    const now = Number(meta.now) || Date.now();
    const segment = Object.seal({
      id: `seg-${++sequence}`,
      utteranceId: meta.utteranceId || null,
      text: value,
      signature: normalizeForCompare(value),
      language: normalizeToSupported(meta.language) || null,
      speakerId: meta.speakerId || "person-unknown",
      speakerLabel: meta.speakerLabel || null,
      // Meeting-clock milliseconds: what the UI orders and renders by.
      elapsedMs: Number.isFinite(Number(meta.elapsedMs)) ? Number(meta.elapsedMs) : null,
      // Provider-clock milliseconds: what audio evidence is looked up by.
      startMs: Number.isFinite(Number(meta.startMs)) ? Number(meta.startMs) : null,
      endMs: Number.isFinite(Number(meta.endMs)) ? Number(meta.endMs) : null,
      startedAt: meta.startedAt || new Date(now).toISOString(),
      endedAt: meta.endedAt || new Date(now).toISOString(),
      committedAtMs: now,
      provider: meta.provider || null,
      providerSessionId: meta.providerSessionId || null,
      confidence: Number.isFinite(Number(meta.confidence)) ? Number(meta.confidence) : null,
      source: meta.source || SOURCES.PROVIDER_FINAL,
      persisted: false,
      revisions: [],
    });
    this.finalSegments.push(segment);
    this.metrics.committed += 1;
    return segment;
  }

  // -------------------------------------------------------------------------
  // Narrow, traceable in-place edits (§14)
  // -------------------------------------------------------------------------

  /** Attach a resolved speaker to an already-committed segment. */
  enrichSpeaker(segmentId, speakerId, speakerLabel) {
    const segment = this.finalSegments.find((item) => item.id === segmentId);
    if (!segment) return false;
    segment.speakerId = speakerId || segment.speakerId;
    segment.speakerLabel = speakerLabel || segment.speakerLabel;
    return true;
  }

  /**
   * Terminal punctuation repair. Explicitly rejects any edit that would change
   * the words — the only thing allowed through is trailing punctuation.
   */
  repairPunctuation(segmentId, repaired) {
    const segment = this.finalSegments.find((item) => item.id === segmentId);
    if (!segment) return false;
    const value = clean(repaired);
    if (!value || value === segment.text) return false;
    if (normalizeForCompare(value) !== segment.signature) return false;
    segment.revisions.push({
      at: new Date().toISOString(),
      reason: REASONS.REVISION_PUNCTUATION,
      from: segment.text,
    });
    segment.text = value;
    this.metrics.punctuationRepairs += 1;
    return true;
  }

  // -------------------------------------------------------------------------
  // Read models
  // -------------------------------------------------------------------------

  /**
   * Group a speaker's consecutive fragments into one readable paragraph.
   *
   * This is a PRESENTATION concern and lives only in the read model. The
   * canonical segments stay immutable atoms — the old pipeline achieved the
   * same visual grouping by mutating the previous committed segment's text in
   * place, which is precisely the operation §14 forbids and precisely how
   * committed speech could be rewritten after the fact.
   *
   * The group carries the id of its FIRST segment, so a growing paragraph keeps
   * a stable key and the browser updates it in place instead of re-inserting.
   */
  static group(segments, { mergeGapMs = 1500, maxChars = 1200 } = {}) {
    const out = [];
    for (const segment of segments) {
      const last = out[out.length - 1];
      const gap = last && Number.isFinite(last.providerEndMs) && Number.isFinite(segment.startMs)
        ? segment.startMs - last.providerEndMs
        : 0;
      const canMerge = last
        && last.speakerId === segment.speakerId
        && gap <= mergeGapMs
        && last.text.length + segment.text.length + 1 <= maxChars;
      if (canMerge) {
        last.text = `${last.text} ${segment.text}`.replace(/\s+/g, " ").trim();
        last.endMs = segment.elapsedMs;
        last.providerEndMs = segment.endMs;
        last.segmentIds.push(segment.id);
        if (!last.language && segment.language) last.language = segment.language;
        continue;
      }
      out.push({
        id: segment.id,
        text: segment.text,
        speakerId: segment.speakerId,
        speakerLabel: segment.speakerLabel,
        startMs: segment.elapsedMs,
        endMs: segment.elapsedMs,
        providerEndMs: segment.endMs,
        language: segment.language,
        provider: segment.provider,
        source: segment.source,
        segmentIds: [segment.id],
      });
    }
    return out;
  }

  /** Bounded window for the wire. The canonical list is never truncated. */
  window(limit = this.config.segmentWindow) {
    const size = Math.max(1, Number(limit) || this.config.segmentWindow);
    return TranscriptStore.group(this.finalSegments.slice(-size));
  }

  fullText() {
    return this.finalSegments.map((segment) => segment.text).join(" ").replace(/\s+/g, " ").trim();
  }

  tailText(chars = 5000) {
    const full = this.fullText();
    return full.length > chars ? full.slice(-chars) : full;
  }

  unpersisted() {
    return this.finalSegments.filter((segment) => !segment.persisted);
  }

  markPersisted(ids) {
    const set = new Set(ids);
    for (const segment of this.finalSegments) if (set.has(segment.id)) segment.persisted = true;
  }

  snapshot() {
    return {
      meetingSessionId: this.meetingSessionId,
      finalCount: this.finalSegments.length,
      chars: this.fullText().length,
      activePartial: this.activePartial ? { ...this.activePartial } : null,
      lastFinalAt: this.finalSegments.length
        ? this.finalSegments[this.finalSegments.length - 1].endedAt
        : null,
      metrics: { ...this.metrics },
    };
  }
}

module.exports = { TranscriptStore, REASONS, SOURCES, normalizeForCompare, commonPrefixLength, TRANSCRIPT_STORE_DEFAULTS: DEFAULTS };

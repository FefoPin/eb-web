"use strict";
// Single source of truth for turning the meeting WebSocket feed into the state
// the dashboard renders. It lives in its own module (and is served to the
// browser verbatim at /v1/meeting/stream-reducer.js) so partial/final
// reconciliation, ordering, de-duplication and session isolation are covered by
// real tests instead of being locked inside an HTML <script> block.
(function (root, factory) {
  const api = factory();
  if (typeof module === "object" && module.exports) module.exports = api;
  else root.MeetingStreamReducer = api;
})(typeof globalThis !== "undefined" ? globalThis : this, function () {

  function createStreamState() {
    return { sessionId: null, segments: [], translationSegments: [], partial: "" };
  }

  function normalizeText(value) {
    return String(value == null ? "" : value).replace(/\s+/g, " ").trim();
  }

  function segmentKey(segment, index) {
    if (segment && segment.id) return String(segment.id);
    // Older payloads carry no id: fall back to a positional key that still
    // distinguishes segments with different start times.
    return `idx-${index}:${segment && segment.startMs != null ? segment.startMs : ""}`;
  }

  // Replace the list with the incoming window, keeping chronological order and
  // dropping any duplicate id. A repeated broadcast of the same window must not
  // grow the transcript, and a segment that arrives out of order must land in
  // its correct slot rather than at the end.
  function normalizeSegments(incoming, existing) {
    const list = Array.isArray(incoming) ? incoming : [];
    const byKey = new Map();
    // `existing` is supplied when the payload is a bounded WINDOW rather than
    // the whole transcript (server sends segmentWindowStart > 0). Segments the
    // client already holds that fall before the window are kept: the server's
    // canonical store is append-only, so anything missing from the window is
    // older history, never a deletion. Without this the client dropped every
    // segment older than the window on each broadcast — which is how a long
    // meeting's transcript appeared to erase itself from the top.
    if (Array.isArray(existing)) {
      existing.forEach((segment, index) => {
        if (!segment || !normalizeText(segment.text)) return;
        byKey.set(segmentKey(segment, index), { segment, order: index });
      });
    }
    const offset = byKey.size;
    list.forEach((segment, index) => {
      if (!segment || !normalizeText(segment.text)) return;
      const key = segmentKey(segment, index);
      // A later copy of the same segment wins: that is how a growing segment
      // (join-to-previous, speaker merge) updates in place.
      byKey.set(key, { segment, order: byKey.has(key) ? byKey.get(key).order : offset + index });
    });
    return [...byKey.values()]
      .sort((a, b) => {
        const left = Number(a.segment.startMs);
        const right = Number(b.segment.startMs);
        if (Number.isFinite(left) && Number.isFinite(right) && left !== right) return left - right;
        return a.order - b.order;
      })
      .map((entry) => entry.segment);
  }

  // An interim string that the committed tail already contains is spent: keeping
  // it would render the same words twice, once greyed out and once committed.
  function reconcilePartial(segments, partial) {
    const text = normalizeText(partial);
    if (!text) return "";
    const last = segments[segments.length - 1];
    if (!last) return text;
    const committed = normalizeText(last.text);
    if (!committed) return text;
    if (committed === text || committed.endsWith(text)) return "";
    return text;
  }

  function sessionVerdict(state, message) {
    const incoming = message && message.sessionId;
    if (incoming === undefined || incoming === null) return "same";
    if (state.sessionId === null) return "adopt";
    if (incoming === state.sessionId) return "same";
    return incoming > state.sessionId ? "newer" : "older";
  }

  /**
   * Fold one stream message into `state`, in place.
   * Returns { changed, cleared, ignored } so the caller can decide whether to
   * repaint and whether the previous meeting's view was discarded.
   */
  function applyStreamMessage(state, message) {
    const result = { changed: false, cleared: false, ignored: false };
    if (!message || typeof message !== "object") { result.ignored = true; return result; }
    const type = message.type;
    if (type !== "transcript" && type !== "transcript_partial") { result.ignored = true; return result; }

    const verdict = sessionVerdict(state, message);
    // Anything stamped with a finished session is a straggler and never renders.
    if (verdict === "older") { result.ignored = true; return result; }
    if (verdict === "newer") {
      Object.assign(state, createStreamState());
      result.cleared = true;
      result.changed = true;
    }
    if (verdict === "adopt" || verdict === "newer") state.sessionId = message.sessionId;

    if (type === "transcript_partial") {
      const partial = reconcilePartial(state.segments, message.partial != null ? message.partial : message.text);
      if (partial !== state.partial) { state.partial = partial; result.changed = true; }
      return result;
    }

    if (message.reset === true) {
      const sessionId = state.sessionId;
      Object.assign(state, createStreamState());
      state.sessionId = sessionId;
      result.cleared = true;
      result.changed = true;
      return result;
    }

    const translation = message.displayMode === "translation";
    if (Array.isArray(message.speakerSegments)) {
      // A payload that starts partway through the canonical transcript is a
      // window; merge it over what we already have. A payload that starts at 0
      // (or that predates the field) is the complete transcript and replaces.
      const windowed = Number(message.segmentWindowStart) > 0;
      const previous = translation ? state.translationSegments : state.segments;
      const next = normalizeSegments(message.speakerSegments, windowed ? previous : null);
      if (translation) state.translationSegments = next;
      else state.segments = next;
      result.changed = true;
    }
    if (!translation) {
      // A final always settles the interim it replaces — there is no path where
      // both the partial and its committed twin stay on screen.
      const partial = reconcilePartial(state.segments, typeof message.partial === "string" ? message.partial : "");
      if (partial !== state.partial) { state.partial = partial; result.changed = true; }
    }
    return result;
  }

  return { createStreamState, applyStreamMessage, normalizeSegments, reconcilePartial };
});

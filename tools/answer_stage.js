"use strict";

// The answer on screen, and the ones waiting behind it.
//
// Measured on the last 200 cues (2026-12): 37% of the replacements happened
// before there was time to say the answer that was on screen, and 6 out of 10
// replacements were not even questions (a decision, a task, a deadline). In
// normal meetings nothing protected the answer at all; in interview mode the
// protection ended after 6 s of silence or at almost any question-shaped line.
//
// The rule here is one sentence: the answer being read never leaves by itself
// until the reader has finished with it. A newer answer waits in a visible
// queue and enters when they are done, or at once when they ask for it.
//
// "Finished" comes from the microphone when the capture can tell the user's
// voice from the call (`setVoice`). When it cannot (loudspeakers, everybody in
// one room), it falls back to a minimum time plus a pause in the conversation.
//
// Pure: no I/O and no timers. The owner calls tick() and gets onChange().

const WORDS_PER_SECOND = 2.3;      // speaking pace, not reading pace
const MIN_HOLD_MS = 8000;
const MAX_HOLD_MS = 45000;
const UNSPOKEN_MIN_HOLD_MS = 20000; // not started talking: probably still reading
const SETTLED_MS = 2500;           // pause that ends an answer already delivered
const MID_ANSWER_PAUSE_MS = 8000;  // pause allowed while most of it is unsaid
const UNKNOWN_VOICE_PAUSE_MS = 4000;
const SPOKE_MS = 1500;             // less than this is "uh-huh", not an answer
const DELIVERED_SHARE = 0.6;       // people paraphrase shorter than the text
const TURN_PASSED_MS = 1500;
const VOICE_STALE_MS = 3500;       // the capture reports at least once a second
const QUEUE_MAX = 4;
const QUEUE_STALE_MS = 90000;
const HISTORY_MAX = 20;
const NOTES_MAX = 8;
const VOICE_LOG_MS = 60000;

function words(value) { return String(value || "").trim().split(/\s+/).filter(Boolean).length; }

function speakingMs(text) { return (words(text) / WORDS_PER_SECOND) * 1000; }

/** How long an answer needs, at least, to be read and said. */
function holdMsFor(text) {
  return Math.round(Math.max(MIN_HOLD_MS, Math.min(MAX_HOLD_MS, speakingMs(text) + 3000)));
}

/** ...and when nobody has started saying it: they are probably still reading. */
function unspokenHoldMsFor(text) { return Math.max(UNSPOKEN_MIN_HOLD_MS, holdMsFor(text) * 1.5); }

/** Speech after which most of an answer has been said. */
function deliveredMsFor(text) { return Math.max(SPOKE_MS, speakingMs(text) * DELIVERED_SHARE); }

function wordSet(value) {
  return new Set(String(value || "").toLowerCase().normalize("NFD").replace(/[̀-ͯ]/g, "")
    .split(/[^\p{L}\p{N}]+/u).filter((word) => word.length > 1));
}

class AnswerStage {
  constructor({ onChange = null, now = Date.now } = {}) {
    this.onChange = onChange;
    this.now = now;
    this.sessionId = null;
    // Rises with every change and never goes back, not even across a restart,
    // so a client can drop a slow response older than what it already shows.
    this.rev = now();
    this.reset();
  }

  reset(sessionId = null) {
    this.sessionId = sessionId;
    this.current = null;
    this.queue = [];
    this.history = [];
    this.notes = [];
    this.pinned = false;
    this.segments = [];
    this.lastSpeechAt = 0;
    this.voice = { self: false, other: false, reliable: false, at: 0 };
    this.voiceLog = [];
    this.lastSelfAt = 0;
    this.dismissed = new Set();
    this.lastHoldReason = null;
  }

  clear() {
    const had = Boolean(this.current || this.queue.length || this.notes.length);
    const { voice, voiceLog, lastSelfAt, sessionId } = this;
    this.reset(sessionId);
    Object.assign(this, { voice, voiceLog, lastSelfAt });
    if (had) this.changed();
  }

  // --- what the room is doing ---------------------------------------------

  /** The capture says who is making sound right now. */
  setVoice({ self = false, other = false, reliable = false } = {}) {
    const now = this.now();
    const previous = this.voice;
    // Credit the time since the last report to the state that report described.
    // A gap longer than the reporting interval is a lost capture, not speech.
    const elapsed = previous.at ? now - previous.at : 0;
    if (elapsed > 0 && elapsed <= VOICE_STALE_MS && previous.reliable) {
      this.voiceLog.push({ from: previous.at, to: now, self: previous.self, other: previous.other });
      if (this.current) {
        const share = Math.min(elapsed, now - this.current.shownAt);
        if (previous.self) {
          this.current.selfMs += share;
          this.current.otherSinceSelfMs = 0;
        } else if (previous.other) {
          this.current.otherSinceSelfMs += share;
        }
      }
    }
    this.voiceLog = this.voiceLog.filter((entry) => now - entry.to <= VOICE_LOG_MS);
    if (self || (previous.self && elapsed <= VOICE_STALE_MS)) this.lastSelfAt = now;
    this.voice = { self: Boolean(self), other: Boolean(other), reliable: Boolean(reliable), at: now };
    // The user answered and the other side took the floor: this answer is
    // over, even if the user starts talking again before the next one is ready.
    if (this.current && reliable && this.delivered(this.current) && this.current.otherSinceSelfMs >= TURN_PASSED_MS) {
      this.current.turnPassed = true;
    }
  }

  voiceKnown(now = this.now()) { return this.voice.reliable && now - this.voice.at <= VOICE_STALE_MS; }

  /** Any speech at all, from a live partial. Keeps the no-microphone rule honest. */
  noteSpeech() { this.lastSpeechAt = this.now(); }

  /** A finished transcript line, so a later question can be traced to a voice. */
  noteSegment(text) {
    const now = this.now();
    this.lastSpeechAt = now;
    const end = now - 500;
    const start = end - Math.max(1000, Math.min(15000, speakingMs(text)));
    this.segments.push({ words: wordSet(text), at: now, from: this.voiceBetween(start, end) });
    this.segments = this.segments.filter((segment) => now - segment.at <= VOICE_LOG_MS).slice(-40);
  }

  voiceBetween(start, end) {
    let self = 0;
    let other = 0;
    for (const entry of this.voiceLog) {
      const overlap = Math.min(end, entry.to) - Math.max(start, entry.from);
      if (overlap <= 0) continue;
      if (entry.self) self += overlap;
      if (entry.other) other += overlap;
    }
    if (self + other < 300) return "unknown";
    const share = self / (self + other);
    return share >= 0.75 ? "self" : (share <= 0.25 ? "other" : "unknown");
  }

  /** Whose voice asked this: "self", "other" or "unknown". */
  askedBy(question) {
    const wanted = wordSet(question);
    if (!wanted.size) return "unknown";
    let best = null;
    for (const segment of this.segments) {
      let hits = 0;
      for (const word of wanted) if (segment.words.has(word)) hits += 1;
      const score = hits / wanted.size;
      if (score >= 0.6 && (!best || score >= best.score)) best = { score, from: segment.from };
    }
    return best ? best.from : "unknown";
  }

  // --- answers -------------------------------------------------------------

  /**
   * A new or updated answer. Returns what happened to it:
   * shown | queued | updated | noted | history | ignored.
   */
  offer({ id, sessionId = null, kind = "answer", strategy = "general_hints", question = "", answer = "", keyPoints = [], payload = null, latestOnly = false, noteType = "" } = {}) {
    if (!id) return "ignored";
    if (sessionId !== null && this.sessionId !== null && sessionId !== this.sessionId) this.reset(sessionId);
    if (this.sessionId === null) this.sessionId = sessionId;
    if (this.dismissed.has(id)) return "ignored";
    const now = this.now();

    // Decisions, tasks and deadlines are worth keeping, never worth taking the
    // screen from an answer somebody is saying out loud.
    if (kind === "note") {
      this.notes = [{ id, type: noteType, text: answer || question, at: now, payload }, ...this.notes.filter((note) => note.id !== id)].slice(0, NOTES_MAX);
      this.changed();
      return "noted";
    }

    const existing = [this.current, ...this.queue, ...this.history].find((item) => item && item.id === id);
    if (existing) {
      this.update(existing, { keyPoints, payload });
      return "updated";
    }

    const item = {
      id, strategy, question, answer, payload,
      keyPoints: [...(keyPoints || [])], lateKeyPoints: [],
      askedBy: this.askedBy(question), offeredAt: now,
      shownAt: 0, selfMs: 0, otherSinceSelfMs: 0, turnPassed: false,
    };
    if (!this.current || this.finished(now)) {
      // Whatever was waiting is older than this one but was asked first.
      if (this.queue.length && !latestOnly) {
        this.enqueue(item, latestOnly);
        this.advance(now);
        return this.current === item ? "shown" : "queued";
      }
      if (latestOnly) this.queue = [];
      this.show(item, now);
      this.changed();
      return "shown";
    }
    // The user's own rhetorical question, asked in the middle of their answer.
    if (item.askedBy === "self" && strategy !== "interviewer_question") {
      this.remember(item);
      return "history";
    }
    this.enqueue(item, latestOnly);
    this.changed();
    return "queued";
  }

  enqueue(item, latestOnly) {
    // An interviewer's next question follows from the candidate's latest
    // words, so only the newest suggestion is worth waiting for.
    if (latestOnly) { for (const old of this.queue) this.remember(old); this.queue = []; }
    this.queue.push(item);
    while (this.queue.length > QUEUE_MAX) this.remember(this.queue.shift());
  }

  // The second stage of an answer (better key points, details) lands a moment
  // after the first. On an answer already on screen the lines being read must
  // not move, so new key points go below it instead of replacing the ones above.
  update(item, { keyPoints, payload }) {
    if (payload) item.payload = payload;
    const points = [...(keyPoints || [])];
    if (item === this.current) {
      if (!item.keyPoints.length && points.length) item.lateKeyPoints = points;
    } else if (points.length) {
      item.keyPoints = points;
    }
    this.changed();
  }

  remember(item) {
    if (!item) return;
    this.history = [item, ...this.history.filter((old) => old.id !== item.id)].slice(0, HISTORY_MAX);
  }

  show(item, now = this.now()) {
    if (this.current && this.current !== item) this.remember(this.current);
    this.history = this.history.filter((old) => old.id !== item.id);
    Object.assign(item, { shownAt: now, selfMs: 0, otherSinceSelfMs: 0, turnPassed: false });
    this.current = item;
  }

  delivered(item) { return item.selfMs >= deliveredMsFor(item.answer); }

  /** Why the answer on screen stays: pinned | speaking | reading | null. */
  holdReason(now = this.now()) {
    const item = this.current;
    if (!item) return null;
    if (this.pinned) return "pinned";
    if (item.turnPassed) return null;
    const elapsed = now - item.shownAt;
    const hold = holdMsFor(item.answer);
    const unspokenHold = unspokenHoldMsFor(item.answer);
    if (this.voiceKnown(now)) {
      const silentFor = this.voice.self ? 0 : now - this.lastSelfAt;
      if (item.selfMs >= SPOKE_MS || this.voice.self) {
        if (silentFor < (this.delivered(item) ? SETTLED_MS : MID_ANSWER_PAUSE_MS)) return "speaking";
        return elapsed < hold ? "reading" : null;
      }
      return elapsed < unspokenHold ? "reading" : null;
    }
    if (elapsed < unspokenHold) return "reading";
    return this.lastSpeechAt && now - this.lastSpeechAt < UNKNOWN_VOICE_PAUSE_MS ? "speaking" : null;
  }

  finished(now = this.now()) { return this.holdReason(now) === null; }

  /** Called on a timer. Shows the next answer once the current one is done. */
  tick() {
    const now = this.now();
    if (this.queue.length && this.finished(now)) { this.advance(now); return true; }
    const reason = this.holdReason(now);
    if (reason !== this.lastHoldReason) this.changed();
    return false;
  }

  advance(now) {
    // A question from minutes ago does not deserve the screen when a fresher
    // one is waiting; it stays reachable in the history.
    while (this.queue.length > 1 && now - this.queue[0].offeredAt > QUEUE_STALE_MS) this.remember(this.queue.shift());
    this.show(this.queue.shift(), now);
    this.changed();
  }

  // --- what the user asks for ----------------------------------------------

  next() {
    if (!this.queue.length) return false;
    this.pinned = false;
    this.show(this.queue.shift());
    this.changed();
    return true;
  }

  previous() {
    const item = this.history.shift();
    if (!item) return false;
    if (this.current) this.queue.unshift(this.current);
    this.queue = this.queue.slice(0, QUEUE_MAX);
    this.current = null;
    this.show(item);
    this.changed();
    return true;
  }

  pin(on = !this.pinned) {
    this.pinned = Boolean(on) && Boolean(this.current);
    this.changed();
    return this.pinned;
  }

  dismiss(id) {
    this.dismissed.add(id);
    const before = this.queue.length + this.notes.length + this.history.length;
    this.queue = this.queue.filter((item) => item.id !== id);
    this.notes = this.notes.filter((item) => item.id !== id);
    this.history = this.history.filter((item) => item.id !== id);
    if (this.current && this.current.id === id) {
      this.current = null;
      this.pinned = false;
      if (this.queue.length) this.show(this.queue.shift());
    } else if (before === this.queue.length + this.notes.length + this.history.length) return false;
    this.changed();
    return true;
  }

  snapshot() {
    const now = this.now();
    const item = this.current;
    const reason = this.holdReason(now);
    return {
      rev: this.rev,
      current: item ? {
        id: item.id, strategy: item.strategy, question: item.question, answer: item.answer,
        keyPoints: item.keyPoints, lateKeyPoints: item.lateKeyPoints,
        payload: item.payload, shownAt: new Date(item.shownAt).toISOString(),
      } : null,
      queue: this.queue.map((entry) => ({ id: entry.id, question: entry.question || entry.answer, strategy: entry.strategy })),
      notes: this.notes.map((note) => ({ id: note.id, type: note.type, text: note.text, at: new Date(note.at).toISOString() })),
      pinned: this.pinned,
      holding: reason !== null,
      holdReason: reason,
      canGoBack: this.history.length > 0,
      voiceKnown: this.voiceKnown(now),
    };
  }

  changed() {
    this.rev += 1;
    this.lastHoldReason = this.holdReason();
    if (this.onChange) this.onChange(this.snapshot());
  }
}

module.exports = { AnswerStage, holdMsFor, unspokenHoldMsFor, deliveredMsFor, SPOKE_MS, SETTLED_MS, MID_ANSWER_PAUSE_MS };

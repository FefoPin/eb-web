"use strict";

const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const { MobilePrepStore, MAX_PREP_CHARS, atomicWrite } = require("./mobile_prep_store.cjs");
const { MobileCopilotRouter } = require("./mobile_copilot_router.cjs");
const { holdMsFor, unspokenHoldMsFor, deliveredMsFor, SPOKE_MS, SETTLED_MS, MID_ANSWER_PAUSE_MS } = require("../answer_stage.js");
const { toDisplayLine, isStringifiedObject, stripStringifiedObjects } = require("../mobile_text_safety.cjs");

// How long a hint outlives the wearer's last word.
const SPEAKING_GRACE_MS = 15000;

const LANGUAGES = new Set(["auto", "en", "fr", "pt-BR"]);
const MODES = new Set(["conversation", "interview", "interviewer"]);
// An interviewer follow-up needs something to follow up on: the interviewer's
// own question and a short acknowledgement are not candidate answers.
const MIN_CANDIDATE_ANSWER_WORDS = 6;
// Below this a "question" is a transcription artefact, not something the wearer
// asked. Four words still admits "qual foi a decisão?" and "what did we decide".
const MIN_AUTO_GUIDANCE_WORDS = 4;
const MAX_CANDIDATE_TURN_SEGMENTS = 4;
const MAX_CANDIDATE_TURN_CHARS = 1200;
const MANUAL_ANSWER_TRANSCRIPT_WAIT_MS = 4000;
// Even App 2.2.9 classifies each audio frame as the wearer ("self") or someone
// else ("other"). Older hosts and the phone microphone report "unknown", which
// must keep behaving exactly as it did before speaker roles existed.
const SPEAKER_ROLES = new Set(["self", "other", "unknown"]);
function speakerRole(value) {
  const role = String(value || "").toLowerCase();
  return SPEAKER_ROLES.has(role) ? role : "unknown";
}
const PHASES = new Set(["STARTING", "LISTENING", "PAUSING", "PAUSED", "RESUMING", "STOPPING", "COMPLETED"]);
// --- Abandoned-session watchdog -------------------------------------------
// A meeting nobody owns must not keep running. These thresholds are chosen so
// they can only ever fire on an abandoned session, never on a real one that is
// simply long or quiet: a foreground client heartbeats every few seconds, and
// even a silent room still delivers PCM packets continuously.
const OWNER_HEARTBEAT_GRACE_MS = 180000;      // 3 min without the phone saying it is there
const AUDIO_SILENCE_ABANDON_MS = 1800000;     // 30 min with no audio packet at all while LISTENING
const PAUSED_ABANDON_MS = 3600000;            // 1 h paused with nobody present
const ABSOLUTE_SESSION_CAP_MS = 28800000;     // 8 h, defensive backstop only
// A draft older than this is never restored as an active meeting: it is
// finalised as interrupted instead, so a stale file cannot become a fake
// multi-hour session.
const DRAFT_RESTORE_MAX_IDLE_MS = 1800000;    // 30 min
// "copilot" is the live HUD; "answers" is the history list one level in.
const PRESENTATION_SCREENS = new Set(["home", "start", "transcript", "copilot", "answers", "prep", "info"]);
const HALLUCINATIONS = [
  /^thank(s| you)( for watching)?[.!]?$/i,
  /^merci( d['’]avoir regard[ée])?[.!]?$/i,
  /^(legendas|subtitles) (pela comunidade|by the community)/i,
  /^you$/i,
];

// The list above only ever caught four fixed phrases, which is why a Portuguese
// conversation came back holding "Благодарю.", "جوالام", "我要去。" and
// "Takıyorum." while its own droppedHallucinations counter read 0. Whisper-family
// models invent confident text in an arbitrary language when handed a couple of
// seconds of room noise, and the one thing every such invention has in common is
// that it is not written in the script the meeting is actually being held in.
// Matching on the writing system rather than on phrases catches all of them at
// once, and can never be defeated by a new phrase.
// Ranges are written as \u escapes so a copy-paste, an editor re-encode or a
// OneDrive round-trip cannot silently alter a literal high character and turn a
// range into something else.
const SCRIPT_RANGES = [
  // Latin-1 Supplement + Latin Extended-A/B + IPA, and Latin Extended Additional
  // (U+1E00-1EFF), which carries the rarer Portuguese and Vietnamese forms.
  ["latin", /[A-Za-z\u00C0-\u024F\u1E00-\u1EFF]/g],
  ["cyrillic", /[\u0400-\u04FF\u0500-\u052F]/g],
  // Arabic, Supplement, Extended-A and both Presentation Forms blocks. The upper
  // bound stops at U+FEFE on purpose: U+FEFF is the byte-order mark, and counting
  // a stray BOM as an Arabic letter is how a clean line gets a vote toward a
  // script nobody wrote in.
  ["arabic", /[\u0600-\u06FF\u0750-\u077F\u08A0-\u08FF\uFB50-\uFDFF\uFE70-\uFEFE]/g],
  ["hebrew", /[\u0590-\u05FF]/g],
  ["greek", /[\u0370-\u03FF\u1F00-\u1FFF]/g],
  ["devanagari", /[\u0900-\u097F]/g],
  ["thai", /[\u0E00-\u0E7F]/g],
  // Precomposed syllables, conjoining Jamo, Extended-A, and the compatibility
  // Jamo that a laughing "kkk" is written with.
  ["hangul", /[\uAC00-\uD7AF\u1100-\u11FF\u3130-\u318F\uA960-\uA97F]/g],
  // Hiragana, Katakana, CJK Unified Ideographs and Extension A. Supplementary
  // Han lives beyond the BMP as surrogate pairs and is deliberately not matched.
  ["cjk", /[\u3040-\u30FF\u4E00-\u9FFF\u3400-\u4DBF]/g],
];

// The script the majority of a line's letters are written in. Punctuation,
// digits and emoji are not letters and never decide the answer, so "OK 👍" and
// "R$ 1.200" stay Latin.
function dominantScript(value) {
  const text = String(value || "");
  let best = null;
  let bestCount = 0;
  let total = 0;
  for (const [name, pattern] of SCRIPT_RANGES) {
    const count = (text.match(pattern) || []).length;
    total += count;
    if (count > bestCount) { best = name; bestCount = count; }
  }
  if (!total) return { script: null, confidence: 0 };
  return { script: best, confidence: bestCount / total };
}

// Which writing system this meeting is entitled to produce.
//
// Every language this product supports is Latin: LANGUAGES is exactly
// {auto, en, fr, pt-BR}, and there is no way for a user to select a meeting in
// Cyrillic, Arabic or Japanese. So the answer is always "latin" — including on
// AUTO, where there is nothing to learn because nothing else was ever possible.
//
// The first version of this function tried to LEARN the script from the first
// accepted line of an AUTO meeting. That was strictly worse than the bug it was
// written to fix: when the first line was itself a hallucination, the session
// locked onto Cyrillic and then rejected every real Portuguese sentence that
// followed, silencing the whole meeting. It also persisted that verdict into the
// draft file, so a crash made it survive the restart. Reproduced, then deleted.
//
// If a non-Latin language is ever added to LANGUAGES, this has to grow a real
// language-to-script map — not a guess made from one untrusted segment.
function expectedScriptFor() {
  return "latin";
}

// Latin-script languages the product speaks, separated by function words rather
// than by accents: "Cara, eu tenho que fazer de noite" carries no diacritic at
// all, and accent-counting called it French.
const LANGUAGE_MARKERS = [
  ["pt-BR", /\b(que|não|nao|uma|com|para|pra|isso|você|voce|eu|tu|então|entao|muito|gente|tem|ser|está|esta|mais|como|quando|porque|obrigado|sim|aqui|fazer|coisa|agora|depois|também|tambem)\b/gi],
  ["fr", /\b(le|la|les|des|une|un|est|pas|nous|vous|je|tu|mais|avec|pour|dans|ce|cette|qui|que|bonjour|merci|oui|non|alors|très|tres|faire|chose|maintenant)\b/gi],
  ["en", /\b(the|and|is|are|was|were|this|that|with|for|you|we|they|have|has|but|not|what|when|because|thanks|yes|no|about|would|there|their)\b/gi],
];

// Enough evidence to stop answering a Portuguese speaker in French. Two ordinary
// sentences clear this; a single "Wow." never does.
const LANGUAGE_GUESS_MIN_MARKERS = 3;

function guessLatinLanguage(text) {
  const value = String(text || "");
  if (dominantScript(value).script !== "latin") return null;
  let best = null;
  let bestScore = 0;
  let runnerUp = 0;
  for (const [language, pattern] of LANGUAGE_MARKERS) {
    const score = (value.match(pattern) || []).length;
    if (score > bestScore) { runnerUp = bestScore; best = language; bestScore = score; }
    else if (score > runnerUp) runnerUp = score;
  }
  if (bestScore < LANGUAGE_GUESS_MIN_MARKERS || bestScore === runnerUp) return null;
  return best;
}

// Was String(value || ""), which turned any object into "[object Object]" —
// a truthy string that then passed every emptiness and hallucination check.
function cleanText(value, context = "engine") { return toDisplayLine(value, context); }

// A transcription result is { text, provider, model, language }. Reading it with
// `result?.text || result` meant an empty decode — silence, an unusable clip, a
// dropped word, which is routine — fell through to the object itself and became
// the literal transcript segment "[object Object]", rendered on both surfaces
// and persisted into the saved meeting record.
function transcriptTextOf(result) {
  if (typeof result === "string") return cleanText(result, "stt_result_string");
  if (!result || typeof result !== "object") return "";
  const candidate = result.text ?? result.transcript;
  return typeof candidate === "string" ? cleanText(candidate, "stt_result_text") : "";
}
function iso(clockOrValue) { return new Date(typeof clockOrValue === "function" ? clockOrValue() : clockOrValue).toISOString(); }
function safeName(value) { return cleanText(value).normalize("NFD").replace(/[\u0300-\u036f]/g, "").replace(/[^a-zA-Z0-9_-]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 60).toLowerCase() || "meeting"; }
// Quiet-microphone compensation, ported from the HTTP voice-search path.
//
// The G2 microphone delivers a much weaker signal than a laptop microphone. On
// 2026-08-31 the same person, in the same room, in the same minute:
//
//   PC mic + system loopback -> coherent French, quality: good
//   G2 glasses               -> "¿Cuál es mi papá?", "Buğday", "Լեռ", "Góðis"
//
// 81 packets and 2.58 MB of audio arrived, so nothing was lost in transport.
// The difference is that the HTTP path has normalised quiet glasses audio since
// the voice-search work and the mobile engine never did: it handed raw, quiet
// PCM to the transcriber, which duly invented words in six languages.
//
// Same constants as g2_static_provider.js normalizeVoiceSearchPcm, deliberately:
// this is the behaviour that is known to work on this hardware. Below the
// silence threshold nothing is amplified (amplifying silence only manufactures
// noise for the transcriber), and the gain is capped at 4x so a loud passage is
// never clipped into distortion.
const SPEECH_TARGET_AMPLITUDE = 900;
const SPEECH_QUIET_CEILING = 700;
const MAX_SPEECH_GAIN = 4;

function normalizeSpeechPcm(buffer, silenceFloor) {
  const mean = pcmMean(buffer);
  const gain = mean >= silenceFloor && mean < SPEECH_QUIET_CEILING
    ? Math.min(MAX_SPEECH_GAIN, Math.max(1, SPEECH_TARGET_AMPLITUDE / Math.max(1, mean)))
    : 1;
  if (gain <= 1.05) return { buffer, mean, gain: 1 };
  const normalized = Buffer.allocUnsafe(buffer.length);
  for (let offset = 0; offset + 1 < buffer.length; offset += 2) {
    const sample = Math.max(-32768, Math.min(32767, Math.round(buffer.readInt16LE(offset) * gain)));
    normalized.writeInt16LE(sample, offset);
  }
  return { buffer: normalized, mean, gain: Number(gain.toFixed(2)) };
}

function pcmMean(buffer) {
  const samples = Math.floor(buffer.length / 2);
  if (!samples) return 0;
  let sum = 0;
  for (let index = 0; index < samples; index += 1) sum += Math.abs(buffer.readInt16LE(index * 2));
  return sum / samples;
}

function audioStats(buffer) {
  let sum = 0; let peak = 0;
  for (let i = 0; i + 1 < buffer.length; i += 2) {
    const sample = Math.abs(buffer.readInt16LE(i));
    sum += sample; peak = Math.max(peak, sample);
  }
  const samples = Math.max(1, Math.floor(buffer.length / 2));
  return { mean: Math.round(sum / samples), peak, durationMs: Math.round(buffer.length / 32) };
}
function overlapMerge(previous, next) {
  const left = cleanText(previous); const right = cleanText(next);
  if (!left) return right; if (!right || left.endsWith(right)) return left;
  const a = left.toLowerCase().split(" "); const b = right.toLowerCase().split(" ");
  let overlap = 0;
  for (let size = Math.min(18, a.length, b.length); size >= 2; size -= 1) {
    if (a.slice(-size).join(" ") === b.slice(0, size).join(" ")) { overlap = size; break; }
  }
  return `${left}${/[.!?]$/.test(left) ? " " : ". "}${right.split(" ").slice(overlap).join(" ")}`.trim();
}
function isQuestion(text) { return /\?$|\b(what|why|how|when|where|who|can you|could you|tell me|qual|quais|como|quando|onde|quem|por que|pourquoi|comment|quand|où|qui|est-ce que)\b/i.test(cleanText(text)); }
// Deciding "is this the interviewer asking?" needs the strict form. The loose
// test above matches an interrogative anywhere, so "I explained how I handled
// it" would be discarded as a question and never earn a follow-up.
function opensQuestion(text) {
  const value = cleanText(text);
  return /\?\s*$/.test(value) || /^(what|why|how|when|where|who|which|can|could|would|do|did|are|is|tell me|qual|quais|como|quando|onde|quem|por que|porque|pourquoi|comment|quand|quel|quelle|est-ce)\b/i.test(value);
}
function clamp(value, min, max) { return Math.max(min, Math.min(max, value)); }
// Time to read an answer AND say it. It was a reading time capped at 15 s, so a
// longer answer was swapped while the wearer was still saying it. Same rule as
// the desktop panel.
function hintReadMs(value) { return holdMsFor(cleanText(value)); }
function contextKey(value) { return cleanText(value).toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim(); }
function similarContext(a, b) {
  const left = new Set(contextKey(a).split(" ").filter((word) => word.length > 2));
  const right = new Set(contextKey(b).split(" ").filter((word) => word.length > 2));
  if (!left.size || !right.size) return false;
  const shared = [...left].filter((word) => right.has(word)).length;
  return shared / Math.max(left.size, right.size) >= 0.65;
}

class MobileMeetingEngine {
  constructor(options = {}) {
    this.now = options.now || Date.now;
    this.storageDir = options.storageDir || path.join(process.cwd(), "PersonalCommandCenter", "03_MobileMeetings");
    this.transcribe = options.transcribe || (async () => ({ text: "", provider: "none", model: null }));
    this.generate = options.generate || (async () => "Copilot unavailable.");
    this.onState = options.onState || (() => {});
    this.audioFlushBytes = options.audioFlushBytes || 64000;
    // The amplitude below which a packet is not speech. Shared by the silence
    // gate and by the quiet-microphone normaliser, so the two can never
    // disagree about what counts as audio worth transcribing. Same value the
    // HTTP path uses, and overridable for calibration against a real recording.
    this.silenceFloorMean = Number(options.silenceFloorMean ?? process.env.MOBILE_MEETING_SILENCE_MEAN ?? 18);
    this.silenceFloorPeak = Number(options.silenceFloorPeak ?? process.env.MOBILE_MEETING_SILENCE_PEAK ?? 90);
    this.audio = [];
    this.audioBytes = 0;
    this.speakerBytes = { self: 0, other: 0, unknown: 0 };
    this.transcriptionQueue = Promise.resolve();
    this.copilotQueue = Promise.resolve();
    this.guidanceGeneration = 0;
    this.prepStore = options.prepStore || new MobilePrepStore(this.storageDir);
    this.copilotRouter = options.copilotRouter || new MobileCopilotRouter({
      now: this.now,
      lookupLocal: options.lookupLocal,
      lookupFact: options.lookupFact,
      generateFast: options.generateFast || this.generate,
      generateStrong: options.generateStrong || this.generate,
    });
    // Owner presence: the phone heartbeats while it is in the foreground with a
    // meeting open. ownerEverSeen gates the heartbeat rule so a client build
    // that never heartbeats cannot have its meetings culled after three minutes.
    this.lastOwnerHeartbeatAt = 0;
    this.ownerEverSeen = false;
    this.watchdogEvents = [];
    this.recent = this.loadRecent();
    this.active = this.restoreActive();
    this.presentation = this.restorePresentation();
  }

  loadRecent() {
    try {
      const index = JSON.parse(fs.readFileSync(path.join(this.storageDir, "index.json"), "utf8"));
      return Array.isArray(index.sessions) ? index.sessions.slice(0, 20) : [];
    } catch { return []; }
  }

  // A draft on disk is a crash-recovery artefact, not proof that a meeting is
  // running. Restoring one blindly is what turned finished sessions into fake
  // multi-hour meetings: finish() used to leave the draft behind with
  // status "live", and the next engine start adopted it and kept counting from
  // its original startedAt. A draft is only adopted now when it is genuinely
  // recent and is not already in the saved index; everything else is finalised
  // as interrupted so its transcript survives without pretending to be live.
  restoreActive() {
    let drafts = [];
    try {
      drafts = fs.readdirSync(this.storageDir)
        .filter((name) => /^mobile_.*\.json$/.test(name))
        .map((name) => {
          try { return JSON.parse(fs.readFileSync(path.join(this.storageDir, name), "utf8")); } catch { return null; }
        })
        .filter((item) => item && item.id && item.source === "mobile-g2" && ["live", "paused", "stopping"].includes(item.status) && !item.finishedAt);
    } catch { return null; }
    const now = this.now();
    const finishedIds = new Set(this.recent.map((item) => String(item.id || "")));
    const restorable = drafts
      .filter((item) => !finishedIds.has(String(item.id)))
      .filter((item) => now - (Date.parse(item.lastActivityAt || item.startedAt) || 0) <= DRAFT_RESTORE_MAX_IDLE_MS)
      .sort((a, b) => Date.parse(b.startedAt) - Date.parse(a.startedAt));
    const restored = restorable[0] || null;
    if (restored) {
      // The gap between the last real activity and now is dead time, not
      // meeting time. Folding it into pausedMs freezes elapsed where the
      // session actually stopped being used.
      const lastActivity = Date.parse(restored.lastActivityAt || restored.startedAt) || now;
      // Close out any pause that was already in flight when the process died...
      if (restored.pausedAt) restored.pausedMs = Number(restored.pausedMs || 0) + Math.max(0, lastActivity - Date.parse(restored.pausedAt));
      // ...then treat the session as paused since its last real activity. Giving
      // it a live pausedAt (rather than folding the gap into pausedMs and
      // clearing it) is what keeps elapsed frozen while it waits to be resumed,
      // and lets resume() account for the whole interruption in one place.
      restored.pausedAt = iso(lastActivity);
      restored.status = "paused";
      restored.phase = "PAUSED";
      restored.interrupted = true;
      restored.lastActivityAt = iso(now);
      restored.lastAudioAt = restored.lastAudioAt || null;
      restored.copilotAnswers = Array.isArray(restored.copilotAnswers) ? restored.copilotAnswers : [];
      restored.interviewHints = Array.isArray(restored.interviewHints) ? restored.interviewHints : [];
      restored.transcript = (Array.isArray(restored.transcript) ? restored.transcript : [])
        .map((segment) => ({ ...segment, text: stripStringifiedObjects(segment && segment.text) }))
        .filter((segment) => segment.text);
      restored.currentHint = restored.currentHint || null;
      restored.pendingHint = restored.pendingHint || null;
      restored.lastAutoHintAt = Number(restored.lastAutoHintAt || 0);
      restored.lastAutoContext = String(restored.lastAutoContext || "");
    }
    this.staleDrafts = this.sweepStaleDrafts(restored ? restored.id : null);
    return restored;
  }

  restorePresentation() {
    try {
      const parsed = JSON.parse(fs.readFileSync(path.join(this.storageDir, "presentation.json"), "utf8"));
      return { ...this.defaultPresentation(), ...parsed };
    } catch { return this.defaultPresentation(); }
  }

  defaultPresentation() {
    return { activeScreen: "home", displayMode: "focus", transcriptVisible: false, selectedPrepNoteId: this.prepStore?.index?.selectedId || null, meetingMode: "conversation", languageMode: "auto", meetingStatus: "idle", manualAnswerStatus: "idle", version: 0, origin: "engine", eventId: null, updatedAt: iso(this.now) };
  }

  updatePresentation(patch = {}, meta = {}) {
    const next = { ...this.presentation };
    if (PRESENTATION_SCREENS.has(patch.activeScreen)) next.activeScreen = patch.activeScreen;
    if (["focus", "wide"].includes(patch.displayMode)) next.displayMode = patch.displayMode;
    // Display-only: the transcript engine keeps running either way.
    if (typeof patch.transcriptVisible === "boolean") next.transcriptVisible = patch.transcriptVisible;
    if (patch.selectedPrepNoteId === null || typeof patch.selectedPrepNoteId === "string") next.selectedPrepNoteId = patch.selectedPrepNoteId;
    if (MODES.has(patch.meetingMode)) next.meetingMode = patch.meetingMode;
    if (LANGUAGES.has(patch.languageMode)) next.languageMode = patch.languageMode;
    if (typeof patch.meetingStatus === "string") next.meetingStatus = patch.meetingStatus;
    if (["idle", "loading", "ready", "error"].includes(patch.manualAnswerStatus)) next.manualAnswerStatus = patch.manualAnswerStatus;
    const incomingVersion = Number(meta.version ?? patch.version ?? 0);
    if (incomingVersion && incomingVersion < Number(this.presentation.version || 0)) return this.snapshot();
    next.version = Math.max(Number(this.presentation.version || 0) + 1, incomingVersion);
    next.origin = cleanText(meta.origin || patch.origin || "engine").slice(0, 40) || "engine";
    next.eventId = cleanText(meta.eventId || patch.eventId || crypto.randomUUID()).slice(0, 120);
    next.updatedAt = iso(this.now);
    this.presentation = next;
    fs.mkdirSync(this.storageDir, { recursive: true });
    atomicWrite(path.join(this.storageDir, "presentation.json"), `${JSON.stringify(next, null, 2)}\n`);
    return this.emit("presentation_changed");
  }

  elapsedMs(session = this.active) {
    if (!session) return 0;
    const end = session.finishedAt ? Date.parse(session.finishedAt) : this.now();
    const currentPause = session.pausedAt ? Math.max(0, end - Date.parse(session.pausedAt)) : 0;
    return Math.max(0, end - Date.parse(session.startedAt) - session.pausedMs - currentPause);
  }

  snapshot() {
    this.refreshDisplayHint();
    const session = this.active;
    return {
      ok: true,
      engine: "mobile-g2",
      independentFromHttp: true,
      active: session ? { ...session, elapsedMs: this.elapsedMs(session), transcript: [...session.transcript], copilotAnswers: [...session.copilotAnswers], interviewHints: [...session.interviewHints] } : null,
      recent: this.recent.slice(0, 10),
      prepLibrary: this.prepStore.snapshot(),
      presentation: { ...this.presentation },
      lifecycle: {
        ownerEverSeen: this.ownerEverSeen,
        lastOwnerHeartbeatAt: this.lastOwnerHeartbeatAt ? iso(this.lastOwnerHeartbeatAt) : null,
        ownerStaleMs: this.ownerEverSeen ? Math.max(0, this.now() - this.lastOwnerHeartbeatAt) : null,
        abandonReason: session ? this.abandonReason() : null,
        watchdog: this.watchdogEvents.slice(0, 5),
        recoveredDrafts: Array.isArray(this.staleDrafts) ? this.staleDrafts : [],
      },
      updatedAt: iso(this.now),
    };
  }

  emit(reason) { const state = this.snapshot(); this.onState(state, reason); return state; }

  refreshDisplayHint() {
    if (!this.active) return;
    const now = this.now();
    const speaking = this.wearerIsSpeaking(now);
    // An answer being said out loud neither expires nor gives way, and the one
    // waiting behind it does not go stale meanwhile. The dates move, not just
    // the check: the glasses compare them with their own clock. A host that
    // does not tag the wearer's voice leaves only the clock.
    for (const slot of ["currentHint", "pendingHint"]) {
      const hint = this.active[slot];
      if (!hint) continue;
      const expiresAt = Date.parse(hint.expiresAt || 0);
      if (speaking) hint.expiresAt = iso(Math.max(expiresAt, now + SPEAKING_GRACE_MS));
      else if (expiresAt <= now) this.active[slot] = null;
    }
    // A queued hint used to wait for the visible one to expire outright, so a
    // fresher answer could sit invisible for a full minute behind a hint the
    // user had already finished reading. The read window is the gate, not the
    // whole lifetime.
    const readWindowClosed = !this.active.currentHint || (!speaking && this.hintHadItsTime(now));
    if (readWindowClosed && this.active.pendingHint) this.promotePendingHint(now);
  }

  promotePendingHint(now = this.now()) {
    const promoted = this.active?.pendingHint;
    if (!promoted) return null;
    const readMs = hintReadMs(promoted.answer);
    this.hintSelfMs = 0;
    // Give it its own read window: it has been waiting, not showing.
    promoted.shownAt = iso(now);
    promoted.minVisibleUntil = iso(now + readMs);
    promoted.expiresAt = iso(Math.max(Date.parse(promoted.expiresAt || 0), now + readMs * 2));
    this.active.currentHint = promoted;
    this.active.pendingHint = null;
    return promoted;
  }

  // Speaking, or only pausing: a longer pause is allowed while most of the
  // answer on screen is still unsaid.
  wearerIsSpeaking(now = this.now()) {
    const at = Number(this.lastSelfSpeechAt || 0);
    if (!at || now < at) return false;
    const spoken = Number(this.hintSelfMs || 0);
    const midAnswer = spoken >= SPOKE_MS && spoken < deliveredMsFor(this.active?.currentHint?.answer);
    return now - at < (midAnswer ? MID_ANSWER_PAUSE_MS : SETTLED_MS);
  }

  // Said: its minimum time is enough. Not said yet: still being read.
  hintHadItsTime(now = this.now()) {
    const hint = this.active?.currentHint;
    if (!hint) return true;
    const minimum = Date.parse(hint.minVisibleUntil || 0);
    if (Number(this.hintSelfMs || 0) >= SPOKE_MS) return minimum <= now;
    return Math.max(minimum, Date.parse(hint.shownAt || hint.at || 0) + unspokenHoldMsFor(hint.answer)) <= now;
  }

  // The wearer asked for the waiting answer now (swipe, or the phone button).
  showNextHint() {
    if (!this.active) throw new Error("no_mobile_meeting");
    this.promotePendingHint();
    this.persistDraft();
    return this.emit("next_hint");
  }

  // The state is only pushed when something happens, and "the wearer has
  // finished speaking" is precisely nothing happening. Called on a timer.
  tickHints() {
    if (!this.active) return false;
    const before = this.active.currentHint?.id || null;
    this.refreshDisplayHint();
    if ((this.active.currentHint?.id || null) === before) return false;
    this.emit("hint_advanced");
    return true;
  }

  publishHint(input = {}) {
    if (!this.active) return null;
    this.refreshDisplayHint();
    const now = this.now();
    const answer = cleanText(input.answer);
    if (!answer) return null;
    const readMs = hintReadMs(answer);
    const hint = {
      id: input.id || crypto.randomUUID(),
      at: input.at || iso(now),
      category: input.category || "NEXT_POINT",
      // `kind` tells the G2 what it is showing: an answer to say, or a question
      // to ask. Reading an interviewer question as an answer is a real failure.
      kind: cleanText(input.kind) || "answer",
      mode: MODES.has(input.mode) ? input.mode : (this.active?.mode || "conversation"),
      sourceType: cleanText(input.sourceType) || "",
      why: cleanText(input.why) || "",
      priority: Number(input.priority || 40),
      manual: input.manual === true,
      question: cleanText(input.question),
      answer,
      keyPoints: (input.keyPoints || []).map(cleanText).filter(Boolean).slice(0, 3),
      shownAt: iso(now),
      minVisibleUntil: iso(now + readMs),
      expiresAt: iso(now + Math.max(60000, readMs * 5)),
    };
    const current = this.active.currentHint;
    const sameQuestion = Boolean(current) && similarContext(current.question || current.answer, hint.question || hint.answer);
    const higher = Boolean(current) && hint.priority > Number(current.priority || 0);
    const finished = !this.wearerIsSpeaking(now) && this.hintHadItsTime(now);
    // Only an answer the wearer asked for takes the screen at once. Priority
    // decides which automatic one waits, never that it may interrupt.
    if (!current || (hint.manual && higher) || (finished && (higher || !sameQuestion))) {
      this.active.currentHint = hint;
      this.hintSelfMs = 0;
    } else if (!sameQuestion) {
      const pending = this.active.pendingHint;
      if (!pending || hint.priority >= Number(pending.priority || 0)) this.active.pendingHint = hint;
    }
    return hint;
  }

  start(input = {}) {
    if (this.active && !this.active.finishedAt) throw new Error("mobile_meeting_already_active");
    const language = LANGUAGES.has(input.language) ? input.language : "auto";
    const mode = MODES.has(input.mode) ? input.mode : "conversation";
    const selectedPrep = this.prepStore.get();
    const prepNotes = input.prepNotes != null && String(input.prepNotes).length ? String(input.prepNotes) : String(selectedPrep?.body || "");
    const stamp = iso(this.now);
    this.active = {
      id: `mobile_${stamp.replace(/[-:.TZ]/g, "").slice(0, 14)}_${crypto.randomBytes(3).toString("hex")}`,
      source: "mobile-g2",
      title: cleanText(input.title) || "New mobile meeting",
      calendarEvent: input.calendarEvent || null,
      language,
      detectedLanguage: null,
      mode,
      prepNotes: prepNotes.slice(0, MAX_PREP_CHARS),
      status: "live",
      phase: "STARTING",
      startedAt: stamp,
      lastActivityAt: stamp,
      lastAudioAt: null,
      endedReason: null,
      interrupted: false,
      pausedAt: null,
      pausedMs: 0,
      finishedAt: null,
      transcript: [],
      activePartial: "",
      copilotAnswers: [],
      interviewHints: [],
      currentHint: null,
      pendingHint: null,
      lastAutoHintAt: 0,
      lastAutoContext: "",
      audio: { source: input.audioSource || "g2-glasses", sampleRate: 16000, format: "pcm_s16le_mono", packets: 0, bytes: 0, speechMs: 0, silentPackets: 0, droppedHallucinations: 0, meanAmplitude: 0, lastGain: 1, amplifiedChunks: 0 },
      stt: { provider: "none", model: null, lastError: null, reconnects: 0 },
    };
    this.audio = []; this.audioBytes = 0; this.speakerBytes = { self: 0, other: 0, unknown: 0 };
    this.lastSelfSpeechAt = 0; this.hintSelfMs = 0;
    this.guidanceGeneration += 1;
    // transcriptVisible is deliberately carried over: the user's last choice is
    // remembered across meetings instead of silently resetting every start.
    this.presentation = { ...this.presentation, activeScreen: "copilot", meetingMode: mode, languageMode: language, meetingStatus: "starting", manualAnswerStatus: "idle", version: Number(this.presentation.version || 0) + 1, origin: "engine", eventId: crypto.randomUUID(), updatedAt: stamp };
    // Heartbeat state belongs to the session, not to the process. A previous
    // session having heartbeated says nothing about this client.
    this.lastOwnerHeartbeatAt = this.now();
    this.ownerEverSeen = false;
    this.active.phase = "LISTENING";
    this.presentation.meetingStatus = "listening";
    this.persistDraft();
    return this.emit("started");
  }

  async pause() {
    if (!this.active || !["LISTENING", "RESUMING"].includes(this.active.phase)) return this.snapshot();
    this.touchActivity("pause");
    this.active.phase = "PAUSING"; this.active.status = "paused"; this.active.pausedAt = iso(this.now);
    this.presentation.meetingStatus = "pausing";
    this.guidanceGeneration += 1;
    this.emit("pausing");
    await this.flushAudio("pause");
    if (!this.active) return this.snapshot();
    this.active.phase = "PAUSED"; this.presentation.meetingStatus = "paused";
    this.persistDraft();
    return this.emit("paused");
  }

  async resume() {
    if (!this.active || !["PAUSED", "PAUSING"].includes(this.active.phase)) return this.snapshot();
    await this.transcriptionQueue;
    if (!this.active) return this.snapshot();
    this.touchActivity("resume");
    this.active.phase = "RESUMING"; this.presentation.meetingStatus = "resuming"; this.emit("resuming");
    this.active.pausedMs += Math.max(0, this.now() - Date.parse(this.active.pausedAt));
    this.active.pausedAt = null; this.active.status = "live"; this.active.phase = "LISTENING";
    this.presentation.meetingStatus = "listening";
    this.persistDraft();
    return this.emit("resumed");
  }

  setLanguage(language) {
    if (!this.active || !LANGUAGES.has(language)) throw new Error("invalid_mobile_meeting_language");
    this.active.language = language; if (language !== "auto") this.active.detectedLanguage = language;
    this.presentation.languageMode = language;
    this.persistDraft();
    return this.emit("language_changed");
  }

  setMode(mode) {
    if (!this.active || !MODES.has(mode)) throw new Error("invalid_mobile_meeting_mode");
    if (this.active.mode === mode) return this.snapshot();
    this.active.mode = mode; this.presentation.meetingMode = mode;
    // Guidance already in flight belongs to the previous mode: a candidate
    // answer must never surface as an interviewer question. The displayed hint
    // is left alone so a manual answer being read is not yanked away.
    this.guidanceGeneration += 1;
    this.active.lastAutoHintAt = 0;
    this.active.lastAutoContext = "";
    this.active.pendingHint = null;
    // An automatic hint belongs to the mode that produced it. A manual answer
    // the user asked for is theirs, and stays until its read window closes.
    if (this.active.currentHint && this.active.currentHint.manual !== true) this.active.currentHint = null;
    this.persistDraft(); return this.emit("mode_changed");
  }

  savePrepNotes(text) {
    if (!this.active) throw new Error("no_mobile_meeting");
    this.active.prepNotes = String(text || "").slice(0, MAX_PREP_CHARS);
    this.persistDraft();
    return this.emit("prep_notes_saved");
  }

  ingestAudio(raw, options = {}) {
    if (!this.active || this.active.phase !== "LISTENING") return { accepted: false, reason: "not_listening" };
    const pcm = Buffer.isBuffer(raw) ? raw : Buffer.from(raw || []);
    if (!pcm.length) return { accepted: false, reason: "empty" };
    const stats = audioStats(pcm);
    this.active.audio.packets += 1; this.active.audio.bytes += pcm.length;
    this.active.lastAudioAt = iso(this.now());
    if (stats.mean < this.silenceFloorMean || stats.peak < this.silenceFloorPeak) { this.active.audio.silentPackets += 1; return { accepted: false, reason: "silence", stats }; }
    this.active.audio.speechMs += stats.durationMs;
    const role = speakerRole(options.speakerRole);
    this.speakerBytes[role] = (this.speakerBytes[role] || 0) + pcm.length;
    if (role === "self") {
      this.lastSelfSpeechAt = this.now();
      this.hintSelfMs = Number(this.hintSelfMs || 0) + stats.durationMs;
    }
    this.audio.push(pcm); this.audioBytes += pcm.length;
    this.touchActivity("audio");
    if (this.audioBytes >= this.audioFlushBytes) void this.flushAudio("threshold");
    this.emit("audio");
    return { accepted: true, stats };
  }

  flushAudio(reason = "manual") {
    if (!this.audioBytes || !this.active) return this.transcriptionQueue;
    const sessionId = this.active.id;
    const raw = Buffer.concat(this.audio); this.audio = []; this.audioBytes = 0;
    // Lift a quiet glasses signal to something the transcriber can read, the
    // same way the HTTP voice-search path has done since that work landed.
    const normalized = normalizeSpeechPcm(raw, this.silenceFloorMean);
    const pcm = normalized.buffer;
    if (this.active) {
      this.active.audio.meanAmplitude = Math.round(normalized.mean);
      this.active.audio.lastGain = normalized.gain;
      if (normalized.gain > 1) this.active.audio.amplifiedChunks = (this.active.audio.amplifiedChunks || 0) + 1;
    }
    const tally = this.speakerBytes; this.speakerBytes = { self: 0, other: 0, unknown: 0 };
    const segmentSpeaker = tally.self === tally.other ? "unknown" : (tally.self > tally.other ? "self" : "other");
    this.transcriptionQueue = this.transcriptionQueue.then(async () => {
      if (!this.active || this.active.id !== sessionId) return;
      // Deliberately no placeholder here. Showing "Transcribing…" and then
      // swapping it for the sentence makes the display look indecisive; the
      // sentence simply appears when it is ready.
      this.emit("transcribing");
      try {
        // The RESOLVED language, not the raw session setting.
        //
        // On AUTO the session language stays "auto" for the whole meeting, and
        // "auto" is not a language hint any transcriber accepts — so every
        // two-second chunk was detected independently, from a couple of seconds
        // of speech, with nothing carried over. A Portuguese meeting came back
        // as Spanish. Once enough has been heard to know the language,
        // answerLanguage() returns it and every later chunk is transcribed with
        // that hint, which is both more accurate and stops the language
        // flipping mid-meeting. Before anything is known it still returns
        // "auto", so the first chunks detect freely, as they must.
        const result = await this.transcribe(pcm, { language: this.answerLanguage(), sampleRate: 16000, purpose: "mobile_meeting", reason });
        const text = transcriptTextOf(result);
        this.active.stt.provider = result?.provider || this.active.stt.provider;
        this.active.stt.model = result?.model || this.active.stt.model;
        this.active.stt.lastError = null;
        this.active.detectedLanguage = result?.language || this.active.detectedLanguage;
        if (!text || HALLUCINATIONS.some((pattern) => pattern.test(text))) {
          if (text) this.active.audio.droppedHallucinations += 1;
          this.active.activePartial = ""; this.emit("transcript_suppressed"); return;
        }
        // Script gate. A line written in a system this meeting has never used is
        // an invention on top of room noise, not a turn somebody took. Held to a
        // clear majority so a Latin sentence quoting a foreign word survives.
        const expectedScript = expectedScriptFor();
        const observed = dominantScript(text);
        if (expectedScript && observed.script && observed.script !== expectedScript && observed.confidence >= 0.5) {
          this.active.audio.droppedHallucinations += 1;
          this.active.activePartial = "";
          this.emit("transcript_suppressed");
          return;
        }
        const previous = this.active.transcript.at(-1)?.text || "";
        if (cleanText(previous).toLowerCase() === text.toLowerCase()) { this.active.activePartial = ""; return; }
        // Storage gate: nothing that is not real text reaches the transcript
        // array, so a future regression upstream cannot poison saved meetings.
        if (typeof text !== "string" || !text.trim() || isStringifiedObject(text)) {
          this.active.activePartial = "";
          if (isStringifiedObject(text)) this.active.audio.droppedHallucinations += 1;
          this.emit("transcript_suppressed");
          return;
        }
        const segment = { id: crypto.randomUUID(), at: iso(this.now), elapsedMs: this.elapsedMs(), text, final: true, speaker: segmentSpeaker, language: cleanText(result?.language, "stt_language") || this.active.detectedLanguage || this.active.language };
        this.active.transcript.push(segment); this.active.activePartial = "";
        this.resolveDetectedLanguage();
        // gpt-4o-mini-transcribe hands back no language at all, so a two-second
        // clip of noise that survived every gate used to be reason enough to
        // spend an LLM call. "Eh, what?" and "Tell me." both did exactly that.
        const words = text.trim().split(/\s+/).filter(Boolean).length;
        const substantial = words >= MIN_AUTO_GUIDANCE_WORDS;
        if ((isQuestion(text) && substantial) || (this.active.mode === "interviewer" && substantial)) {
          this.scheduleAutomaticGuidance(text, segmentSpeaker);
        }
        this.persistDraft(); this.emit("transcript_final");
      } catch (error) {
        this.active.activePartial = ""; this.active.stt.lastError = String(error?.message || error); this.active.stt.reconnects += 1;
        this.emit("stt_error");
      }
    });
    return this.transcriptionQueue;
  }

  transcriptText() { return (this.active?.transcript || []).map((item) => item.text).join("\n"); }

  // "what the transcriber detected" is only useful when the transcriber says
  // anything, and the model this product runs on says nothing. Without this the
  // session sat on detectedLanguage: "auto" for its whole life and every Copilot
  // answer chose its own language — a French reply to a Portuguese speaker, then
  // an English one, in the same meeting.
  //
  // The wearer's explicit choice is never overridden; this only fills the gap
  // AUTO leaves, and only once enough ordinary words have been heard to be sure.
  resolveDetectedLanguage() {
    if (!this.active) return null;
    if (this.active.language !== "auto") return this.active.language;
    if (LANGUAGES.has(this.active.detectedLanguage) && this.active.detectedLanguage !== "auto") {
      return this.active.detectedLanguage;
    }
    const heard = (this.active.transcript || []).map((item) => item.text).join(" ");
    const guess = guessLatinLanguage(heard);
    if (guess) this.active.detectedLanguage = guess;
    return guess;
  }

  // On AUTO the session language stays "auto" forever, so the answer language
  // has to come from what the transcriber actually detected.
  answerLanguage() {
    const language = cleanText(this.active?.language);
    if (LANGUAGES.has(language) && language !== "auto") return language;
    const detected = cleanText(this.active?.detectedLanguage);
    return LANGUAGES.has(detected) && detected !== "auto" ? detected : "auto";
  }

  // The candidate's latest turn: the trailing final segments that are not
  // questions. Interviewer follow-ups build on this, not on one stray sentence.
  latestCandidateTurn() {
    const items = this.active?.transcript || [];
    const collected = [];
    for (let index = items.length - 1; index >= 0 && collected.length < MAX_CANDIDATE_TURN_SEGMENTS; index -= 1) {
      const value = cleanText(items[index].text);
      if (!value) continue;
      // The wearer is the interviewer here: their own speech ends the
      // candidate's turn, it is never part of it.
      if (speakerRole(items[index].speaker) === "self") break;
      if (opensQuestion(value)) break;
      collected.unshift(value);
      while (collected.length > 1 && collected.join(" ").length > MAX_CANDIDATE_TURN_CHARS) collected.shift();
    }
    return collected.join(" ").slice(0, MAX_CANDIDATE_TURN_CHARS);
  }

  scheduleAutomaticGuidance(text, speaker = "unknown") {
    if (!this.active || this.active.phase !== "LISTENING") return false;
    const segment = cleanText(text);
    const role = speakerRole(speaker);
    const interviewer = this.active.mode === "interviewer";
    // Interview modes are about the other person. In Candidate mode the user's
    // own words are their answer, not a question to answer; in Interviewer mode
    // they are the question being asked, not the candidate's reply. "unknown"
    // keeps the previous behaviour for older hosts and the phone microphone.
    if (role === "self" && (interviewer || this.active.mode === "interview")) return false;
    // Gate the interviewer on the whole turn, not the newest fragment: STT
    // splits a long answer into short segments, and none of them alone would
    // ever clear the "substantive" bar.
    const context = interviewer ? (this.latestCandidateTurn() || segment) : segment;
    if (interviewer) {
      if (opensQuestion(segment) || context.split(/\s+/).filter(Boolean).length < MIN_CANDIDATE_ANSWER_WORDS) return false;
    } else if (!isQuestion(segment)) return false;
    const now = this.now();
    if (now - Number(this.active.lastAutoHintAt || 0) < 10000 || similarContext(this.active.lastAutoContext, context)) return false;
    this.active.lastAutoHintAt = now;
    this.active.lastAutoContext = context;
    const sessionId = this.active.id;
    const generation = this.guidanceGeneration;
    // The dedupe key is claimed before the work runs, so anything that ends
    // without publishing must release it. Otherwise one cancelled or failed
    // request blocks that topic for the rest of the meeting.
    const release = () => { if (this.active?.id === sessionId) this.active.lastAutoContext = ""; };
    this.copilotQueue = this.copilotQueue.then(async () => {
      if (!this.active || this.active.id !== sessionId || this.active.phase !== "LISTENING" || generation !== this.guidanceGeneration) return release();
      let result;
      if (this.active.mode === "interview") result = await this.createInterviewHint(segment, true);
      else if (this.active.mode === "interviewer") result = await this.createInterviewerHint(context, true);
      else result = await this.answer(segment, { automatic: true, category: "ANSWER" });
      if (result?.suppressed || result?.degraded) release();
    }).catch((error) => {
      release();
      if (this.active?.id === sessionId) { this.active.copilotLastError = String(error?.message || error); this.emit("copilot_error"); }
    });
    return true;
  }

  // Pressing Answer moments after someone spoke must use what they said. The
  // transcription of that speech can still be in flight, and answering into an
  // empty transcript produced a truthful but useless "no evidence yet" instead
  // of the answer the user just asked for.
  async settleTranscriptForManualAnswer() {
    if (!this.active || this.active.phase !== "LISTENING") return;
    if (this.active.transcript.length) return;
    this.flushAudio("manual_answer");
    await Promise.race([
      this.transcriptionQueue,
      new Promise((resolve) => { const timer = setTimeout(resolve, MANUAL_ANSWER_TRANSCRIPT_WAIT_MS); if (typeof timer?.unref === "function") timer.unref(); }),
    ]);
  }

  // A failed or timed-out answer must leave a recoverable state instead of a
  // Copilot stuck on "loading" forever.
  async route(request, options = {}) {
    try {
      return await this.copilotRouter.answer(request);
    } catch (error) {
      if (this.active) {
        this.active.copilotLastError = String(error?.message || error);
        if (options.automatic !== true) this.presentation.manualAnswerStatus = "error";
        this.persistDraft(); this.emit("copilot_error");
      }
      throw error;
    }
  }

  async answer(question = "", options = {}) {
    if (!this.active) throw new Error("no_mobile_meeting");
    const prompt = cleanText(question);
    const sessionId = this.active.id;
    const generation = this.guidanceGeneration;
    this.presentation.manualAnswerStatus = options.automatic === true ? this.presentation.manualAnswerStatus : "loading";
    this.emit("copilot_loading");
    if (options.automatic !== true) await this.settleTranscriptForManualAnswer();
    const routed = await this.route({ question: prompt, title: this.active.title, mode: this.active.mode, language: this.answerLanguage(), prepNotes: this.active.prepNotes, transcript: this.transcriptText() }, options);
    if (!this.active || this.active.id !== sessionId || generation !== this.guidanceGeneration || ["PAUSING", "PAUSED", "STOPPING", "COMPLETED"].includes(this.active.phase)) return { ...routed, suppressed: true };
    const item = { ...routed, answer: routed.shortAnswer, automatic: options.automatic === true, category: options.category || "ANSWER" };
    this.active.copilotAnswers.unshift(item); this.active.copilotAnswers = this.active.copilotAnswers.slice(0, 20);
    this.publishHint({ ...item, manual: !item.automatic, priority: item.automatic ? 80 : 100 });
    this.presentation.manualAnswerStatus = routed.degraded ? "error" : "ready";
    this.persistDraft(); this.emit("copilot_answer"); return item;
  }

  async createInterviewHint(question = "", automatic = false) {
    if (!this.active) throw new Error("no_mobile_meeting");
    const sessionId = this.active.id; const generation = this.guidanceGeneration;
    if (!automatic) { this.presentation.manualAnswerStatus = "loading"; this.emit("copilot_loading"); await this.settleTranscriptForManualAnswer(); }
    const detectedQuestion = cleanText(question) || cleanText(this.active?.transcript.at(-1)?.text);
    const routed = await this.route({ question: detectedQuestion, title: this.active.title, mode: "interview", language: this.answerLanguage(), prepNotes: this.active.prepNotes, transcript: this.transcriptText() }, { automatic });
    if (!this.active || this.active.id !== sessionId || (automatic && (generation !== this.guidanceGeneration || this.active.phase !== "LISTENING"))) return { ...routed, suppressed: true };
    const hint = { ...routed, answer: routed.shortAnswer, automatic, question: detectedQuestion };
    this.active.interviewHints.unshift(hint); this.active.interviewHints = this.active.interviewHints.slice(0, 20);
    this.publishHint({ ...hint, category: "INTERVIEW_HINT", manual: !automatic, priority: automatic ? 90 : 100 });
    if (!automatic) this.presentation.manualAnswerStatus = routed.degraded ? "error" : "ready";
    this.persistDraft(); this.emit("interview_hint"); return hint;
  }

  async createInterviewerHint(context = "", automatic = false) {
    if (!this.active) throw new Error("no_mobile_meeting");
    const sessionId = this.active.id; const generation = this.guidanceGeneration;
    if (!automatic) { this.presentation.manualAnswerStatus = "loading"; this.emit("copilot_loading"); await this.settleTranscriptForManualAnswer(); }
    const candidateAnswer = cleanText(context) || this.latestCandidateTurn();
    const routed = await this.route({ question: "", candidateAnswer, title: this.active.title, mode: "interviewer", language: this.answerLanguage(), prepNotes: this.active.prepNotes, transcript: this.transcriptText() }, { automatic });
    if (!this.active || this.active.id !== sessionId || (automatic && (generation !== this.guidanceGeneration || this.active.phase !== "LISTENING"))) return { ...routed, suppressed: true };
    const hint = { ...routed, answer: routed.shortAnswer, automatic, question: candidateAnswer, strategy: "interviewer_question" };
    this.active.interviewHints.unshift(hint); this.active.interviewHints = this.active.interviewHints.slice(0, 20);
    this.publishHint({ ...hint, category: "INTERVIEWER_QUESTION", manual: !automatic, priority: automatic ? 90 : 100 });
    if (!automatic) this.presentation.manualAnswerStatus = routed.degraded ? "error" : "ready";
    this.persistDraft(); this.emit("interviewer_hint"); return hint;
  }

  savePrepNote(input = {}) {
    const note = this.prepStore.save(input);
    if (this.active && input.applyToMeeting !== false) this.active.prepNotes = note.body;
    this.presentation.selectedPrepNoteId = note.id;
    this.persistDraft(); this.emit("prep_library_saved"); return note;
  }

  selectPrepNote(id) {
    const note = this.prepStore.select(id);
    if (this.active) this.active.prepNotes = note.body;
    this.presentation.selectedPrepNoteId = note.id;
    this.persistDraft(); this.emit("prep_library_selected"); return note;
  }

  deletePrepNote(id) { const deleted = this.prepStore.delete(id); this.presentation.selectedPrepNoteId = this.prepStore.index.selectedId; this.emit("prep_library_deleted"); return deleted; }

  draftPath(id) { return path.join(this.storageDir, id + ".json"); }

  // Every meaningful thing that happens in a session refreshes this. The
  // watchdog and the draft-restore rule both measure abandonment from it, so a
  // session that is genuinely being used can never look abandoned.
  touchActivity(kind = "activity") {
    if (!this.active) return;
    const now = this.now();
    this.active.lastActivityAt = iso(now);
    if (kind === "audio") this.active.lastAudioAt = iso(now);
  }

  // Called by the service boundary when the phone says it is still there.
  noteOwnerHeartbeat() {
    this.lastOwnerHeartbeatAt = this.now();
    this.ownerEverSeen = true;
    this.touchActivity("heartbeat");
    return this.snapshot();
  }

  // Why a session counts as abandoned, or null when it does not.
  abandonReason(now = this.now()) {
    const session = this.active;
    if (!session || session.finishedAt) return null;
    if (["STOPPING", "COMPLETED"].includes(session.phase)) return null;
    const startedAt = Date.parse(session.startedAt);
    if (Number.isFinite(startedAt) && now - startedAt > ABSOLUTE_SESSION_CAP_MS) return "absolute_cap";
    const lastActivity = Date.parse(session.lastActivityAt || session.startedAt) || startedAt;
    const ownerStale = this.ownerEverSeen && now - this.lastOwnerHeartbeatAt > OWNER_HEARTBEAT_GRACE_MS;
    if (ownerStale) return "owner_gone";
    if (session.phase === "LISTENING") {
      const lastAudio = Date.parse(session.lastAudioAt || session.startedAt) || startedAt;
      if (now - lastAudio > AUDIO_SILENCE_ABANDON_MS) return "no_audio";
    }
    if (["PAUSED", "PAUSING"].includes(session.phase) && now - lastActivity > PAUSED_ABANDON_MS) return "paused_too_long";
    return null;
  }

  // Runs on a timer in the service. Returns the finish result when it acted.
  async runWatchdog(now = this.now()) {
    const reason = this.abandonReason(now);
    if (!reason) return null;
    const id = this.active?.id;
    this.watchdogEvents.unshift({ at: iso(now), id, reason });
    this.watchdogEvents = this.watchdogEvents.slice(0, 20);
    // Bill the session only for the time it was actually being used.
    return this.finish({ reason, status: "interrupted", endAt: Date.parse(this.active.lastActivityAt || this.active.startedAt) || now });
  }

  // Drafts that are provably over — already in the saved index, or idle far
  // longer than any real interruption — are deleted rather than resurrected.
  sweepStaleDrafts(keepId = null) {
    const removed = [];
    let files = [];
    try { files = fs.readdirSync(this.storageDir).filter((name) => /^mobile_.*\.json$/.test(name)); } catch { return removed; }
    const finishedIds = new Set(this.recent.map((item) => String(item.id || "")));
    const now = this.now();
    for (const name of files) {
      const id = name.replace(/\.json$/, "");
      if (keepId && id === keepId) continue;
      let draft = null;
      try { draft = JSON.parse(fs.readFileSync(path.join(this.storageDir, name), "utf8")); } catch { draft = null; }
      const idle = draft ? now - (Date.parse(draft.lastActivityAt || draft.startedAt) || 0) : Infinity;
      // An unparseable draft is left alone. It may be a truncated write that is
      // worth nothing, but deleting a file we could not read is not our call.
      if (!draft) continue;
      const alreadySaved = Boolean(draft.finishedAt) || finishedIds.has(id);
      const superseded = alreadySaved || idle > DRAFT_RESTORE_MAX_IDLE_MS;
      if (!superseded) continue;
      // An orphan that was never saved still holds a real transcript. Finalise
      // it as interrupted so nothing is lost, then drop the draft.
      if (!alreadySaved) {
        try {
          const lastActivity = Date.parse(draft.lastActivityAt || draft.startedAt) || now;
          const orphan = { ...draft, status: "interrupted", phase: "COMPLETED", pausedAt: null, endedReason: "orphan_draft", finishedAt: iso(Math.max(lastActivity, Date.parse(draft.startedAt) || lastActivity)) };
          this.persistCompleted(orphan);
          removed.push({ id, idleMs: Number.isFinite(idle) ? idle : null, action: "finalized" });
        } catch (error) {
          // Could not save it: keep the draft. Deleting an unsaved session
          // because the save failed would be the one unrecoverable outcome.
          removed.push({ id, idleMs: Number.isFinite(idle) ? idle : null, action: "kept", error: String(error && error.message ? error.message : error) });
        }
        continue;
      }
      try { fs.unlinkSync(path.join(this.storageDir, name)); removed.push({ id, idleMs: Number.isFinite(idle) ? idle : null, action: "deleted" }); } catch { /* best effort */ }
    }
    return removed;
  }

  persistDraft() {
    if (!this.active) return;
    fs.mkdirSync(this.storageDir, { recursive: true });
    atomicWrite(path.join(this.storageDir, `${this.active.id}.json`), `${JSON.stringify({ ...this.active, elapsedMs: this.elapsedMs() }, null, 2)}\n`);
    atomicWrite(path.join(this.storageDir, "presentation.json"), `${JSON.stringify(this.presentation, null, 2)}\n`);
  }

  // Writes the durable record for a session and removes its live draft. Shared
  // by finish() and by orphan recovery, so a session can only ever be recorded
  // once and can never leave a "live" draft behind for the next start to adopt.
  persistCompleted(session) {
    const elapsedMs = this.elapsedMs(session);
    fs.mkdirSync(this.storageDir, { recursive: true });
    const base = `${session.startedAt.slice(0, 10)}-${safeName(session.title)}-${session.id.slice(-6)}`;
    const jsonPath = path.join(this.storageDir, `${base}.json`);
    const mdPath = path.join(this.storageDir, `${base}.md`);
    atomicWrite(jsonPath, `${JSON.stringify({ ...session, elapsedMs }, null, 2)}\n`);
    const transcript = (Array.isArray(session.transcript) ? session.transcript : [])
      .map((item) => `- [${Math.floor(item.elapsedMs / 60000)}:${String(Math.floor(item.elapsedMs / 1000) % 60).padStart(2, "0")}] ${item.text}`).join("\n");
    atomicWrite(mdPath, `---\nsource: mobile-g2\nmobile_meeting_id: ${session.id}\ntitle: ${JSON.stringify(session.title)}\nstarted_at: ${session.startedAt}\nfinished_at: ${session.finishedAt}\nstatus: ${session.status}\nended_reason: ${session.endedReason || "user_finish"}\nlanguage: ${session.language}\nmode: ${session.mode}\n---\n\n# ${session.title}\n\n## Transcript\n\n${transcript || "(empty)"}\n`);
    this.recent = this.recent.filter((item) => String(item.id || "") !== String(session.id));
    this.recent.unshift({ id: session.id, title: session.title, startedAt: session.startedAt, finishedAt: session.finishedAt, elapsedMs, status: session.status, endedReason: session.endedReason || "user_finish", source: "mobile-g2", file: mdPath });
    this.recent = this.recent.slice(0, 20);
    atomicWrite(path.join(this.storageDir, "index.json"), `${JSON.stringify({ source: "mobile-g2", sessions: this.recent }, null, 2)}\n`);
    // The draft is the thing that used to resurrect. It goes last, once the
    // durable record is safely on disk.
    try { fs.unlinkSync(this.draftPath(session.id)); } catch { /* already gone */ }
    return { ...session, elapsedMs, files: { json: jsonPath, markdown: mdPath } };
  }

  async finish(options = {}) {
    if (!this.active) return this.snapshot();
    if (this.active.phase === "STOPPING") return this.snapshot();
    const sessionId = this.active.id;
    this.active.phase = "STOPPING"; this.active.status = "stopping"; this.presentation.meetingStatus = "stopping";
    // Capture stops before the slow work, and anything still in flight belongs
    // to a generation that can no longer publish.
    this.guidanceGeneration += 1;
    this.emit("stopping");
    await this.flushAudio("finish");
    if (!this.active || this.active.id !== sessionId) return this.snapshot();
    const startedMs = Date.parse(this.active.startedAt);
    const requestedEnd = Number(options.endAt);
    const endMs = Number.isFinite(requestedEnd) ? Math.max(requestedEnd, startedMs) : this.now();
    // Accrue the in-flight pause only up to the moment the session actually
    // ends, never past it.
    if (this.active.pausedAt) this.active.pausedMs += Math.max(0, Math.min(endMs, this.now()) - Date.parse(this.active.pausedAt));
    this.active.pausedAt = null;
    this.active.status = options.status === "interrupted" ? "interrupted" : "finished";
    this.active.phase = "COMPLETED";
    this.active.finishedAt = iso(endMs);
    this.active.endedReason = cleanText(options.reason) || "user_finish";
    this.active.currentHint = null;
    this.active.pendingHint = null;
    const completed = this.persistCompleted(this.active);
    this.active = null;
    this.presentation = { ...this.presentation, activeScreen: "home", meetingStatus: completed.status === "interrupted" ? "interrupted" : "completed", manualAnswerStatus: "idle", version: Number(this.presentation.version || 0) + 1, origin: "engine", eventId: crypto.randomUUID(), updatedAt: iso(this.now) };
    this.emit("finished");
    return { ok: true, completed, state: this.snapshot() };
  }
}

module.exports = { MobileMeetingEngine, LANGUAGES, MODES, PHASES, audioStats, overlapMerge, isQuestion };

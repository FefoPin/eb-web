"use strict";

// Transcript hygiene: decide whether an STT output is real speech, and score
// transcript quality.
//
// The decisive signal is AUDIO EVIDENCE, not text. `meeting_vad.js` records
// which stretches of the provider stream actually contained speech, on the same
// clock the provider stamps its tokens with, so a finalized segment can be
// matched against the audio it really came from. A segment whose time range
// overlaps no speech was not spoken by anyone, whatever it says and in whatever
// language it says it.
//
// That ordering matters. The previous version of this file judged segments by
// script (CJK/Cyrillic/Arabic ranges) plus a list of literal phrases harvested
// from one bad meeting. It could not see a Latin-script hallucination at all:
// "Hallo!", "Skal vi ta pilaren?", "Szybciej!" and "Buon giorno." score zero on
// every one of those tests and sailed straight into the transcript. Script and
// phrase checks are kept below, but demoted to weak corroborating signals.
//
// Pure functions, no I/O — unit-testable in isolation.

const { normalizeToSupported, getTranscriptionConfig } = require("./transcription_config");

// Fixed caption artifacts. These are a genuine cross-provider phenomenon: they
// come from subtitle text in the training data and are emitted verbatim on
// unintelligible audio. The list deliberately contains ONLY such artifacts.
//
// Words that were merely observed once in a bad meeting ("na przykład",
// "Boşver", "Siebe", "Kocaeli'de", "Vlak je zanechšíkly", "Mindenki másképp
// csinálja") used to live here. They were a blacklist standing in for an
// architecture: they only ever suppressed those exact strings, while the next
// hallucination in the same class walked through. The evidence and language
// gates below cover the whole class, so the blacklist entries are gone.
const HALLUCINATION_PHRASES = [
  "thank you for watching",
  "thanks for watching",
  "please subscribe",
  "subscribe to my channel",
  "like and subscribe",
  "see you in the next video",
  "see you next time",
  "amara.org",
  "subtitles by",
  "transcription by",
  "ご視聴ありがとうございました",
  "ご視聴ありがとうございます",
  "チャンネル登録",
  "字幕",
  "다음 영상에서 만나요",
  "시청해 주셔서 감사합니다",
  "구독",
  "спасибо за просмотр",
  "продолжение следует",
  "merci d'avoir regardé",
  "sous-titres réalisés",
  "obrigado por assistir",
  "gracias por ver",
];

// Scripts that are very unlikely in this user's EN/PT/FR meetings.
const NON_LATIN_RANGES = [
  /[぀-ヿ]/, // Hiragana/Katakana
  /[㐀-鿿]/, // CJK
  /[가-힯]/, // Hangul
  /[Ѐ-ӿ]/, // Cyrillic
  /[؀-ۿ]/, // Arabic
  /[฀-๿]/, // Thai
  /[֐-׿]/, // Hebrew
  /[ऀ-ॿ]/, // Devanagari
];

// Below this mean-amplitude (0..32767 int16 scale) the STT output is treated as
// low-confidence, so the aggressive filters (foreign-script, repetition) apply.
const LOW_CONFIDENCE_AMPLITUDE = Number(process.env.G2_STT_LOW_CONFIDENCE_AMPLITUDE || 130);
const LOW_CONFIDENCE_THRESHOLD = Number(process.env.G2_STT_LOW_CONFIDENCE_THRESHOLD || 0.45);
// Hard caps on the repeat-detection buffers. See TranscriptHygieneMonitor.classify.
const MAX_REPEAT_HISTORY = Number(process.env.G2_MAX_REPEAT_HISTORY || 200);

const DECISIONS = Object.freeze({
  KEEP: "KEEP",
  SUPPRESS_DUPLICATE: "SUPPRESS_DUPLICATE",
  SUPPRESS_LOW_CONFIDENCE_SILENCE: "SUPPRESS_LOW_CONFIDENCE_SILENCE",
  SUPPRESS_REPEATED_HALLUCINATION: "SUPPRESS_REPEATED_HALLUCINATION",
  // The gate says no speech overlapped this segment's time range.
  SUPPRESS_NO_SPEECH: "SUPPRESS_NO_SPEECH",
  // The provider identified a language the product does not support, and the
  // audio does not back the segment up. Unsupported language during silence is
  // the single strongest hallucination signal this pipeline has.
  SUPPRESS_UNSUPPORTED_LANGUAGE_SILENCE: "SUPPRESS_UNSUPPORTED_LANGUAGE_SILENCE",
  REVIEW: "REVIEW",
});

/**
 * Fold the various audio signals into one verdict.
 *
 * `speechEvidence` comes from MeetingVad.evidenceForWindow() and is authoritative
 * when `known` is true, because it is aligned to the segment's own time range.
 * `audioLevel` is the legacy instantaneous level and is only consulted when the
 * aligned evidence is unavailable — it describes the audio arriving *now*, which
 * for a provider final is 1-2 s later than the audio that produced it.
 */
function readEvidence(options = {}, config = getTranscriptionConfig()) {
  const protection = config.hallucinationProtection;
  const evidence = options.speechEvidence;
  const confidence = options.confidence === null || options.confidence === undefined || options.confidence === ""
    ? Number.NaN
    : Number(options.confidence);
  const weakConfidence = Number.isFinite(confidence) && confidence < protection.lowConfidence;

  if (evidence && evidence.known === true) {
    const coverage = Number(evidence.coverage) || 0;
    const hasSpeech = coverage >= protection.minSpeechCoverage;
    return {
      aligned: true,
      coverage,
      hasSpeech,
      // "Silence" here is a measurement, not an inference.
      silence: !hasSpeech,
      weakAudio: !hasSpeech || (Number(evidence.meanAmplitude) || 0) < protection.lowAmplitude,
      weakConfidence,
      confidence,
    };
  }

  const audioLevel = Number(options.audioLevel);
  const weakAudio = Number.isFinite(audioLevel) && audioLevel < protection.lowAmplitude;
  return {
    aligned: false,
    coverage: null,
    // Without aligned evidence we must not claim to know there was speech, and
    // we must not claim to know there wasn't. Only an explicit silence flag counts.
    hasSpeech: !weakAudio,
    silence: options.silence === true,
    weakAudio,
    weakConfidence,
    confidence,
  };
}
const FILLER_WORDS = new Set([
  "ouais", "euh", "hum", "uh", "um", "hmm",
  "yes", "yeah", "yep", "yea", "okay", "ok",
  "oui", "sim", "si", "ja",
]);

function lowInformationTokens(text) {
  return normalize(text).replace(/[^a-z\s]/g, " ").split(/\s+/).filter(Boolean);
}

function isLowInformationText(text) {
  const tokens = lowInformationTokens(text);
  return tokens.length > 0
    && tokens.length <= 6
    && tokens.every((token) => FILLER_WORDS.has(token));
}

function stripStandaloneLowInformation(text) {
  const raw = String(text || "").trim();
  if (!raw) return { text: "", removed: 0 };
  const fragments = raw.match(/[^.!?]+[.!?]*/g) || [raw];
  const kept = [];
  let removed = 0;
  for (const fragment of fragments) {
    if (isLowInformationText(fragment)) {
      removed += 1;
    } else {
      kept.push(fragment.trim());
    }
  }
  return {
    text: kept.join(" ").replace(/\s+([.,!?;:])/g, "$1").replace(/\s+/g, " ").trim(),
    removed,
  };
}

function sanitizeAcknowledgementFlood(text, options = {}) {
  const raw = String(text || "");
  const minimumRemoved = Number(options.minimumRemoved ?? 20);
  const minimumDensity = Number(options.minimumDensity ?? 0.05);
  let removed = 0;
  const cleanedLines = raw.split(/\r?\n/).map((line) => {
    const speakerMatch = line.match(/^(\*\*\[[^\]]+\]\s+.*?:\*\*\s*)(.*)$/);
    const prefix = speakerMatch ? speakerMatch[1] : "";
    const body = speakerMatch ? speakerMatch[2] : line;
    const result = stripStandaloneLowInformation(body);
    removed += result.removed;
    if (prefix && !result.text) return "";
    return `${prefix}${result.text}`.trimEnd();
  });
  const words = lowInformationTokens(raw).length;
  const density = words ? removed / words : 0;
  const flood = removed >= minimumRemoved && density >= minimumDensity;
  return {
    text: flood ? cleanedLines.filter((line, index, lines) => line || lines[index - 1] !== "").join("\n") : raw,
    modified: flood,
    removed,
    density,
  };
}

function normalize(text) {
  return String(text || "")
    .normalize("NFD")
    .replace(/[̀-ͯ]/g, "")
    .toLowerCase()
    .trim();
}

// Normalized once at load: this loop runs on every finalized segment, and
// re-normalizing 23 constant strings each time was the single largest cost in
// the commit path (measured, see benchmark_transcript_pipeline.js).
const NORMALIZED_HALLUCINATION_PHRASES = HALLUCINATION_PHRASES.map((phrase) => ({ phrase, np: normalize(phrase) }));

// One combined test for "does this contain any non-Latin letter at all". The
// answer is no for essentially every en/fr/pt segment, and answering it once
// avoids running eight range tests per character on the hot path.
const ANY_NON_LATIN = new RegExp(NON_LATIN_RANGES.map((re) => re.source).join("|"));

function nonLatinFraction(text) {
  const raw = String(text || "");
  if (!ANY_NON_LATIN.test(raw)) return 0;
  const letters = raw.replace(/[^\p{L}]/gu, "");
  if (!letters.length) return 0;
  let nonLatin = 0;
  for (const ch of letters) {
    if (NON_LATIN_RANGES.some((re) => re.test(ch))) nonLatin += 1;
  }
  return nonLatin / letters.length;
}

function isRepetitionLoop(text, lowConfidence = true) {
  const tokens = normalize(text).split(/[\s.,!?;:]+/).filter(Boolean);
  if (tokens.length < 4) return false;
  const unique = new Set(tokens);
  if (lowConfidence) return unique.size <= Math.max(1, Math.floor(tokens.length / 4));
  return tokens.length >= 6 && unique.size === 1;
}

function classifyTranscript(text, options = {}) {
  const raw = String(text || "").trim();
  if (!raw) {
    return {
      decision: DECISIONS.SUPPRESS_LOW_CONFIDENCE_SILENCE,
      suppress: true,
      hallucination: true,
      reason: "empty",
    };
  }
  const config = options.config || getTranscriptionConfig();
  const protection = config.hallucinationProtection;
  const evidence = readEvidence(options, config);
  const weakAudio = evidence.weakAudio;
  const weakConfidence = evidence.weakConfidence;
  const verifiedLowEvidence = options.silence === true
    || (evidence.aligned ? evidence.silence : (weakAudio && (weakConfidence || !Number.isFinite(evidence.confidence))));
  const norm = normalize(raw);
  const tokens = norm.split(/\s+/).filter(Boolean);

  // ---------------------------------------------------------------------
  // Tier 1 — aligned audio evidence. Highest precedence and content-blind.
  //
  // This is the gate that catches "Hallo!" / "Szybciej!" / "Buon giorno." It
  // does not know or care that they are German, Polish or Italian: it knows the
  // VAD measured no speech across the time range the provider stamped on them.
  // ---------------------------------------------------------------------
  if (protection.enabled && protection.requireAudioEvidence && evidence.aligned && !evidence.hasSpeech) {
    return {
      decision: DECISIONS.SUPPRESS_NO_SPEECH,
      suppress: true,
      hallucination: true,
      reason: `no_speech_in_segment_window:${evidence.coverage.toFixed(2)}`,
    };
  }

  // ---------------------------------------------------------------------
  // Tier 2 — unsupported language.
  //
  // The product supports en / fr / pt-BR. A provider language identification
  // outside that set can never be adopted (see the AUTO-mode detector), and
  // when the audio does not clearly back the segment up it is treated as
  // evidence of a hallucination rather than as a language.
  //
  // Deliberately NOT suppressed when the audio is strong: a French speaker
  // saying "the API Checkout release" can trip the provider's language ID, and
  // §32 requires that speech to survive.
  // ---------------------------------------------------------------------
  const providerLanguage = options.providerLanguage ?? options.detectedLanguage ?? null;
  if (protection.enabled && protection.unsupportedLanguageSignal
    && providerLanguage != null && String(providerLanguage).trim() !== ""
    && normalizeToSupported(providerLanguage) === null) {
    const backedByAudio = evidence.aligned ? evidence.hasSpeech : !weakAudio;
    if (!backedByAudio || weakConfidence) {
      return {
        decision: DECISIONS.SUPPRESS_UNSUPPORTED_LANGUAGE_SILENCE,
        suppress: true,
        hallucination: true,
        reason: `unsupported_language_without_audio_evidence:${String(providerLanguage).slice(0, 12)}`,
      };
    }
    return {
      decision: DECISIONS.REVIEW,
      suppress: false,
      hallucination: false,
      reason: `unsupported_language_with_audio_evidence:${String(providerLanguage).slice(0, 12)}`,
    };
  }

  for (const { phrase, np } of NORMALIZED_HALLUCINATION_PHRASES) {
    if (norm === np || (norm.includes(np) && np.length >= norm.length * 0.6)) {
      if (verifiedLowEvidence) {
        return {
          decision: DECISIONS.SUPPRESS_LOW_CONFIDENCE_SILENCE,
          suppress: true,
          hallucination: true,
          reason: `known_phrase_during_low_evidence:${phrase}`,
        };
      }
      return {
        decision: DECISIONS.REVIEW,
        suppress: false,
        hallucination: false,
        reason: `known_phrase_with_audio_evidence:${phrase}`,
      };
    }
  }

  if (isRepetitionLoop(raw, verifiedLowEvidence)) {
    if (verifiedLowEvidence) {
      return {
        decision: DECISIONS.SUPPRESS_REPEATED_HALLUCINATION,
        suppress: true,
        hallucination: true,
        reason: "repetition_loop_without_audio_evidence",
      };
    }
    return {
      decision: DECISIONS.REVIEW,
      suppress: false,
      hallucination: false,
      reason: "repetition_loop_with_audio_evidence",
    };
  }

  // Script alone is never sufficient evidence. Suppress only a short isolated
  // script wall produced during verified low audio/confidence; otherwise keep
  // it for review so names, product terms and mixed-language speech survive.
  const frac = nonLatinFraction(raw);
  if (frac >= 0.5 && verifiedLowEvidence && tokens.length <= 6) {
    return {
      decision: DECISIONS.SUPPRESS_LOW_CONFIDENCE_SILENCE,
      suppress: true,
      hallucination: true,
      reason: `foreign_script_low_evidence:${frac.toFixed(2)}`,
    };
  }
  if (frac >= 0.25 || /[őűłżźęąřťďňěığş]/i.test(raw)) {
    return {
      decision: DECISIONS.REVIEW,
      suppress: false,
      hallucination: false,
      reason: "language_uncertain_preserved",
    };
  }

  return {
    decision: DECISIONS.KEEP,
    suppress: false,
    hallucination: false,
    reason: null,
  };
}

// Convenience wrapper used by the live loop.
function isHallucination(text, options = {}) {
  return classifyTranscript(text, options).hallucination;
}

class TranscriptHygieneMonitor {
  constructor(options = {}) {
    this.repeatWindowMs = Number(options.repeatWindowMs ?? process.env.G2_HALLUCINATION_REPEAT_WINDOW_MS ?? 15000);
    this.repeatThreshold = Number(options.repeatThreshold ?? process.env.G2_HALLUCINATION_REPEAT_THRESHOLD ?? 3);
    this.reset();
  }

  reset() {
    this.recent = [];
    this.lastVerdict = null;
    this.suppressionLog = [];
    this.metrics = {
      keptSegments: 0,
      duplicateSuppressions: 0,
      lowConfidenceSilenceSuppressions: 0,
      repeatedHallucinationSuppressions: 0,
      noSpeechSuppressions: 0,
      unsupportedLanguageSuppressions: 0,
      uncertainSegmentsPreserved: 0,
      languageRelatedSuppressions: 0,
    };
  }

  classify(text, options = {}) {
    const now = Number(options.now || Date.now());
    const signature = normalize(text);
    this.recent = this.recent.filter((item) => now - item.at <= this.repeatWindowMs);
    // Time-bounded is not the same as bounded: a provider emitting finals in a
    // tight loop keeps every entry inside the window, and the per-call filter
    // then costs O(n) against an n that only grows. A hard cap makes this O(1)
    // in the worst case without changing the normal-traffic behaviour, where
    // the window holds a handful of entries.
    if (this.recent.length > MAX_REPEAT_HISTORY) {
      this.recent.splice(0, this.recent.length - MAX_REPEAT_HISTORY);
    }
    const repeats = signature
      ? this.recent.filter((item) => item.signature === signature).length
      : 0;
    if (signature) this.recent.push({ signature, at: now });

    let verdict = classifyTranscript(text, { ...options, repeatedCount: repeats });
    const evidence = readEvidence(options);
    const lowEvidence = options.silence === true
      || (evidence.aligned
        ? !evidence.hasSpeech
        : (evidence.weakAudio && (!Number.isFinite(evidence.confidence) || evidence.weakConfidence)));

    if (!verdict.suppress && repeats >= this.repeatThreshold - 1 && lowEvidence) {
      verdict = {
        decision: DECISIONS.SUPPRESS_REPEATED_HALLUCINATION,
        suppress: true,
        hallucination: true,
        reason: `repeated_identical_low_evidence:${repeats + 1}`,
      };
    }

    if (verdict.decision === DECISIONS.KEEP) this.metrics.keptSegments += 1;
    if (verdict.decision === DECISIONS.REVIEW) {
      this.metrics.keptSegments += 1;
      this.metrics.uncertainSegmentsPreserved += 1;
    }
    if (verdict.decision === DECISIONS.SUPPRESS_DUPLICATE) this.metrics.duplicateSuppressions += 1;
    if (verdict.decision === DECISIONS.SUPPRESS_LOW_CONFIDENCE_SILENCE) {
      this.metrics.lowConfidenceSilenceSuppressions += 1;
    }
    if (verdict.decision === DECISIONS.SUPPRESS_REPEATED_HALLUCINATION) {
      this.metrics.repeatedHallucinationSuppressions += 1;
    }
    if (verdict.decision === DECISIONS.SUPPRESS_NO_SPEECH) {
      this.metrics.noSpeechSuppressions += 1;
    }
    if (verdict.decision === DECISIONS.SUPPRESS_UNSUPPORTED_LANGUAGE_SILENCE) {
      this.metrics.unsupportedLanguageSuppressions += 1;
      this.metrics.languageRelatedSuppressions += 1;
    }
    if (verdict.suppress && String(verdict.reason || "").includes("foreign_script")) {
      this.metrics.languageRelatedSuppressions += 1;
    }
    // Every verdict is recorded with its reason. Nothing leaves this module
    // without one, which is what makes §31 ("never silently discard text")
    // checkable rather than aspirational.
    this.lastVerdict = { at: now, decision: verdict.decision, reason: verdict.reason };
    if (verdict.suppress) {
      this.suppressionLog.unshift({
        at: new Date(now).toISOString(),
        decision: verdict.decision,
        reason: verdict.reason,
        chars: String(text || "").length,
      });
      this.suppressionLog.length = Math.min(this.suppressionLog.length, 50);
    }
    return verdict;
  }

  getMetrics() {
    return { ...this.metrics };
  }

  /** Recent suppressions with their reason codes, for the diagnostics panel. */
  getSuppressionLog(limit = 20) {
    return this.suppressionLog.slice(0, Math.max(1, limit));
  }
}

class FillerNoiseSuppressor {
  constructor(options = {}) {
    this.lowConfidenceAmplitude = Number(options.lowConfidenceAmplitude ?? process.env.G2_FILLER_LOW_CONFIDENCE_AMPLITUDE ?? LOW_CONFIDENCE_AMPLITUDE);
    this.lowConfidenceThreshold = Number(options.lowConfidenceThreshold ?? process.env.G2_FILLER_LOW_CONFIDENCE_THRESHOLD ?? 0.45);
    this.repeatWindowMs = Number(options.repeatWindowMs ?? process.env.G2_FILLER_REPEAT_WINDOW_MS ?? 4000);
    this.floodWindowMs = Number(options.floodWindowMs ?? process.env.G2_ACK_FLOOD_WINDOW_MS ?? 10000);
    this.floodTriggerCount = Number(options.floodTriggerCount ?? process.env.G2_ACK_FLOOD_TRIGGER_COUNT ?? 3);
    this.floodHoldMs = Number(options.floodHoldMs ?? process.env.G2_ACK_FLOOD_HOLD_MS ?? 60000);
    this.reset();
  }

  reset() {
    this.recent = [];
    this.suspicious = [];
    this.floodUntil = 0;
  }

  classify(text, options = {}) {
    const now = Number(options.now || Date.now());
    const tokens = lowInformationTokens(text);
    const lowInformation = isLowInformationText(text);
    const evidence = readEvidence(options);
    const confidence = evidence.confidence;
    // §11: "Yes." / "Oui." / "Sim." are real speech and must survive. When the
    // VAD confirms speech across the segment they are never weak, whatever the
    // instantaneous level says. And an ABSENT level is no longer treated as
    // weak — that default silently ate valid short answers on the streaming
    // path, which never supplied a level aligned to the segment.
    const weakAudio = evidence.aligned
      ? !evidence.hasSpeech
      : (Number.isFinite(Number(options.audioLevel)) && Number(options.audioLevel) < this.lowConfidenceAmplitude);
    const weakConfidence = Number.isFinite(confidence) && confidence < this.lowConfidenceThreshold;
    this.recent = this.recent.filter((item) => now - item.at <= this.repeatWindowMs);
    if (this.recent.length > MAX_REPEAT_HISTORY) this.recent.splice(0, this.recent.length - MAX_REPEAT_HISTORY);
    const signature = tokens.join(" ");
    const repeated = this.recent.some((item) => item.token === signature);
    if (signature) this.recent.push({ token: signature, at: now });

    const stripped = stripStandaloneLowInformation(text);
    // A false acknowledgement often arrives attached to useful text in the
    // same provider final ("the amount is ten. Yes."). Count those fragments
    // as evidence too instead of waiting for an acknowledgement-only final.
    const suspiciousSegment = (lowInformation || stripped.removed > 0)
      && (weakAudio || weakConfidence || repeated);
    this.suspicious = this.suspicious.filter((at) => now - at <= this.floodWindowMs);
    if (this.suspicious.length > MAX_REPEAT_HISTORY) this.suspicious.splice(0, this.suspicious.length - MAX_REPEAT_HISTORY);
    if (suspiciousSegment) {
      const evidenceCount = Math.max(1, Math.min(this.floodTriggerCount, stripped.removed));
      for (let index = 0; index < evidenceCount; index += 1) this.suspicious.push(now);
    }
    // Two acknowledgement-only sentences embedded in one otherwise useful
    // final are already a strong signal; three separate weak finals remain the
    // threshold for isolated acknowledgements.
    if (stripped.removed >= 2 || this.suspicious.length >= this.floodTriggerCount) {
      this.floodUntil = Math.max(this.floodUntil, now + this.floodHoldMs);
    }
    const floodActive = now <= this.floodUntil;

    if (lowInformation && (weakAudio || weakConfidence)) {
      return { suppress: true, reason: `low_information_low_confidence:${signature}`, filler: true, removed: 1, floodActive };
    }
    if (lowInformation && (floodActive || (repeated && Number.isFinite(confidence) && confidence < 0.75))) {
      return { suppress: true, reason: floodActive ? `acknowledgement_flood:${signature}` : `repeated_low_information:${signature}`, filler: true, removed: 1, floodActive };
    }
    if (!lowInformation && stripped.removed > 0 && (floodActive || weakAudio || weakConfidence)) {
      return {
        suppress: !stripped.text,
        reason: "acknowledgement_flood_sanitized",
        filler: true,
        text: stripped.text,
        removed: stripped.removed,
        floodActive,
      };
    }
    return { suppress: false, reason: null, filler: lowInformation, text: String(text || "").trim(), removed: 0, floodActive };
  }
}

// Score the completeness/quality of a finished transcript for the summary gate.
// Uses only what can genuinely be measured: elapsed audio time vs transcript
// size, capture restarts, and residual hallucination density.
//
// meta: { durationSec, forcedRestarts, sttReconnects, droppedHallucinations }
function assessTranscriptQuality(fullText, meta = {}) {
  const text = String(fullText || "").trim();
  const chars = text.length;
  const words = text ? text.split(/\s+/).filter(Boolean).length : 0;
  const durationSec = Math.max(0, Number(meta.durationSec) || 0);
  const durationMin = durationSec / 60;
  const forcedRestarts = Number(meta.forcedRestarts) || 0;
  const droppedHallucinations = Number(meta.droppedHallucinations) || 0;

  // Conversational speech ~= 130 wpm. Below ~25% of expected words for the
  // elapsed time suggests large unheard periods (dropped/silent audio).
  const expectedWords = durationMin * 130;
  const wordCoverageRatio = expectedWords > 0 ? Math.min(1, words / expectedWords) : null;

  const nonLatin = nonLatinFraction(text);

  const warnings = [];
  if (forcedRestarts >= 1) warnings.push(`captura reiniciou ${forcedRestarts}x durante a reunião (possíveis trechos perdidos)`);
  if (wordCoverageRatio !== null && wordCoverageRatio < 0.25 && durationMin >= 2) {
    warnings.push(`transcrição curta para ${Math.round(durationMin)}min de reunião (cobertura ~${Math.round(wordCoverageRatio * 100)}%)`);
  }
  if (nonLatin >= 0.15) warnings.push(`${Math.round(nonLatin * 100)}% do texto em scripts inesperados (possível ruído/alucinação)`);
  if (droppedHallucinations >= 5) warnings.push(`${droppedHallucinations} trechos descartados como alucinação de STT`);

  let quality = "good";
  if (warnings.length >= 2 || forcedRestarts >= 3 || (wordCoverageRatio !== null && wordCoverageRatio < 0.15 && durationMin >= 3) || nonLatin >= 0.3) {
    quality = "poor";
  } else if (warnings.length >= 1) {
    quality = "degraded";
  }

  return {
    quality,
    chars,
    words,
    durationMinutes: Math.round(durationMin * 10) / 10,
    wordCoverageRatio: wordCoverageRatio === null ? null : Math.round(wordCoverageRatio * 100) / 100,
    forcedRestarts,
    droppedHallucinations,
    nonLatinFraction: Math.round(nonLatin * 100) / 100,
    warnings,
  };
}

module.exports = {
  classifyTranscript,
  readEvidence,
  isHallucination,
  assessTranscriptQuality,
  nonLatinFraction,
  isRepetitionLoop,
  HALLUCINATION_PHRASES,
  LOW_CONFIDENCE_AMPLITUDE,
  LOW_CONFIDENCE_THRESHOLD,
  DECISIONS,
  FILLER_WORDS,
  TranscriptHygieneMonitor,
  FillerNoiseSuppressor,
  isLowInformationText,
  stripStandaloneLowInformation,
  sanitizeAcknowledgementFlood,
};

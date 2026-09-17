"use strict";

const LANGUAGE_WORDS = Object.freeze({
  en: new Set("the and is are was were this that with from for to of in on we you they will would can should have has not but what why how when where who which use keep current existing phase owner date project decision".split(" ")),
  fr: new Set("le la les un une des du de et est sont était cette ce avec pour dans sur nous vous ils elles va vont peut doit avons pas mais quoi pourquoi comment quand où qui utiliser garder actuel existant phase responsable date projet décision".split(" ")),
  pt: new Set("o a os as um uma de do da dos das e é são foi esta este com para em no na nós vocês eles elas vai vamos pode deve temos não mas que porquê como quando onde quem usar manter atual existente fase responsável data projeto decisão".split(" ")),
});

// The ONE allowlist. `normalizeToSupported` returns null for de/it/pl/no/es/…,
// so an unsupported provider identification cannot become a candidate, cannot
// accumulate evidence, and cannot become the active language. It is recorded as
// a rejected candidate instead — §6 wants it visible, not adopted.
const { normalizeToSupported, SUPPORTED_TRANSCRIPT_LANGUAGES } = require("./transcription_config");

function normalizeLanguage(value) {
  return normalizeToSupported(value);
}

function words(value) {
  return String(value || "").normalize("NFD").replace(/[\u0300-\u036f]/g, "")
    .toLowerCase().match(/[a-z]+/g) || [];
}

function lexicalEvidence(text) {
  const input = words(text);
  const scores = { en: 0, fr: 0, pt: 0 };
  for (const word of input) {
    for (const language of Object.keys(scores)) if (LANGUAGE_WORDS[language].has(word)) scores[language] += 1;
  }
  return { words: input.length, scores };
}

class RuntimeLanguageDetector {
  constructor(options = {}) {
    this.config = {
      periodicRecheckMs: Number(options.periodicRecheckMs ?? process.env.G2_LANGUAGE_RECHECK_MS ?? 30000),
      rollingWindowMs: Number(options.rollingWindowMs ?? process.env.G2_LANGUAGE_WINDOW_MS ?? 60000),
      minimumFinalWords: Number(options.minimumFinalWords ?? process.env.G2_LANGUAGE_MIN_WORDS ?? 20),
      earlyMinimumWords: Number(options.earlyMinimumWords ?? process.env.G2_LANGUAGE_EARLY_MIN_WORDS ?? 12),
      switchConfidence: Number(options.switchConfidence ?? process.env.G2_LANGUAGE_SWITCH_CONFIDENCE ?? 0.72),
      minimumDominance: Number(options.minimumDominance ?? process.env.G2_LANGUAGE_MIN_DOMINANCE ?? 0.18),
      currentConfidenceDrop: Number(options.currentConfidenceDrop ?? process.env.G2_LANGUAGE_CURRENT_CONFIDENCE_DROP ?? 0.35),
      cooldownMs: Number(options.cooldownMs ?? process.env.G2_LANGUAGE_SWITCH_COOLDOWN_MS ?? 60000),
    };
    this.reset();
  }

  reset() {
    this.segments = [];
    this.currentLanguage = null;
    this.candidateLanguage = null;
    this.confidence = 0;
    this.lastCheckAt = null;
    this.lastSwitchAt = null;
    this.lastReason = null;
    this.switchCount = 0;
    this.events = [];
    this.rejectedCandidates = new Map();
    this.rejectedCount = 0;
  }

  /**
   * Record a provider language identification the product does not support.
   * Nothing downstream reads this as a language — it exists so the diagnostics
   * panel can show "the provider claimed Norwegian 4 times, we ignored it",
   * which is exactly the trace §3 asks for.
   */
  noteUnsupportedCandidate(raw, now = Date.now()) {
    const key = String(raw || "").trim().toLowerCase().slice(0, 12);
    if (!key) return;
    const entry = this.rejectedCandidates.get(key) || { language: key, count: 0, firstAt: null, lastAt: null };
    entry.count += 1;
    entry.firstAt = entry.firstAt || new Date(now).toISOString();
    entry.lastAt = new Date(now).toISOString();
    this.rejectedCandidates.set(key, entry);
    this.rejectedCount += 1;
    if (this.rejectedCandidates.size > 24) {
      this.rejectedCandidates.delete(this.rejectedCandidates.keys().next().value);
    }
  }

  observeFinal(text, metadata = {}, now = Date.now()) {
    const clean = String(text || "").replace(/\s+/g, " ").trim();
    if (!clean) return { checked: false, switched: false, state: this.getState(now) };
    const rawLanguage = metadata.language || metadata.detectedLanguage;
    const providerLanguage = normalizeLanguage(rawLanguage);
    if (rawLanguage && !providerLanguage) this.noteUnsupportedCandidate(rawLanguage, now);
    const providerConfidence = Math.max(0, Math.min(1, Number(metadata.confidence ?? 0.75)));
    const evidence = lexicalEvidence(clean);
    this.segments.push({ at: now, words: evidence.words, scores: evidence.scores, providerLanguage, providerConfidence });
    this.segments = this.segments.filter((segment) => now - segment.at <= this.config.rollingWindowMs).slice(-200);

    const aggregate = this.aggregate(now);
    const periodicDue = this.lastCheckAt == null || now - new Date(this.lastCheckAt).getTime() >= this.config.periodicRecheckMs;
    const currentShare = this.currentLanguage ? (aggregate.shares[this.currentLanguage] || 0) : 0;
    const earlyDrop = Boolean(this.currentLanguage && aggregate.words >= this.config.earlyMinimumWords
      && aggregate.language && aggregate.language !== this.currentLanguage
      && currentShare <= this.config.currentConfidenceDrop);
    const startupReady = !this.currentLanguage && aggregate.words >= this.config.minimumFinalWords;
    if (!startupReady && !earlyDrop && !periodicDue) return { checked: false, switched: false, state: this.getState(now) };
    return this.evaluate(now, earlyDrop ? "current_language_confidence_drop" : (this.currentLanguage ? "periodic_recheck" : "initial_window"));
  }

  aggregate(now = Date.now()) {
    const totals = { en: 0, fr: 0, pt: 0 };
    let wordCount = 0;
    for (const segment of this.segments) {
      // Favor the most recent finalized speech so a genuine language change is
      // recognized within the 30–60s recheck window instead of being held back
      // by the first half of a long rolling window.
      const ageRatio = Math.max(0, Math.min(1, (now - segment.at) / Math.max(1, this.config.rollingWindowMs)));
      const recencyWeight = Math.max(0.2, 1 - (ageRatio * 0.8));
      wordCount += segment.words;
      for (const language of Object.keys(totals)) totals[language] += segment.scores[language] * 1.5 * recencyWeight;
      if (segment.providerLanguage) totals[segment.providerLanguage] += Math.max(1, segment.words) * segment.providerConfidence * recencyWeight;
    }
    const sum = Object.values(totals).reduce((total, value) => total + value, 0);
    const ranked = Object.entries(totals).sort((a, b) => b[1] - a[1]);
    const shares = Object.fromEntries(Object.entries(totals).map(([language, value]) => [language, sum ? value / sum : 0]));
    return { words: wordCount, totals, shares, language: ranked[0]?.[1] > 0 ? ranked[0][0] : null, confidence: sum ? ranked[0][1] / sum : 0, runnerUp: sum ? (ranked[1]?.[1] || 0) / sum : 0 };
  }

  evaluate(now = Date.now(), reason = "periodic_recheck") {
    this.segments = this.segments.filter((segment) => now - segment.at <= this.config.rollingWindowMs).slice(-200);
    const aggregate = this.aggregate(now);
    this.lastCheckAt = new Date(now).toISOString();
    this.candidateLanguage = aggregate.language;
    this.confidence = aggregate.confidence;
    const cooldownPassed = !this.lastSwitchAt || now - new Date(this.lastSwitchAt).getTime() >= this.config.cooldownMs;
    let switched = false;
    if (aggregate.language && aggregate.words >= this.config.minimumFinalWords
        && aggregate.confidence >= this.config.switchConfidence
        && aggregate.confidence - aggregate.runnerUp >= this.config.minimumDominance
        && aggregate.language !== this.currentLanguage && cooldownPassed) {
      const previousLanguage = this.currentLanguage;
      this.currentLanguage = aggregate.language;
      this.lastReason = reason;
      if (previousLanguage) {
        this.lastSwitchAt = new Date(now).toISOString();
        this.switchCount += 1;
        switched = true;
        this.events.unshift({ at: this.lastSwitchAt, from: previousLanguage, to: aggregate.language, confidence: aggregate.confidence, words: aggregate.words, reason });
        this.events = this.events.slice(0, 20);
      }
    }
    return { checked: true, switched, reason, state: this.getState(now) };
  }

  getState(now = Date.now()) {
    const aggregate = this.aggregate(now);
    return {
      currentLanguage: this.currentLanguage,
      candidateLanguage: this.candidateLanguage,
      confidence: Math.round(this.confidence * 1000) / 1000,
      lastCheckAt: this.lastCheckAt,
      lastSwitchAt: this.lastSwitchAt,
      lastReason: this.lastReason,
      switchCount: this.switchCount,
      recentWindowWords: aggregate.words,
      recentWindowSegments: this.segments.length,
      recentWindowMs: this.config.rollingWindowMs,
      secondsSinceCheck: this.lastCheckAt ? Math.max(0, Math.round((now - new Date(this.lastCheckAt).getTime()) / 1000)) : null,
      events: this.events.slice(),
      supportedLanguages: SUPPORTED_TRANSCRIPT_LANGUAGES,
      rejectedCandidateCount: this.rejectedCount,
      rejectedCandidates: [...this.rejectedCandidates.values()].sort((a, b) => b.count - a.count).slice(0, 8),
      config: { ...this.config },
    };
  }
}

module.exports = { RuntimeLanguageDetector, lexicalEvidence, normalizeLanguage };

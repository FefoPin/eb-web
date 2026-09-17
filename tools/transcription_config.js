"use strict";

/**
 * Single source of truth for the live transcription subsystem.
 *
 * Everything that used to be a magic number scattered across
 * g2_static_provider.js / transcript_hygiene.js / meeting_dashboard.html lives
 * here, together with the ONE canonical language allowlist. Nothing else in the
 * tree is allowed to define "which languages do we support" — importing this
 * module is the only correct way to ask that question.
 *
 * Pure data + pure functions. No I/O, no side effects, safe to require from
 * tests and from the browser bundle.
 */

// ---------------------------------------------------------------------------
// Language allowlist
// ---------------------------------------------------------------------------

// What the product sells. These are the ONLY languages that may ever become the
// active meeting language or be accepted as a provider language identification.
const SUPPORTED_TRANSCRIPT_LANGUAGES = Object.freeze(["en", "fr", "pt-BR"]);

// Internal working codes. `pt` always means Brazilian Portuguese in this system;
// SUPPORTED_TRANSCRIPT_LANGUAGES carries the user-facing tag, DISPLAY_TAG maps
// between the two so we never have to guess at a call site.
const INTERNAL_LANGUAGES = Object.freeze(["en", "fr", "pt"]);
const DISPLAY_TAG = Object.freeze({ en: "en", fr: "fr", pt: "pt-BR" });

// Everything a provider, a user setting, or a legacy config file might hand us
// for one of the three supported languages. Anything NOT in here is unsupported
// by definition — that is the whole point of an allowlist.
const LANGUAGE_ALIASES = Object.freeze({
  en: ["en", "eng", "en-us", "en-gb", "en_us", "en_gb", "english", "ingles", "inglês", "inglés", "anglais"],
  fr: ["fr", "fra", "fre", "fr-fr", "fr-ca", "fr_fr", "french", "francais", "français", "frances", "francês", "francés"],
  pt: ["pt", "por", "pt-br", "pt_br", "ptbr", "pt-pt", "portuguese", "portugues", "português", "portugais", "brazilian portuguese"],
});

const ALIAS_LOOKUP = (() => {
  const map = new Map();
  for (const [internal, aliases] of Object.entries(LANGUAGE_ALIASES)) {
    for (const alias of aliases) map.set(alias, internal);
  }
  return map;
})();

/**
 * Normalize any language-ish value to an internal code, or null.
 *
 * null is the honest answer for "de", "it", "pl", "no", "es" and friends: the
 * caller must then decide what to do, and the one thing it must NOT do is
 * silently adopt it. Returning null rather than a fallback is deliberate — a
 * fallback here is how unsupported languages leaked into the transcript before.
 */
function normalizeToSupported(value) {
  if (value === null || value === undefined) return null;
  const clean = String(value).trim().toLowerCase().replace(/_/g, "-");
  if (!clean) return null;
  if (ALIAS_LOOKUP.has(clean)) return ALIAS_LOOKUP.get(clean);
  // "en-AU", "pt-BR-x-whatever": fall back to the primary subtag, but only if
  // that subtag is itself an allowlisted alias.
  const primary = clean.split("-")[0];
  return ALIAS_LOOKUP.has(primary) ? ALIAS_LOOKUP.get(primary) : null;
}

function isSupportedLanguage(value) {
  return normalizeToSupported(value) !== null;
}

/** Internal code -> the tag we show users and write into exported notes. */
function displayTag(internal) {
  const code = normalizeToSupported(internal);
  return code ? DISPLAY_TAG[code] : null;
}

// ---------------------------------------------------------------------------
// Provider language mapping (centralized — see §5 of the reliability spec)
// ---------------------------------------------------------------------------

const PROVIDER_LANGUAGE_CODES = Object.freeze({
  // Soniox stt-rt-v5 takes ISO-639-1 in `language_hints`.
  soniox: Object.freeze({ en: "en", fr: "fr", pt: "pt" }),
  // Deepgram nova-3 takes BCP-47 in `language`.
  deepgram: Object.freeze({ en: "en-US", fr: "fr", pt: "pt-BR" }),
  // OpenAI realtime transcription takes ISO-639-1.
  "openai-realtime": Object.freeze({ en: "en", fr: "fr", pt: "pt" }),
  // Groq/OpenAI batch Whisper fallback.
  whisper: Object.freeze({ en: "en", fr: "fr", pt: "pt" }),
});

const MULTI_LANGUAGE_SENTINEL = "multi";

/**
 * Internal code -> the exact string this provider wants.
 * A null/unsupported input yields the multi sentinel, which callers translate
 * into "restricted auto mode" (hints for the three languages), never into
 * "unrestricted 60-language mode".
 */
function toProviderLanguage(internal, provider = "default") {
  const code = normalizeToSupported(internal);
  if (!code) return MULTI_LANGUAGE_SENTINEL;
  const table = PROVIDER_LANGUAGE_CODES[String(provider || "").toLowerCase()];
  return table ? table[code] : code;
}

/**
 * The language hint list for AUTO mode. This is what keeps a multilingual model
 * from wandering into German/Norwegian/Polish/Italian when it is handed audio
 * it cannot decode. It is a bias, not a guarantee — the post-STT language gate
 * in transcript_hygiene.js is the guarantee.
 */
function providerLanguageHints(provider = "default") {
  return INTERNAL_LANGUAGES.map((code) => toProviderLanguage(code, provider));
}

// ---------------------------------------------------------------------------
// Tunables
// ---------------------------------------------------------------------------

function envNumber(name, fallback) {
  const raw = process.env[name];
  if (raw === undefined || raw === null || String(raw).trim() === "") return fallback;
  const value = Number(raw);
  return Number.isFinite(value) ? value : fallback;
}

function envFlag(name, fallback) {
  const raw = process.env[name];
  if (raw === undefined || raw === null || String(raw).trim() === "") return fallback;
  return !(raw === "0" || String(raw).toLowerCase() === "false");
}

/**
 * Read the live configuration. Called at use time rather than frozen at require
 * time so tests can flip an env var without re-requiring the module graph.
 */
function getTranscriptionConfig() {
  return {
    supportedLanguages: SUPPORTED_TRANSCRIPT_LANGUAGES,
    internalLanguages: INTERNAL_LANGUAGES,
    defaultMode: "auto",

    vad: {
      // The gate exists because a streaming STT model asked to decode silence
      // will invent speech. Turning it off restores the old hallucinating
      // behaviour and is only for debugging.
      enabled: envFlag("G2_VAD_ENABLED", true),
      frameMs: envNumber("G2_VAD_FRAME_MS", 20),
      // Mean |sample| on the int16 scale. Room tone measures ~5-30, real speech
      // at a normal distance ~300-3000. 60 sits well above the noise floor and
      // well below quiet speech.
      speechAmplitude: envNumber("G2_VAD_SPEECH_AMPLITUDE", 60),
      // Hysteresis: once open, stay open until the level drops below this. A
      // single threshold would chop the quiet tail off every sentence.
      silenceAmplitude: envNumber("G2_VAD_SILENCE_AMPLITUDE", 35),
      // The noise floor is tracked adaptively; the gate never opens below
      // floor * this factor, so a noisy fan does not read as speech.
      noiseFloorFactor: envNumber("G2_VAD_NOISE_FLOOR_FACTOR", 2.5),
      noiseFloorAdaptMs: envNumber("G2_VAD_NOISE_FLOOR_ADAPT_MS", 3000),
      // Keyboard clicks and door knocks are loud but short.
      minSpeechMs: envNumber("G2_VAD_MIN_SPEECH_MS", 120),
      // Keep streaming through natural pauses so a sentence is not cut in half.
      hangoverMs: envNumber("G2_VAD_HANGOVER_MS", 700),
      // Pre-roll replayed on speech onset so the first syllable survives the
      // gate. Costs nothing while silent and removes the onset delay entirely.
      prerollMs: envNumber("G2_VAD_PREROLL_MS", 400),
      // Providers drop an idle socket. Send a little silence periodically so
      // the connection stays warm without feeding a decodable stretch.
      keepAliveSilenceMs: envNumber("G2_VAD_KEEPALIVE_MS", 5000),
    },

    hallucinationProtection: {
      enabled: envFlag("G2_HALLUCINATION_PROTECTION", true),
      // A segment must overlap VAD-confirmed speech to be committed without
      // question. This is the signal that replaced "does the text look foreign".
      requireAudioEvidence: envFlag("G2_HALLUCINATION_REQUIRE_AUDIO", true),
      // Fraction of a segment's time range that must be VAD speech.
      minSpeechCoverage: envNumber("G2_HALLUCINATION_MIN_SPEECH_COVERAGE", 0.25),
      // An unsupported provider language is treated as evidence of a
      // hallucination rather than as a language to switch to.
      unsupportedLanguageSignal: envFlag("G2_HALLUCINATION_UNSUPPORTED_LANGUAGE", true),
      // Below this Soniox token confidence a segment is "weak".
      lowConfidence: envNumber("G2_STT_LOW_CONFIDENCE_THRESHOLD", 0.45),
      // Mean |sample| below which audio is "weak" (int16 scale).
      lowAmplitude: envNumber("G2_STT_LOW_CONFIDENCE_AMPLITUDE", 130),
      repeatWindowMs: envNumber("G2_HALLUCINATION_REPEAT_WINDOW_MS", 15000),
      repeatThreshold: envNumber("G2_HALLUCINATION_REPEAT_THRESHOLD", 3),
    },

    streaming: {
      partials: true,
      // Commit stable words out of a long utterance instead of waiting for the
      // provider to endpoint. This is what makes a 5-minute turn durable.
      stablePrefix: envFlag("G2_STABLE_PREFIX", true),
      // A word must survive this many consecutive partials to be committed.
      stablePrefixUpdates: envNumber("G2_STABLE_PREFIX_UPDATES", 3),
      // ...and the unstable tail must be at least this long, so we never commit
      // the very words the provider is still revising.
      stablePrefixTailWords: envNumber("G2_STABLE_PREFIX_TAIL_WORDS", 4),
      // Ordinary sentences ride the normal final path, which carries no
      // revision risk at all. Chunking only engages once an utterance is long
      // enough (~16 s of speech) that waiting for the provider to endpoint is
      // the bigger danger. `maxUtteranceMs` below covers a slow speaker who
      // runs long without reaching this word count.
      stablePrefixMinWords: envNumber("G2_STABLE_PREFIX_MIN_WORDS", 40),
      // Force a commit when an utterance has run this long without endpointing.
      maxUtteranceMs: envNumber("G2_MAX_UTTERANCE_MS", 15000),
      reconnect: true,
      // Providers cap stream lifetime; roll over before they hang up on us.
      maxStreamMs: envNumber("G2_STT_MAX_STREAM_MS", 3300000), // 55 min
    },

    persistence: {
      finalSegmentsOnly: true,
      incremental: envFlag("G2_TRANSCRIPT_INCREMENTAL_PERSIST", true),
      flushEveryMs: envNumber("G2_TRANSCRIPT_PERSIST_MS", 5000),
      flushEverySegments: envNumber("G2_TRANSCRIPT_PERSIST_SEGMENTS", 10),
    },

    ui: {
      // How many segments travel on the wire. The canonical store keeps
      // everything and the browser reducer MERGES windows by segment id, so a
      // bounded window costs no history — it only bounds the payload.
      //
      // Measured on a 4000-segment meeting: 400 segments serialize to ~103 kB
      // per broadcast, 150 to ~39 kB. 150 keeps the payload in the same range
      // as the old `slice(-100)` while the merge makes it strictly safer.
      segmentWindow: envNumber("G2_TRANSCRIPT_SEGMENT_WINDOW", 150),
    },
  };
}

module.exports = {
  SUPPORTED_TRANSCRIPT_LANGUAGES,
  INTERNAL_LANGUAGES,
  DISPLAY_TAG,
  LANGUAGE_ALIASES,
  MULTI_LANGUAGE_SENTINEL,
  PROVIDER_LANGUAGE_CODES,
  normalizeToSupported,
  isSupportedLanguage,
  displayTag,
  toProviderLanguage,
  providerLanguageHints,
  getTranscriptionConfig,
};

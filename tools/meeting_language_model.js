"use strict";

const SUPPORTED_MEETING_LANGUAGES = Object.freeze(["pt", "en", "fr"]);

function normalizeMode(mode) {
  const clean = String(mode || "").trim().toLowerCase();
  return clean === "manual" ? "manual" : "auto";
}

function normalizeLanguageCode(value) {
  if (!value) return null;
  const clean = String(value || "").trim().toLowerCase().split(/[-_]/)[0];
  if (clean === "portuguese" || clean === "português" || clean === "portugues") return "pt";
  if (clean === "english" || clean === "inglês" || clean === "ingles") return "en";
  if (clean === "french" || clean === "francês" || clean === "frances") return "fr";
  return SUPPORTED_MEETING_LANGUAGES.includes(clean) ? clean : null;
}

function migrateLegacySetting(raw) {
  if (!raw) {
    return { mode: "auto", selectedLanguage: null };
  }

  if (typeof raw === "object") {
    const mode = normalizeMode(raw.mode);
    const selectedLanguage = normalizeLanguageCode(raw.selectedLanguage || raw.language);
    if (mode === "manual" && selectedLanguage) {
      return { mode: "manual", selectedLanguage };
    }
    return { mode: "auto", selectedLanguage: null };
  }

  const str = String(raw).trim().toLowerCase();
  if (str === "auto" || !str) {
    return { mode: "auto", selectedLanguage: null };
  }

  const lang = normalizeLanguageCode(str);
  if (lang) {
    return { mode: "manual", selectedLanguage: lang };
  }

  return { mode: "auto", selectedLanguage: null };
}

function createLanguageState(input = {}) {
  const data = input || {};
  const migrated = migrateLegacySetting(data);
  const mode = migrated.mode;
  const selectedLanguage = migrated.selectedLanguage;
  const detectedLanguage = normalizeLanguageCode(data.detectedLanguage);
  
  // In AUTO, null means the STT provider must remain multilingual. A guessed
  // fallback here would pin the provider before detection had any evidence.
  let effectiveLanguage = null;
  if (mode === "manual") {
    effectiveLanguage = selectedLanguage;
  } else if (detectedLanguage) {
    effectiveLanguage = detectedLanguage;
  }

  return {
    mode,
    selectedLanguage,
    effectiveLanguage,
    detectedLanguage,
    detectionConfidence: Number(data.detectionConfidence ?? 0),
    lastDetectionAt: data.lastDetectionAt || null,
    lastManualChangeAt: data.lastManualChangeAt || null,
    lastAutomaticSwitchAt: data.lastAutomaticSwitchAt || null,
    source: data.source || (mode === "manual" ? "user" : "default"),
  };
}

function mapSttProviderLanguage(languageCode, provider = "default") {
  const clean = normalizeLanguageCode(languageCode);
  if (!clean) return "multi";

  const p = String(provider || "").toLowerCase();
  if (p === "deepgram") {
    if (clean === "pt") return "pt-BR";
    if (clean === "en") return "en-US";
    if (clean === "fr") return "fr";
    return "multi";
  }

  if (p === "soniox" || p === "openai-realtime" || p === "whisper") {
    return clean;
  }

  return clean;
}

module.exports = {
  SUPPORTED_MEETING_LANGUAGES,
  normalizeMode,
  normalizeLanguageCode,
  migrateLegacySetting,
  createLanguageState,
  mapSttProviderLanguage,
};

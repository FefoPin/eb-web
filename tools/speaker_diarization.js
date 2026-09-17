function cleanText(value) {
  return String(value || "").replace(/\s+/g, " ").trim();
}

function tokenTimeMs(token, edge) {
  const direct = Number(token?.[`${edge}_ms`]);
  if (Number.isFinite(direct)) return Math.max(0, Math.round(direct));
  const seconds = Number(token?.[edge]);
  return Number.isFinite(seconds) ? Math.max(0, Math.round(seconds * 1000)) : null;
}

function groupTokensBySpeaker(tokens, { finalOnly = true, spacing = "words" } = {}) {
  const groups = [];
  for (const token of Array.isArray(tokens) ? tokens : []) {
    if (!token || (finalOnly && token.is_final !== true)) continue;
    const text = String(token.punctuated_word || token.text || token.word || "");
    if (!text || text === "<end>") continue;
    const rawSpeaker = token.speaker ?? token.speaker_id ?? null;
    const confidence = Number(token.confidence);
    const last = groups[groups.length - 1];
    if (last && String(last.rawSpeaker) === String(rawSpeaker)) {
      last.text += spacing === "verbatim"
        ? text
        : (text.startsWith(" ") || /^[,.;:!?)]/.test(text) ? text : ` ${text}`);
      last.endMs = tokenTimeMs(token, "end") ?? last.endMs;
      if (Number.isFinite(confidence)) {
        last.confidenceSum = (last.confidenceSum || 0) + confidence;
        last.confidenceCount = (last.confidenceCount || 0) + 1;
      }
    } else {
      groups.push({
        rawSpeaker,
        text,
        // Soniox token text contains its own spaces and may split a word into
        // subwords (" fan" + "tastic"). Keep this boundary signal so two
        // websocket responses can be joined without inventing "fan tastic".
        ...(spacing === "verbatim" ? {
          joinToPrevious: !/^\s/.test(text) && !/^[,.;:!?)]/.test(text),
        } : {}),
        startMs: tokenTimeMs(token, "start"),
        endMs: tokenTimeMs(token, "end"),
        confidenceSum: Number.isFinite(confidence) ? confidence : 0,
        confidenceCount: Number.isFinite(confidence) ? 1 : 0,
      });
    }
  }
  return groups.map((group) => {
    const { confidenceSum, confidenceCount, ...publicGroup } = group;
    return {
      ...publicGroup,
      text: cleanText(group.text),
      ...(confidenceCount > 0 ? {
        confidence: confidenceSum / confidenceCount,
        confidenceSum,
        confidenceCount,
      } : {}),
    };
  }).filter((group) => group.text);
}

class SpeakerRegistry {
  constructor() { this.reset(); }

  reset() {
    this.providerMap = new Map();
    this.people = new Map();
    this.nextPerson = 1;
  }

  resolve(provider, rawSpeaker) {
    if (rawSpeaker === null || rawSpeaker === undefined || rawSpeaker === "") {
      return { id: "person-unknown", label: "Pessoa não identificada", index: null, provider, rawSpeaker: null };
    }
    const key = `${provider || "unknown"}:${rawSpeaker}`;
    if (this.providerMap.has(key)) return this.providerMap.get(key);

    const numeric = Number(rawSpeaker);
    let index = null;
    if (Number.isInteger(numeric) && numeric >= 0) {
      index = String(provider || "").toLowerCase() === "deepgram" ? numeric + 1 : Math.max(1, numeric);
    }
    if (!index) index = this.nextPerson;
    this.nextPerson = Math.max(this.nextPerson, index + 1);
    if (!this.people.has(index)) this.people.set(index, { providerKeys: new Set() });
    this.people.get(index).providerKeys.add(key);
    const person = { id: `person-${index}`, label: `Pessoa ${index}`, index, provider, rawSpeaker };
    this.providerMap.set(key, person);
    return person;
  }
}

class SpeakerTurnStabilizer {
  constructor(options = {}) {
    this.pauseSwitchMs = Number(options.pauseSwitchMs ?? 1200);
    this.hardPauseSwitchMs = Number(options.hardPauseSwitchMs ?? 3000);
    this.minimumSwitchWords = Number(options.minimumSwitchWords ?? 3);
    this.minimumSwitchDurationMs = Number(options.minimumSwitchDurationMs ?? 600);
    this.longTurnMs = Number(options.longTurnMs ?? 1800);
    this.longTurnWords = Number(options.longTurnWords ?? 10);
    this.confirmations = Number(options.confirmations ?? 2);
    this.reset();
  }

  reset() {
    this.currentRawSpeaker = null;
    this.pendingRawSpeaker = null;
    this.pendingCount = 0;
    this.pendingWords = 0;
    this.pendingDurationMs = 0;
    this.lastEndMs = null;
  }

  resolve(rawSpeaker, segment = {}) {
    if (rawSpeaker === null || rawSpeaker === undefined || rawSpeaker === "") return rawSpeaker;
    const startMs = Number.isFinite(Number(segment.startMs)) ? Number(segment.startMs) : null;
    const endMs = Number.isFinite(Number(segment.endMs)) ? Number(segment.endMs) : startMs;
    const durationMs = startMs != null && endMs != null ? Math.max(0, endMs - startMs) : 0;
    const words = cleanText(segment.text).split(/\s+/).filter(Boolean).length;

    if (this.currentRawSpeaker === null) {
      this.currentRawSpeaker = rawSpeaker;
      this.lastEndMs = endMs;
      return rawSpeaker;
    }
    if (String(rawSpeaker) === String(this.currentRawSpeaker)) {
      this.pendingRawSpeaker = null;
      this.pendingCount = 0;
      this.pendingWords = 0;
      this.pendingDurationMs = 0;
      if (endMs != null) this.lastEndMs = endMs;
      return rawSpeaker;
    }

    const pauseMs = startMs != null && this.lastEndMs != null ? Math.max(0, startMs - this.lastEndMs) : 0;
    if (String(this.pendingRawSpeaker) === String(rawSpeaker)) {
      this.pendingCount += 1;
      this.pendingWords += words;
      this.pendingDurationMs += durationMs;
    } else {
      this.pendingRawSpeaker = rawSpeaker;
      this.pendingCount = 1;
      this.pendingWords = words;
      this.pendingDurationMs = durationMs;
    }

    const meaningfulFragment = words >= this.minimumSwitchWords || durationMs >= this.minimumSwitchDurationMs;
    // A speaker switch is only accepted on strong evidence (a clear pause with a
    // meaningful fragment, or repeated confirmation). This deliberately keeps a
    // single mono/far-field mic to ~2-3 stable speakers instead of fragmenting
    // the transcript with spurious per-fragment switches.
    const confirmed = (pauseMs >= this.hardPauseSwitchMs && meaningfulFragment)
      || (pauseMs >= this.pauseSwitchMs && meaningfulFragment)
      || (this.pendingCount >= this.confirmations && (
        this.pendingWords >= Math.max(6, this.minimumSwitchWords * 2)
        || this.pendingDurationMs >= Math.max(1000, this.minimumSwitchDurationMs * 2)
        || (this.pendingWords >= this.longTurnWords && this.pendingDurationMs >= this.longTurnMs)
      ));
    if (confirmed) {
      this.currentRawSpeaker = rawSpeaker;
      this.pendingRawSpeaker = null;
      this.pendingCount = 0;
      this.pendingWords = 0;
      this.pendingDurationMs = 0;
    }
    if (endMs != null) this.lastEndMs = endMs;
    return this.currentRawSpeaker;
  }
}

// Stable identity for a committed segment. Clients keep a DOM node per id, so
// a segment that grows (merge/join) updates in place instead of the whole list
// being rebuilt and re-keyed by array position.
let segmentSequence = 0;

function appendSpeakerSegment(segments, input, { mergeGapMs = 1500 } = {}) {
  const target = Array.isArray(segments) ? segments : [];
  const text = cleanText(input?.text);
  if (!text) return target;
  segmentSequence += 1;
  const segment = {
    id: input.id || `seg-${segmentSequence}`,
    speakerId: input.speakerId || "person-unknown",
    speakerLabel: input.speakerLabel || "Pessoa não identificada",
    text,
    startMs: Number.isFinite(Number(input.startMs)) ? Number(input.startMs) : null,
    endMs: Number.isFinite(Number(input.endMs)) ? Number(input.endMs) : null,
    language: input.language || null,
    provider: input.provider || null,
    joinToPrevious: input.joinToPrevious === true,
  };
  const last = target[target.length - 1];
  const gap = last?.endMs != null && segment.startMs != null ? segment.startMs - last.endMs : 0;
  if (last && last.speakerId === segment.speakerId && gap <= mergeGapMs) {
    const concatenate = segment.joinToPrevious && !/[.!?;:]$/.test(last.text);
    last.text = cleanText(concatenate ? `${last.text}${segment.text}` : `${last.text} ${segment.text}`);
    if (segment.endMs != null) last.endMs = segment.endMs;
    if (!last.language && segment.language) last.language = segment.language;
    return target;
  }
  target.push(segment);
  return target;
}

function timestamp(ms) {
  if (!Number.isFinite(Number(ms))) return "";
  const total = Math.max(0, Math.floor(Number(ms) / 1000));
  const hours = Math.floor(total / 3600);
  const minutes = Math.floor((total % 3600) / 60);
  const seconds = total % 60;
  return hours
    ? `${hours}:${String(minutes).padStart(2, "0")}:${String(seconds).padStart(2, "0")}`
    : `${String(minutes).padStart(2, "0")}:${String(seconds).padStart(2, "0")}`;
}

// Single source of truth for speaker labels across the saved transcript, the
// live captions and the G2 glasses display. Keep every user-facing "Pessoa N"
// flowing through here so a language switch localizes everywhere, not just in
// the saved note.
const SPEAKER_LABELS = {
  pt: { person: "Pessoa", unknown: "Pessoa não identificada", speakingNow: "Falando agora" },
  en: { person: "Person", unknown: "Unidentified person", speakingNow: "Speaking now" },
  fr: { person: "Personne", unknown: "Personne non identifiée", speakingNow: "En train de parler" },
};

function speakerLabelSet(language) {
  return SPEAKER_LABELS[language] || SPEAKER_LABELS.en;
}

function localizedSpeakerLabel(speakerId, language = "en") {
  const labels = speakerLabelSet(language);
  const index = String(speakerId || "").match(/^person-(\d+)$/)?.[1];
  return index ? `${labels.person} ${index}` : labels.unknown;
}

function formatSpeakerSegments(segments, { markdown = false, language = "pt" } = {}) {
  return (Array.isArray(segments) ? segments : []).map((segment) => {
    const time = timestamp(segment.startMs);
    // Only claim a speaker when we actually identified one. Stamping
    // "unidentified person" on every line adds no information and buries the
    // words, which is the opposite of a faithful transcript.
    const known = /^person-\d+$/.test(String(segment.speakerId || ""));
    const speakerLabel = known ? localizedSpeakerLabel(segment.speakerId, language) : "";
    const stamp = time ? `[${time}]` : "";
    const prefix = [stamp, speakerLabel ? `${speakerLabel}:` : ""].filter(Boolean).join(" ");
    if (!prefix) return segment.text;
    return markdown ? `**${prefix}** ${segment.text}` : `${prefix} ${segment.text}`;
  }).join(markdown ? "\n\n" : "\n");
}

module.exports = { SpeakerRegistry, SpeakerTurnStabilizer, appendSpeakerSegment, cleanText, formatSpeakerSegments, groupTokensBySpeaker, localizedSpeakerLabel, speakerLabelSet };

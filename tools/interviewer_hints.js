"use strict";

// Live question hints for the user who is conducting an interview. This engine
// runs after canonical transcript commit and cannot mutate transcript state.

const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");
const { searchPack } = require("./interview_prep_pack");

// Used when the interviewer wrote no criteria for the role, so the model still
// has a map of what an interview is supposed to cover.
const DEFAULT_CRITERIA = [
  "personal ownership vs team credit",
  "measurable outcomes",
  "requirements elicitation with stakeholders",
  "turning requirements into specs, business rules, user stories, acceptance criteria",
  "prioritisation and conflicting stakeholders",
  "working in Agile delivery with developers and QA",
  "technical fluency the role needs (data, SQL, APIs, tools)",
  "a mistake or failure and what changed afterwards",
  "motivation for this role and company",
].join("; ");

const DEFAULT_CONFIG = Object.freeze({
  enabled: true,
  language: "auto",
  candidate_name: "",
  target_role: "",
  company: "",
  evaluation_criteria: "",
  planned_minutes: 45,
  self_speaker_id: null,
  hint_frequency: "balanced",
  g2: { text_width: "narrow" },
  debounce_ms: 850,
  frequency_profiles: {
    low: { cooldown_ms: 18000, max_per_minute: 3, min_words: 8 },
    balanced: { cooldown_ms: 9000, max_per_minute: 6, min_words: 5 },
    high: { cooldown_ms: 5000, max_per_minute: 9, min_words: 4 },
  },
});

function deepMerge(base, patch) {
  const out = { ...base };
  for (const [key, value] of Object.entries(patch || {})) {
    out[key] = value && typeof value === "object" && !Array.isArray(value) && base[key] && typeof base[key] === "object"
      ? deepMerge(base[key], value)
      : value;
  }
  return out;
}

function readJson(file, fallback) {
  try { return JSON.parse(fs.readFileSync(file, "utf8").replace(/^﻿/, "")); } catch { return fallback; }
}

function writeJsonAtomic(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify(value, null, 2)}\n`, "utf8");
  fs.renameSync(tmp, file);
}

function words(text) {
  return String(text || "").trim().split(/\s+/).filter(Boolean);
}

function compact(text, max = 900) {
  const clean = String(text || "").replace(/\s+/g, " ").trim();
  return clean.length <= max ? clean : clean.slice(0, max).replace(/\s+\S*$/, "").trim();
}

// Three scannable cue phrases shown above every hint. Uses what the model
// returned when it complied, otherwise derives them from the rationale so the
// summary line is never empty.
function keyPointList(value, fallbackText, max = 3) {
  const seen = new Set();
  const points = [];
  const push = (item) => {
    if (typeof item !== "string" || points.length >= max) return;
    const point = compact(item.replace(/^[\s\-\u2013\u2014\u2022*\d.)]+/, "").replace(/[.!?]+$/, ""), 70);
    const key = point.toLowerCase();
    if (!point || seen.has(key)) return;
    seen.add(key);
    points.push(point);
  };
  for (const item of Array.isArray(value) ? value : []) push(item);
  if (!points.length) {
    for (const part of String(fallbackText || "").split(/(?<=[.!?])\s+|\s*[;:]\s*/)) push(part);
  }
  return points;
}

function normalize(text) {
  return String(text || "").normalize("NFD").replace(/[\u0300-\u036f]/g, "")
    .toLowerCase().replace(/[^a-z0-9\s]/g, " ").replace(/\s+/g, " ").trim();
}

function similarity(a, b) {
  const left = new Set(normalize(a).split(" ").filter((token) => token.length > 2));
  const right = new Set(normalize(b).split(" ").filter((token) => token.length > 2));
  if (!left.size || !right.size) return 0;
  let common = 0;
  for (const token of left) if (right.has(token)) common += 1;
  return common / Math.max(left.size, right.size);
}

function ensureQuestion(text) {
  const clean = compact(String(text || "").replace(/^[-*]\s*/, ""), 260)
    .replace(/^["'“”]+|["'“”]+$/g, "").trim();
  if (!clean || words(clean).length < 3) return "";
  return /[?？]$/.test(clean) ? clean : `${clean.replace(/[.!]+$/, "")}?`;
}

function languageCode(configured, detected) {
  if (["pt", "en", "fr"].includes(configured)) return configured;
  return ["pt", "en", "fr"].includes(detected) ? detected : "en";
}

function localized(language, key) {
  const values = {
    ownership: {
      pt: "Qual foi exatamente a sua contribuição individual nesse trabalho?",
      en: "What was your specific individual contribution to that work?",
      fr: "Quelle a été précisément votre contribution individuelle à ce travail ?",
    },
    metrics: {
      pt: "Que resultado mensurável esse trabalho produziu?",
      en: "What measurable result did that work produce?",
      fr: "Quel résultat mesurable ce travail a-t-il produit ?",
    },
    example: {
      pt: "Pode me dar um exemplo concreto e explicar o que você fez?",
      en: "Could you give me a concrete example and explain what you did?",
      fr: "Pouvez-vous donner un exemple concret et expliquer ce que vous avez fait ?",
    },
    tradeoff: {
      pt: "Qual foi o principal trade-off e como você tomou a decisão?",
      en: "What was the main trade-off, and how did you make the decision?",
      fr: "Quel était le principal compromis et comment avez-vous pris la décision ?",
    },
    followup: {
      pt: "O que você faria diferente hoje?",
      en: "What would you do differently today?",
      fr: "Que feriez-vous différemment aujourd'hui ?",
    },
  };
  return values[key]?.[language] || values[key]?.en || "";
}

function looksLikeQuestion(text) {
  const clean = String(text || "").trim();
  return /[?？]\s*$/.test(clean)
    || /^(what|why|how|when|where|who|which|tell me|describe|can you|could you|do you|have you|o que|por que|porque|como|quando|onde|quem|qual|conte|descreva|você pode|voce pode|pourquoi|comment|quand|où|qui|quel|pouvez-vous|décrivez)\b/i.test(clean);
}

function contextExcerpt(pack, max = 2600) {
  return (pack?.sections || []).slice(0, 12)
    .map((section) => `${section.id} [${section.kind}] ${section.heading}: ${section.body}`)
    .join("\n").slice(0, max);
}

function sourceLabels(pack, matches) {
  return (matches || []).map((match) => {
    const section = (pack?.sections || []).find((item) => item.id === match.sectionId);
    return section ? `${section.heading} · lines ${section.startLine}-${section.endLine}` : match.sectionId;
  }).filter(Boolean).slice(0, 3);
}

class InterviewerHints {
  constructor(deps = {}) {
    this.root = deps.root || require("./runtime_paths").vaultRoot();
    this.generateText = deps.generateText || (async () => null);
    this.onHint = deps.onHint || (() => {});
    this.isSessionCurrent = deps.isSessionCurrent || (() => true);
    this.configFile = path.join(this.root, "99_Config", "interviewer-hints.json");
    this.stateFile = path.join(this.root, "99_Config", "interviewer-hints-state.json");
    this.packFile = path.join(this.root, "99_Config", "interviewer-pack.json");
    this.config = deepMerge(deepMerge(DEFAULT_CONFIG, readJson(this.configFile, {})), deps.config || {});
    this.pack = readJson(this.packFile, null);
    this.hints = [];
    this.metrics = {};
    this.reset();
    const persisted = readJson(this.stateFile, { hints: [], metrics: {} });
    this.hints = Array.isArray(persisted.hints) ? persisted.hints.slice(0, 100) : [];
    this.metrics = {
      segmentsReceived: 0, interviewerQuestionsObserved: 0, candidateTurnsObserved: 0,
      hintsShown: 0, duplicatesSuppressed: 0, rateLimited: 0, modelCalls: 0,
      modelErrors: 0, fallbackHints: 0, useful: 0, notUseful: 0, used: 0, skipped: 0,
      ...(persisted.metrics || {}),
    };
  }

  reset() {
    this.sessionId = null;
    this.segments = [];
    this.lastQuestion = "";
    this.current = null;
    this.emittedAt = [];
    this.pending = null;
    this.pendingTimer = null;
    this.generation = 0;
    this.coveredSections = new Set();
    this.sessionStartedAt = Date.now();
    // Every question heard from the interviewer this session, so the model sees
    // what is already covered instead of only the previous question.
    this.askedQuestions = [];
  }

  profile() {
    return this.config.frequency_profiles[this.config.hint_frequency] || this.config.frequency_profiles.balanced;
  }

  isSelfSpeech(speakerId) {
    return this.config.self_speaker_id != null && speakerId != null
      && String(this.config.self_speaker_id) === String(speakerId);
  }

  setPack(pack) {
    this.pack = pack;
    if (pack) writeJsonAtomic(this.packFile, pack);
    else if (fs.existsSync(this.packFile)) fs.unlinkSync(this.packFile);
  }

  updateConfig(patch) {
    this.config = deepMerge(this.config, patch);
    writeJsonAtomic(this.configFile, this.config);
    return this.config;
  }

  enqueueFinal(text, sessionId, meta = {}) {
    if (!this.config.enabled || !String(text || "").trim()) return { queued: false };
    if (this.sessionId !== sessionId) { this.reset(); this.sessionId = sessionId; }
    // A mode switch mid-meeting must not restart the interview clock.
    const meetingStartedAt = Date.parse(meta.meetingStartedAt || "");
    if (Number.isFinite(meetingStartedAt) && meetingStartedAt < this.sessionStartedAt) this.sessionStartedAt = meetingStartedAt;
    this.metrics.segmentsReceived += 1;
    const segment = {
      text: compact(text), speakerId: meta.speakerId ?? null,
      language: meta.language || null, at: Date.now(),
    };
    this.segments.push(segment);
    this.segments = this.segments.filter((item) => Date.now() - item.at < 120000).slice(-120);

    // Explicit speaker identity wins. Without it, question-shaped turns are
    // treated as the interviewer's speech and statements as candidate answers.
    if (this.isSelfSpeech(segment.speakerId) || (!this.config.self_speaker_id && looksLikeQuestion(segment.text))) {
      this.lastQuestion = segment.text;
      this.askedQuestions = [...this.askedQuestions, compact(segment.text, 200)].slice(-30);
      this.metrics.interviewerQuestionsObserved += 1;
      return { queued: false, reason: "interviewer_turn" };
    }

    const prof = this.profile();
    if (words(segment.text).length < prof.min_words) return { queued: false, reason: "too_short" };
    this.metrics.candidateTurnsObserved += 1;
    this.pending = this.pending && this.pending.speakerId === segment.speakerId
      ? { ...segment, text: compact(`${this.pending.text} ${segment.text}`, 1600) }
      : segment;
    if (this.pendingTimer) clearTimeout(this.pendingTimer);
    const generation = ++this.generation;
    this.pendingTimer = setTimeout(() => {
      const candidateTurn = this.pending;
      this.pending = null;
      this.process(candidateTurn, sessionId, generation).catch((error) => {
        this.metrics.modelErrors += 1;
        console.error("[Interviewer Hints] background process:", error.message);
      });
    }, Math.max(0, Number.isFinite(Number(this.config.debounce_ms)) ? Number(this.config.debounce_ms) : 850));
    if (this.pendingTimer.unref) this.pendingTimer.unref();
    return { queued: true };
  }

  fallbackHint(answer, language, matches) {
    const normalized = normalize(answer);
    let kind = "example";
    if (/\b(challenge|difficult|conflict|trade.?off|desafio|conflito|dificil|compromis)\b/.test(normalized)) kind = "tradeoff";
    else if (!/\b(\d+|percent|percentage|metric|kpi|revenue|cost|time|%|metrica|resultado|chiffre|resultat)\b/.test(normalized)) kind = "metrics";
    else if (!/\b(i |my |eu |meu|minha|j ai|je |mon |ma )/.test(String(answer).toLowerCase())) kind = "ownership";
    const primaryQuestion = localized(language, kind);
    return {
      primaryQuestion,
      optionalFollowUp: localized(language, "followup"),
      keyPoints: keyPointList(null, primaryQuestion),
      reason: {
        pt: "Aprofundar a evidência e a contribuição real do candidato.",
        en: "Probe the candidate's evidence and actual contribution.",
        fr: "Approfondir les preuves et la contribution réelle du candidat.",
      }[language] || "Probe the candidate's evidence and actual contribution.",
      hintKind: kind === "metrics" ? "evidence_probe" : "follow_up",
      sourceType: matches.length ? "candidate_context+transcript" : "transcript",
      confidenceLabel: matches.length ? "high" : "medium",
    };
  }

  // Where in the interview we are, from elapsed time. The model cannot see the
  // clock, and without it kept probing details while the interviewer was
  // already wrapping up.
  interviewPhase(now = Date.now()) {
    const minutes = Math.max(0, (now - this.sessionStartedAt) / 60000);
    const planned = Number(this.config.planned_minutes) > 0 ? Number(this.config.planned_minutes) : 45;
    if (minutes < 4) return { minutes, phase: "opening" };
    if (minutes >= planned - 8) return { minutes, phase: "closing" };
    if (minutes >= planned * 0.55) return { minutes, phase: "scenario_and_role_fit" };
    return { minutes, phase: "experience_deep_dive" };
  }

  // The last stretch of the conversation. Streaming STT delivers an answer in
  // fragments; judging only the latest fragment produced questions about a
  // half-sentence.
  recentConversation(max = 1800) {
    return this.segments.slice(-40).map((segment) => segment.text).join(" ").slice(-max);
  }

  buildPrompt(answer, language, matches) {
    const langName = { pt: "Brazilian Portuguese", en: "English", fr: "French" }[language] || "English";
    const { minutes, phase } = this.interviewPhase();
    const alreadyAsked = [
      ...this.askedQuestions.slice(-12),
      ...this.hints.filter((hint) => hint.sessionId === this.sessionId).slice(0, 8).map((hint) => hint.primaryQuestion),
    ].filter(Boolean);
    const evidence = matches.map((match) => match.excerpt || match.answer || match.question || "").filter(Boolean).join("\n").slice(0, 1800);
    return {
      system:
        `You are a silent live interviewing assistant helping the INTERVIEWER, not the candidate. ` +
        `Suggest the single best next question after the candidate's latest answer. Write in ${langName}. ` +
        `Use candidateContext only as evidence; never invent employment, skills, dates, metrics, protected traits, or conclusions. ` +
        `Do not suggest discriminatory questions about age, health, family, religion, ethnicity, disability, pregnancy, nationality or other protected status. ` +
        `Prefer a concrete follow-up that tests ownership, evidence, decisions, depth or role fit. ` +
        `How to choose: read recentConversation (the transcript is live and may be fragmented or missing words; never quiz the candidate on a garbled phrase, ask them to clarify instead). ` +
        `If the answer was vague or said "we", ask what THEY personally did. If it had no outcome, ask for the result or a metric. ` +
        `If it was solid, move on to an uncovered criterion from evaluationCriteria (or evaluationCriteriaFallback) instead of drilling further. ` +
        `Never repeat or paraphrase anything in alreadyAsked. ` +
        `Match interviewPhase: opening = warm and broad; experience_deep_dive = one concrete past situation (STAR); ` +
        `scenario_and_role_fit = a short hypothetical tied to the role; closing = motivation, open doubts, or invite their questions. ` +
        `The question must be speakable in one breath: one question, at most 25 words, open-ended, no preamble. ` +
        `Return strict JSON only: {"keyPoints":["beat 1","beat 2","beat 3"],"primaryQuestion":"complete question","optionalFollowUp":"optional second question or empty","reason":"short interviewer-only rationale","hintKind":"follow_up|experience_probe|technical|behavioral|clarification|evidence_probe|role_fit|closing"}. ` +
        `keyPoints must be exactly 3 short cue phrases (2-6 words each) naming what this question is probing, so the interviewer can grasp it at a glance without reading the whole hint.`,
      user: JSON.stringify({
        candidateName: this.config.candidate_name || "",
        targetRole: this.config.target_role || "",
        company: this.config.company || "",
        evaluationCriteria: this.config.evaluation_criteria || "",
        evaluationCriteriaFallback: this.config.evaluation_criteria ? "" : DEFAULT_CRITERIA,
        interviewPhase: phase,
        elapsedMinutes: Math.round(minutes),
        previousQuestion: this.lastQuestion,
        alreadyAsked,
        recentConversation: this.recentConversation(),
        candidateAnswer: answer,
        candidateContext: evidence || contextExcerpt(this.pack),
      }),
    };
  }

  async process(segment, sessionId, generation) {
    if (!segment || generation !== this.generation || !this.isSessionCurrent(sessionId)) return null;
    const prof = this.profile();
    const now = Date.now();
    this.emittedAt = this.emittedAt.filter((at) => now - at < 60000);
    if (this.emittedAt.length >= prof.max_per_minute
      || (this.emittedAt.length && now - this.emittedAt.at(-1) < prof.cooldown_ms)) {
      this.metrics.rateLimited += 1;
      return null;
    }

    const language = languageCode(this.config.language, segment.language);
    const retrieval = this.pack
      ? searchPack(this.pack, `${this.lastQuestion} ${segment.text}`, { limit: 4 })
      : { matches: [], latencyMs: 0 };
    const sources = sourceLabels(this.pack, retrieval.matches);
    if (!sources.length && this.pack?.sections?.length) {
      sources.push(...this.pack.sections.slice(0, 2).map((section) =>
        `${section.heading} · lines ${section.startLine}-${section.endLine}`));
    }
    let built = null;
    try {
      this.metrics.modelCalls += 1;
      const prompt = this.buildPrompt(segment.text, language, retrieval.matches);
      const raw = await this.generateText(prompt.system, prompt.user, {
        maxTokens: 420, temperature: 0.15, timeoutMs: 5500, skipGlm: true,
      });
      const parsed = JSON.parse(String(raw || "").replace(/^```(?:json)?\s*|\s*```$/gi, ""));
      const primaryQuestion = ensureQuestion(parsed.primaryQuestion);
      if (primaryQuestion) {
        built = {
          primaryQuestion,
          optionalFollowUp: parsed.optionalFollowUp ? ensureQuestion(parsed.optionalFollowUp) : "",
          keyPoints: keyPointList(parsed.keyPoints, parsed.reason || primaryQuestion),
          reason: compact(parsed.reason, 280),
          hintKind: String(parsed.hintKind || "follow_up").slice(0, 40),
          sourceType: retrieval.matches.length ? "candidate_context+model" : "model",
          confidenceLabel: retrieval.matches.length ? "high" : "medium",
          modelProvider: "routed",
        };
      }
    } catch {
      this.metrics.modelErrors += 1;
    }
    if (!built) {
      built = this.fallbackHint(segment.text, language, retrieval.matches);
      if (sources.length && built.sourceType === "transcript") built.sourceType = "candidate_context+transcript";
      this.metrics.fallbackHints += 1;
    }

    if (this.hints.slice(0, 8).some((hint) => similarity(hint.primaryQuestion, built.primaryQuestion) >= 0.72)) {
      this.metrics.duplicatesSuppressed += 1;
      return null;
    }
    if (generation !== this.generation || !this.isSessionCurrent(sessionId)) return null;
    const hint = {
      id: `iq-${crypto.randomBytes(5).toString("hex")}`,
      strategy: "interviewer_question",
      sessionId,
      detectedAt: new Date().toISOString(),
      language,
      candidateAnswerExcerpt: compact(segment.text, 360),
      previousQuestion: compact(this.lastQuestion, 300),
      sourceRefs: sources,
      feedback: null,
      status: "active",
      ...built,
    };
    this.current = hint;
    this.hints.unshift(hint);
    this.hints = this.hints.slice(0, 100);
    this.emittedAt.push(Date.now());
    this.metrics.hintsShown += 1;
    this.persist();
    try { this.onHint(hint, sessionId); } catch (error) { console.error("[Interviewer Hints] onHint:", error.message); }
    return hint;
  }

  persist() {
    writeJsonAtomic(this.stateFile, { hints: this.hints, metrics: this.metrics });
  }

  feedback(id, useful, reason = "") {
    const hint = this.hints.find((item) => item.id === id);
    if (!hint) return null;
    hint.feedback = useful ? "useful" : "not_useful";
    hint.feedbackReason = compact(reason, 300);
    this.metrics[useful ? "useful" : "notUseful"] += 1;
    this.persist();
    return hint;
  }

  mark(id, status) {
    const hint = this.hints.find((item) => item.id === id);
    if (!hint || !["used", "skipped"].includes(status)) return null;
    hint.status = status;
    this.metrics[status] += 1;
    if (this.current?.id === id) this.current = null;
    this.persist();
    return hint;
  }

  getCurrent() { return this.current; }
  getRecent(limit = 20) { return this.hints.slice(0, Math.max(1, Math.min(100, Number(limit) || 20))); }
  getStatus() {
    return {
      ok: true,
      enabled: this.config.enabled,
      strategy: "interviewer_question",
      candidateName: this.config.candidate_name,
      targetRole: this.config.target_role,
      company: this.config.company,
      evaluationCriteria: this.config.evaluation_criteria,
      language: this.config.language,
      hintFrequency: this.config.hint_frequency,
      selfSpeakerId: this.config.self_speaker_id,
      g2Width: this.config.g2.text_width,
      packReady: !!this.pack,
      packSections: this.pack?.sections?.length || 0,
      current: this.current,
      metrics: { ...this.metrics },
    };
  }
}

module.exports = InterviewerHints;
module.exports.ensureQuestion = ensureQuestion;
module.exports.looksLikeQuestion = looksLikeQuestion;
module.exports.similarity = similarity;

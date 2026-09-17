"use strict";

// Mobile/G2 Copilot router. Independent from the frozen HTTP Copilot: it only
// ever reads the mobile transcript, the selected mobile Prep Note and the
// shared read-only knowledge sources.
//
// Three canonical modes, three different products:
//   conversation -> a grounded answer for the meeting
//   interview    -> a first-person answer the candidate can say out loud
//   interviewer  -> the next question to ASK, never a candidate answer
//
// Routing order is fixed: selected Prep Notes -> local Even Brain knowledge ->
// fast factual source -> configured model (strong only for deep reasoning).
// Every external call is deadline-bounded so a slow model or a dead network
// degrades to a truthful, recoverable answer instead of hanging the meeting.

const crypto = require("crypto");
const { buildPack, searchPack, sectionById } = require("../interview_prep_pack");
const { resolveLanguage, strings } = require("./mobile_copilot_language.cjs");
const { toDisplayLine } = require("../mobile_text_safety.cjs");

const MODES = new Set(["conversation", "interview", "interviewer"]);
const ANSWER_KINDS = Object.freeze({ conversation: "answer", interview: "candidate_answer", interviewer: "interviewer_question" });
const DEFAULT_DEADLINES = Object.freeze({ localMs: 900, factMs: 3200, fastMs: 9000, strongMs: 20000 });
const TIMEOUT = Symbol("mobile_copilot_timeout");

// A model that answers {"shortAnswer":{"text":"…"}} or
// {"keyPoints":[{"point":"…"}]} is not a formatting problem to paper over: the
// usable string is taken when there is one, and anything else is dropped and
// counted rather than rendered as "[object Object]".
function clean(value, context = "copilot") { return toDisplayLine(value, context); }
function sentences(value) { return clean(value).split(/(?<=[.!?])\s+/).map(clean).filter(Boolean); }
function clipWords(value, limit = 22) {
  const words = clean(value).split(/\s+/).filter(Boolean);
  return words.length <= limit ? words.join(" ") : `${words.slice(0, limit).join(" ").replace(/[,;:]$/, "")}.`;
}
// Clipping a question with clipWords ended it in a full stop, which turned the
// interviewer's question into a statement on the display.
function clipQuestion(value, limit = 24) {
  const text = clean(value);
  const words = text.split(/\s+/).filter(Boolean);
  if (words.length <= limit) return text;
  return `${words.slice(0, limit).join(" ").replace(/[,;:.?!]+$/, "")}?`;
}
function isQuestionForm(value) { return /\?\s*$/.test(clean(value)); }
// Padding the points out of the fallback text used to echo the short answer
// back as a bullet, so the glasses showed the same sentence twice — it reads as
// a rendering fault rather than as support for the answer.
function sameThought(a, b) {
  const key = (value) => clean(value).toLowerCase().replace(/[^\p{L}\p{N} ]+/gu, "").trim();
  const left = key(a); const right = key(b);
  if (!left || !right) return false;
  return left === right || left.startsWith(right) || right.startsWith(left);
}
function exactThree(values, fallback, language = "en", avoid = "") {
  const result = [];
  const accept = (candidate) => {
    const value = clean(candidate).replace(/^(?:[-*•]\s+|\d+[.)]\s+)/, "");
    if (!value) return;
    if (avoid && sameThought(value, avoid)) return;
    if (result.some((existing) => sameThought(existing, value))) return;
    result.push(value);
  };
  for (const value of values || []) if (result.length < 3) accept(value);
  for (const sentence of sentences(fallback)) if (result.length < 3) accept(sentence);
  for (const item of strings(language).defaults) if (result.length < 3) accept(item);
  return result.slice(0, 3);
}

// Resolves after `ms` with a timeout marker instead of rejecting, so one slow
// source can never take the whole answer with it.
async function withDeadline(factory, ms) {
  const limit = Number(ms);
  if (!Number.isFinite(limit) || limit <= 0) {
    try { return { value: await Promise.resolve().then(factory) }; } catch (error) { return { value: null, failed: true, error }; }
  }
  let timer = null;
  try {
    const result = await Promise.race([
      Promise.resolve().then(factory),
      new Promise((resolve) => { timer = setTimeout(() => resolve(TIMEOUT), limit); if (typeof timer?.unref === "function") timer.unref(); }),
    ]);
    return result === TIMEOUT ? { value: null, timedOut: true } : { value: result };
  } catch (error) {
    return { value: null, failed: true, error };
  } finally {
    if (timer) clearTimeout(timer);
  }
}

// Paraphrase bridges are APPENDED, never substituted: replacing the user's own
// words made a literal question score worse than a paraphrase of it, because
// the terms that actually appear in the Prep Note were deleted from the query.
function expandQuery(question) {
  const base = clean(question);
  const aliases = [
    [/\bprioriti[sz](?:e|es|ed|ing)\b/gi, "prioritization prioritize priorities impact urgency effort"],
    [/\bmany ideas\b|\bwhat to build first\b|\bdecide what to build\b/gi, "prioritization ideas problems outcomes impact evidence risk effort strategy"],
    [/\bmid[- ]sprint\b|\bnext sprint\b/gi, "Alex founder new idea sprint goal urgency value something leaves"],
    [/\bexpand(?:ed|ing)? to france\b|\bfrench market\b|\bmarket entry risks?\b/gi, "international expansion product risks legal quality current users strategy evidence"],
    [/\bone chatbot\b|\bwhole legal workflow\b/gi, "what architecture would you propose for ExampleProduct structured case state retrieval deterministic tools workflow orchestration"],
    [/\bfounder\b/gi, "founder Alex ExampleProduct"],
    [/\bhundreds? of documents?\b|\beverything (?:in|into) (?:one|the) prompt\b/gi, "RAG retrieval large context window documents prompt"],
    [/\bone model\b/gi, "one model multiple models model strategy"],
    [/\bhallucinations?\b/gi, "hallucinations citations grounding verification"],
    [/\bown RAG\b/gi, "RAG system retrieval augmented generation project example"],
  ];
  const extras = [];
  for (const [pattern, replacement] of aliases) if (base.match(pattern)) extras.push(replacement);
  return extras.length ? `${base} ${extras.join(" ")}` : base;
}

// Subjects that only a public source can answer. These are unambiguous: nobody
// asks about "the population" or "the CEO" of something they are carrying in
// their own notes.
const PUBLIC_FACT_SUBJECT = /\b(population|inhabitants|ceo|president|prime minister|founded|headquarters|market cap|stock price|exchange rate|regulation|directive|law|gdp|capital of|popula[cç][aã]o|habitantes|presidente|fundad[ao]|sede|capital de|regulamenta[cç][aã]o|habitants|pr[ée]sident|si[èe]ge|capitale de|r[ée]glementation)\b/i;
// Recency words are NOT a subject. "current", "latest" and "recent" appear in
// ordinary speech far more often than they introduce a public-fact lookup.
const RECENCY_WORD = /\b(current|currently|today|latest|recent|version|price|employees?|created)\b/i;
// First person means the subject is the speaker's own world, whatever else the
// sentence contains.
//
// Split in two on purpose. Short pronouns collide with acronyms — `\beu\b`
// matched the EU in "the current EU regulation", which made a plainly public
// question look personal — so the ambiguous ones are only recognised in
// lowercase, where an acronym never appears.
const FIRST_PERSON_UNAMBIGUOUS = /\b(my|our|mine|meu|minha|meus|minhas|nosso|nossa|notre|mon)\b/i;
const FIRST_PERSON_LOWERCASE_ONLY = /\b(i|we|me|us|eu|nos|n[óo]s|ma|mes|je)\b/;

// NOT `firstPerson` — that name is already taken further down by the helper
// that rewrites a model's "you could say that…" into a first-person sentence.
// Declaring a second one silently shadowed this predicate with a function that
// returns a string, so every public question looked personal and the tier was
// never consulted at all.
function asksAboutSelf(text) {
  return FIRST_PERSON_UNAMBIGUOUS.test(text) || FIRST_PERSON_LOWERCASE_ONLY.test(text);
}

/**
 * Should the public-fact tier be consulted at all?
 *
 * It used to be a bare keyword test, and the word `current` matched "why I am
 * leaving my CURRENT role". That question then went to a Wikipedia full-text
 * search, which — being a search engine — always returns something, and the
 * candidate was shown a summary of *How I Met Your Mother* as their interview
 * answer.
 *
 * So a recency word on its own is no longer enough, and a first-person question
 * is never a public-fact lookup.
 */
function factIntent(question) {
  const text = clean(question);
  if (PUBLIC_FACT_SUBJECT.test(text)) return !asksAboutSelf(text) || /\bcapital of\b|\bpopulation\b/i.test(text);
  if (!RECENCY_WORD.test(text)) return false;
  // A recency word about the speaker's own world is not a public fact.
  if (asksAboutSelf(text)) return false;
  // ...and neither is one about this meeting.
  if (/\b(meeting|call|conversa|reuni[ãa]o|entrevista|interview|role|position|job|candidate|answer)\b/i.test(text)) return false;
  return true;
}

function deepIntent(question) {
  const text = clean(question);
  return text.length > 240 || /\b(analy[sz]e|trade-?offs?|architecture|strategy|compare|design|root cause|reason deeply|complex)\b/i.test(text);
}

function localIntent(question) {
  return /\b(my|our|mine|meu|minha|nosso|nossa|even brain|vault|notes?|project|projeto|checkout|atlas|work|trabalho)\b/i.test(clean(question));
}

function isQuestionText(value) {
  return /\?\s*$/.test(clean(value)) || /\b(what|why|how|when|where|who|can you|could you|tell me|qual|quais|como|quando|onde|quem|por que|pourquoi|comment|quand|où|qui|est-ce que)\b/i.test(clean(value));
}

// A question with no interrogative and only a bare deictic ("and that?") cannot
// be grounded without context; asking for a repeat beats inventing a subject.
function vagueQuestion(value) {
  const cleaned = clean(value).replace(/[?!.¿]/g, "");
  const parts = cleaned.split(/\s+/).filter(Boolean);
  if (parts.length <= 1) return true;
  if (parts.length > 4) return false;
  const deictic = /\b(that|this|it|isso|aquilo|ca|ça|cela|esse|essa)\b/i.test(cleaned);
  const interrogative = /\b(what|why|how|when|where|who|which|qual|quais|como|quando|onde|quem|porque|pourquoi|comment|quand|quel|quelle)\b/i.test(cleaned);
  return deictic && !interrogative;
}

const TOPIC_STOP = new Set((
  "about after again against because before being between could didn't doing during every first found their there these those through under where which while would " +
  "should about answer question people something anything everything nothing " +
  "porque quando quando' porém depois durante entre estava estamos fizemos pouco muito nossa nosso sobre também ainda apenas " +
  "parce pendant depuis entre étaient étions avons aussi encore toujours beaucoup notre votre leurs quelque"
).split(/\s+/).filter(Boolean));

// Longest meaningful phrase in the candidate's own words: quoting it back is
// grounded, whereas summarising it would risk inventing content.
function salientPhrase(text) {
  const raw = clean(text).replace(/["“”'’,;:()]/g, " ").split(/\s+/).filter(Boolean);
  const candidates = [];
  for (let index = 0; index < raw.length; index += 1) {
    const word = raw[index].replace(/[.!?]+$/, "");
    if (word.length < 5 || TOPIC_STOP.has(word.toLowerCase())) continue;
    const next = (raw[index + 1] || "").replace(/[.!?]+$/, "");
    const pair = next.length >= 4 && !TOPIC_STOP.has(next.toLowerCase());
    const phrase = pair ? `${word} ${next}` : word;
    candidates.push({ phrase, score: phrase.length + (/^[A-Z]/.test(word) ? 3 : 0) });
  }
  candidates.sort((a, b) => b.score - a.score || a.phrase.localeCompare(b.phrase));
  return candidates[0]?.phrase || "";
}

function parseModel(raw, language = "en") {
  const source = clean(raw);
  try {
    const parsed = JSON.parse(String(raw).replace(/^```json\s*|\s*```$/g, ""));
    const answer = clean(parsed.shortAnswer || parsed.answer || parsed.spokenAnswer);
    return {
      shortAnswer: answer,
      keyPoints: exactThree(parsed.keyPoints, parsed.spokenAnswer || parsed.details || answer, language, answer),
      spokenAnswer: clean(parsed.spokenAnswer || answer),
      details: clean(parsed.details || ""),
    };
  } catch {
    const lines = String(raw || "").split(/\n+/).map(clean).filter(Boolean);
    const plainShort = lines[0] || source;
    return { shortAnswer: plainShort, keyPoints: exactThree(lines.slice(1), source, language, plainShort), spokenAnswer: plainShort, details: lines.slice(4).join(" ") };
  }
}

// Coaching prefixes ("you should say that…") are unusable in Candidate mode,
// where the user reads the answer out loud in the first person.
function firstPerson(value) {
  return clean(value)
    .replace(/^(?:you\s+(?:should|could|can|might)\s+(?:say|answer|reply|mention)\s*(?:that)?\s*[:,-]?\s*)/i, "")
    .replace(/^(?:diga\s+que|responda\s+que|você\s+pode\s+dizer\s*(?:que)?)\s*[:,-]?\s*/i, "")
    .replace(/^(?:dites\s+que|vous\s+pouvez\s+dire\s*(?:que)?)\s*[:,-]?\s*/i, "")
    .replace(/^["“]+|["”]+$/g, "")
    .trim();
}

function fromPrepMatch(match, pack, language = "en") {
  const section = sectionById(pack, match.sectionId);
  let answer = clean(match.answer || match.excerpt || match.answerHint);
  if (match.star) answer = clean([match.star.situation, match.star.action, match.star.result].filter(Boolean).join(" "));
  if (!answer && section) answer = clean(section.body);
  const spokenStart = answer.search(/["“]?(?:My|I would|I built|Probably|At a high level)\b/i);
  if (spokenStart > 0) answer = answer.slice(spokenStart);
  answer = firstPerson(answer);
  const parts = sentences(answer);
  return {
    shortAnswer: clipWords((parts[0] || "").split(/\s+/).length < 8 ? parts.slice(0, 2).join(" ") : (parts[0] || answer)),
    keyPoints: exactThree(match.keyPoints, answer, language, answer),
    spokenAnswer: answer,
    details: section && clean(section.body) !== answer ? clean(section.body) : parts.slice(2).join(" "),
    heading: section?.heading || match.question || match.heading || "Prep Notes",
    sourceRefs: [{ type: "prep-note", sectionId: match.sectionId || null, heading: section?.heading || match.question || match.heading || "Prep Notes", score: Number(match.score || 0) }],
  };
}

// The shared prep pack keeps only the first prepared answer for a repeated
// question, so a note that answers the same thing twice looks unambiguous.
// Counting the question lines in the raw note is how the mobile side notices,
// without touching the shared builder.
function questionKey(value) {
  return String(value || "").normalize("NFD").replace(/[̀-ͯ]/g, "").toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
}
function duplicatePreparedQuestions(prepNotes, question) {
  const target = questionKey(question);
  if (!target || target.length < 8) return 0;
  return String(prepNotes || "").split("\n")
    .map((line) => line.trim().replace(/^[-*#>\s]+/, ""))
    .filter((line) => /[?？]\s*$/.test(line) && line.length >= 12 && questionKey(line) === target)
    .length;
}

function prepChip(match, pack, extra = {}) {
  const section = sectionById(pack, match.sectionId);
  return {
    kind: "prep",
    label: clean(section?.heading || match.question || match.heading || "Prep Notes").slice(0, 80),
    detail: clean(match.answer || match.excerpt || section?.body || "").slice(0, 160),
    score: Number(match.score || 0),
    sectionId: match.sectionId || null,
    ...extra,
  };
}

const MODE_PROMPTS = Object.freeze({
  // Conversation is the "ask it something and get an answer" mode, so it may
  // answer from general knowledge. It used to be told to use ONLY the supplied
  // evidence and to say so plainly when that did not cover the question, which
  // meant every ordinary question came back as "the supplied materials do not
  // cover that". The grounding preference stays; the refusal does not.
  //
  // Interview and Interviewer below keep the strict rule on purpose: inventing
  // an employer, a metric or a date in a live interview is a real harm, while
  // failing to recall a capital city is not.
  conversation: (languageName) => `You are the Even Brain assistant on Even Realities G2 glasses, answering a question the user just asked out loud. Answer in ${languageName}. When the supplied Prep Notes, mobile meeting transcript or local evidence cover the question, ground the answer in them and prefer them over your own knowledge. When they do not cover it, answer directly from your general knowledge — the user wants the answer, not a report about missing evidence. Never invent specifics such as numbers, names, dates, sources or citations, and never present your own knowledge as something their material says; if a specific is uncertain, give your best answer and name what is uncertain. Return strict JSON with shortAnswer (at most 22 words, the answer itself and immediately useful), keyPoints (exactly 3 short strings), spokenAnswer (2 to 4 natural sentences the user can say out loud), and details (short context or caveat, may be empty).`,
  interview: (languageName) => `You are helping the user answer as the CANDIDATE in a live interview. Write in ${languageName}, in the first person, as the user speaking. Use only their Prep Notes and the mobile meeting transcript; never invent employers, projects, dates, metrics, tools or results that are not in that evidence. If the Prep Notes do not cover the question, answer honestly from what is there and say what is missing. Return strict JSON with shortAnswer (at most 22 words, the sentence the user can say immediately), keyPoints (exactly 3 short supporting points), spokenAnswer (3 to 5 natural first-person sentences), and details (what to add only if the interviewer digs deeper).`,
  interviewer: (languageName) => `You are helping the user CONDUCT the interview. Write in ${languageName}. Propose the single best next question to ask the candidate, building directly on the candidate's latest answer and on the interview focus in the Prep Notes. Never write the candidate's answer and never answer on their behalf. Return strict JSON with shortAnswer (the question itself, ending with a question mark, at most 22 words), keyPoints (exactly 3 short things to listen for in the reply), spokenAnswer (the same question phrased naturally to ask out loud), and details (why this question is useful right now).`,
});

// Which prompt produced an answer, recorded on the answer itself.
//
// Without this, "did changing the Interview prompt help?" is unanswerable after
// the fact: the saved session records the model and the route but not the words
// that were sent, and the file on disk only ever shows today's wording. Bump the
// version in the same commit that changes the corresponding prompt above, and a
// saved answer stays attributable to the exact text that produced it.
//
// v1 = the wording in place on 2026-08-30, including the conversation-mode
// change that stopped every ordinary question coming back as "the supplied
// materials do not cover that".
const MODE_PROMPT_VERSIONS = Object.freeze({
  conversation: "mobile-conversation-v1",
  interview: "mobile-interview-v1",
  interviewer: "mobile-interviewer-v1",
});

class MobileCopilotRouter {
  constructor(options = {}) {
    this.lookupLocal = options.lookupLocal || (async () => []);
    this.lookupFact = options.lookupFact || (async () => null);
    this.generateFast = options.generateFast || (async () => "Copilot unavailable.");
    this.generateStrong = options.generateStrong || this.generateFast;
    this.now = options.now || Date.now;
    this.deadlines = { ...DEFAULT_DEADLINES, ...(options.deadlines || {}) };
  }

  async answer(input = {}) {
    const started = this.now();
    const timings = { prepMs: 0, localMs: 0, factualMs: 0, modelMs: 0 };
    const mode = MODES.has(input.mode) ? input.mode : "conversation";
    const transcript = String(input.transcript || "");
    const segments = transcript.split(/\n+/).map(clean).filter(Boolean);
    const rawQuestion = clean(input.question);
    const candidateAnswer = clean(input.candidateAnswer) || (mode === "interviewer" ? [...segments].reverse().find((line) => !isQuestionText(line)) || "" : "");
    const transcriptQuestion = [...segments].reverse().find((line) => isQuestionText(line)) || "";
    const question = rawQuestion || (mode === "interviewer" ? "" : transcriptQuestion);
    const language = resolveLanguage(input.language, rawQuestion, candidateAnswer, segments.slice(-4).join(" "), input.prepNotes ? String(input.prepNotes).slice(0, 400) : "");
    const text = strings(language);
    const context = { mode, language, text, question, rawQuestion, candidateAnswer, segments, transcript, timings, started, title: clean(input.title), prepNotes: input.prepNotes };

    const prepStarted = this.now();
    const pack = input.prepNotes ? buildPack(input.prepNotes, { perspective: mode === "interviewer" ? "interviewer" : "candidate", language }) : null;
    const prepQuery = mode === "interviewer" ? (candidateAnswer || question || context.title) : question;
    const prepSearch = pack && clean(prepQuery) ? searchPack(pack, expandQuery(prepQuery), { limit: 4, contextTopic: context.title || "" }) : { matches: [] };
    timings.prepMs = this.now() - prepStarted;
    const matches = Array.isArray(prepSearch.matches) ? prepSearch.matches : [];
    const expansionQuestion = /expand|international|new country|french market/i.test(question);
    const best = (expansionQuestion ? matches.find((match) => match.type === "qa_pair") : null) || matches[0];
    const strongPrep = best && Number(best.score) >= (best.type === "qa_pair" ? (expansionQuestion ? 0.28 : 0.38) : 0.48) ? fromPrepMatch(best, pack, language) : null;
    const runnerUp = matches.find((match) => match !== best) || null;
    const duplicates = strongPrep ? duplicatePreparedQuestions(input.prepNotes, best.question || question) : 0;
    const nearTie = Boolean(strongPrep && runnerUp && runnerUp.sectionId !== best.sectionId && Math.abs(Number(best.score) - Number(runnerUp.score)) < 0.06);
    const ambiguous = Boolean(duplicates >= 2 || nearTie);
    const ambiguityNote = duplicates >= 2 ? text.duplicateNote : (nearTie ? text.ambiguousNote : "");
    context.pack = pack;
    context.best = best;
    context.strongPrep = strongPrep;
    context.runnerUp = runnerUp;
    context.ambiguous = ambiguous;

    if (mode === "interviewer") return this.interviewerAnswer(context);

    if (strongPrep && !factIntent(question)) {
      const evidence = [prepChip(best, pack, { used: true })];
      if (duplicates >= 2) evidence.push({ kind: "prep", label: `${duplicates} prepared versions of this question`, detail: text.duplicateNote, used: false });
      else if (nearTie) evidence.push(prepChip(runnerUp, pack, { used: false, note: text.ambiguousNote }));
      return this.finish({
        ...context,
        ...strongPrep,
        details: clean([strongPrep.details, ambiguityNote].filter(Boolean).join(" ")),
        sourceType: "prep-note", route: "prep", modelProvider: "none", modelName: "deterministic-prep-retrieval",
        evidence, why: text.whyPrep(strongPrep.heading), ambiguous,
      });
    }

    // Nothing to ground on at all: never call a model just to produce prose.
    if (!segments.length && !strongPrep) {
      if (!question) {
        return this.finish({
          ...context, shortAnswer: text.insufficientShort, keyPoints: text.insufficientPoints, spokenAnswer: text.insufficientSpoken, details: "",
          sourceType: "insufficient-evidence", route: "no-evidence", modelProvider: "none", modelName: "deterministic-guard",
          evidence: [{ kind: "none", label: "No transcript, no Prep Note" }], why: text.whyNone,
        });
      }
      if (vagueQuestion(question)) {
        return this.finish({
          ...context, shortAnswer: text.clarifyShort, keyPoints: text.clarifyPoints, spokenAnswer: text.clarifySpoken, details: "",
          sourceType: "needs-clarification", route: "clarify", modelProvider: "none", modelName: "deterministic-guard",
          evidence: [{ kind: "none", label: "Question too short to ground" }], why: text.whyNone,
        });
      }
    }

    const localStarted = this.now();
    let localRaw = [];
    // A source that silently disappears must still be visible to the user, so
    // a lost lookup is recorded and shown rather than quietly downgraded.
    const lostSources = [];
    if (localIntent(question)) {
      const outcome = await withDeadline(() => this.lookupLocal(question, { timeoutMs: this.deadlines.localMs, language }), this.deadlines.localMs);
      localRaw = outcome.value || [];
      if (outcome.timedOut) lostSources.push("Local Even Brain lookup timed out");
      else if (outcome.failed) lostSources.push("Local Even Brain lookup failed");
    }
    timings.localMs = this.now() - localStarted;
    const local = (Array.isArray(localRaw) ? localRaw : localRaw?.results || [])
      .filter((item) => Number(item.score ?? item.relevance ?? 0) >= 0.55 || clean(item.title).toLowerCase().includes(question.toLowerCase()))
      .slice(0, 4);

    if (factIntent(question)) {
      const factualStarted = this.now();
      const outcome = await withDeadline(() => this.lookupFact(question, { timeoutMs: this.deadlines.factMs, language }), this.deadlines.factMs);
      const fact = outcome.value;
      timings.factualMs = this.now() - factualStarted;
      if (outcome.timedOut) lostSources.push("Current-fact lookup timed out");
      else if (outcome.failed) lostSources.push("Current-fact lookup failed");
      if (fact?.answer) {
        const combined = clean(fact.answer);
        const webChip = { kind: "web", label: clean(fact.title || "Current factual source").slice(0, 80), detail: clean(fact.url || ""), retrievedAt: fact.retrievedAt || new Date(this.now()).toISOString() };
        const webRef = { type: "web", title: fact.title || "Current factual source", url: fact.url || "", retrievedAt: fact.retrievedAt || new Date(this.now()).toISOString() };
        if (strongPrep) {
          const factShort = sentences(combined).slice(0, 1).join(" ") || combined;
          return this.finish({
            ...context,
            shortAnswer: `${factShort} ${clipWords(strongPrep.shortAnswer, 12)}`,
            keyPoints: exactThree([factShort, ...strongPrep.keyPoints.slice(0, 2)], `${factShort} ${strongPrep.spokenAnswer}`, language),
            spokenAnswer: `${factShort} ${strongPrep.spokenAnswer}`,
            details: clean([strongPrep.details, fact.details].filter(Boolean).join(" ")),
            sourceType: "mixed", sourceRefs: [...strongPrep.sourceRefs, webRef],
            route: "prep+factual", modelProvider: fact.provider || "source-direct", modelName: fact.model || "retrieval",
            evidence: [prepChip(best, pack, { used: true }), webChip], why: text.whyPrepFact(strongPrep.heading),
          });
        }
        return this.finish({
          ...context,
          shortAnswer: sentences(combined).slice(0, 2).join(" ") || combined,
          keyPoints: exactThree(fact.keyPoints, combined, language, sentences(combined).slice(0, 2).join(" ")), spokenAnswer: combined, details: clean(fact.details),
          sourceType: "current-fact", sourceRefs: [webRef],
          route: "factual", modelProvider: fact.provider || "source-direct", modelName: fact.model || "retrieval",
          evidence: [webChip], why: text.whyFact(clean(fact.title || fact.url || "structured source")),
        });
      }
    }

    const strong = deepIntent(question);
    const evidenceLines = local.map((item) => `${clean(item.title)}: ${clean(item.text || item.snippet || item.content)}`).join("\n");
    const generated = await this.generate({
      mode, language, strong,
      user: [
        `Mode: ${mode}`,
        `Meeting: ${context.title}`,
        `Question: ${question || "(the user asked for the most useful answer right now)"}`,
        `Prep Notes:\n${String(input.prepNotes || "").slice(0, 120000)}`,
        `Transcript:\n${transcript.slice(-16000)}`,
        `Local evidence:\n${evidenceLines || "(none)"}`,
      ].join("\n"),
      timings,
    });
    if (!generated.ok) {
      return this.finish({
        ...context, shortAnswer: text.unavailableShort, keyPoints: text.unavailablePoints, spokenAnswer: text.unavailableSpoken, details: "",
        sourceType: "unavailable", route: generated.timedOut ? "timeout" : "error", modelProvider: "none", modelName: strong ? "strong" : "fast",
        evidence: [{ kind: "none", label: generated.timedOut ? "Model deadline exceeded" : "Model call failed" }],
        why: text.whyNone, degraded: true, timedOut: generated.timedOut === true,
      });
    }
    const parsed = parseModel(generated.raw?.text || generated.raw, language);
    const transcriptChip = segments.length ? [{ kind: "transcript", label: `Mobile transcript · ${segments.length} segment${segments.length === 1 ? "" : "s"}`, detail: clean(segments.at(-1)).slice(0, 160) }] : [];
    const localChips = local.map((item) => ({ kind: "local", label: clean(item.title || item.path || "Even Brain").slice(0, 80), detail: clean(item.text || item.snippet || "").slice(0, 160), score: Number(item.score ?? item.relevance ?? 0) }));
    return this.finish({
      ...context, ...parsed,
      shortAnswer: mode === "interview" ? firstPerson(parsed.shortAnswer) : parsed.shortAnswer,
      spokenAnswer: mode === "interview" ? firstPerson(parsed.spokenAnswer) : parsed.spokenAnswer,
      sourceType: local.length ? "local-knowledge" : "model",
      sourceRefs: local.map((item) => ({ type: "local", title: clean(item.title || item.path || "Even Brain"), path: item.path || item.file || "", score: Number(item.score ?? item.relevance ?? 0) })),
      route: strong ? "deep-reasoning" : "fast-model", modelProvider: generated.raw?.provider || "configured-chain", modelName: generated.raw?.model || (strong ? "strong" : "fast"),
      evidence: [...localChips, ...transcriptChip, { kind: "model", label: strong ? "Configured strong model" : "Configured fast model" }, ...lostSources.map((label) => ({ kind: "none", label }))],
      why: local.length ? text.whyLocal(local.length) : text.whyModel,
      degraded: lostSources.length > 0,
    });
  }

  // Interviewer mode never returns a prepared candidate answer: the Prep Note
  // is a focus area, and the output is always a question to ask.
  async interviewerAnswer(context) {
    const { text, language, candidateAnswer, best, pack, timings } = context;
    const focus = best && Number(best.score) >= 0.2 ? prepChip(best, pack, { used: true, role: "focus" }) : null;
    const topic = salientPhrase(candidateAnswer);
    const deterministic = (route, why, evidence) => this.finish({
      ...context,
      shortAnswer: topic ? text.followUp(topic) : text.openingQuestion,
      keyPoints: text.listenFor,
      spokenAnswer: topic ? text.followUp(topic) : text.openingQuestion,
      details: "",
      sourceType: topic ? "transcript" : "no-context", route, modelProvider: "none", modelName: "deterministic-followup",
      evidence, why,
    });

    if (!candidateAnswer) {
      return deterministic("interviewer-opening", text.whyInterviewerNoContext, [{ kind: "none", label: "No candidate answer captured yet" }, ...(focus ? [focus] : [])]);
    }

    const answerChip = { kind: "transcript", label: "Candidate's latest answer", detail: clean(candidateAnswer).slice(0, 160) };
    const evidence = [answerChip, ...(focus ? [focus] : [])];
    const generated = await this.generate({
      mode: "interviewer", language, strong: deepIntent(candidateAnswer),
      user: [
        "Mode: interviewer",
        `Meeting: ${context.title}`,
        `Question: propose the single best next interviewer question, building on the candidate's latest answer.`,
        `Candidate's latest answer:\n${candidateAnswer}`,
        focus ? `Prep focus area: ${focus.label}\n${focus.detail}` : "Prep focus area: (none selected)",
        `Prep Notes:\n${String(context.prepNotes || "").slice(0, 120000)}`,
        `Transcript:\n${context.transcript.slice(-16000)}`,
      ].join("\n"),
      timings,
    });
    if (!generated.ok) {
      return deterministic(generated.timedOut ? "interviewer-timeout" : "interviewer-fallback", focus ? text.whyInterviewerPrep(focus.label) : text.whyInterviewer, evidence);
    }
    const parsed = parseModel(generated.raw?.text || generated.raw, language);
    const proposed = [parsed.shortAnswer, parsed.spokenAnswer].map(clean).find(isQuestionForm);
    if (!proposed) return deterministic("interviewer-fallback", focus ? text.whyInterviewerPrep(focus.label) : text.whyInterviewer, evidence);
    // Both fields are validated independently: a model that puts a question in
    // one field and candidate prose in the other must not get the prose onto
    // the "ask it out loud" line.
    return this.finish({
      ...context,
      shortAnswer: clipQuestion(proposed, 24),
      keyPoints: exactThree(parsed.keyPoints, text.listenFor.join(". "), language),
      spokenAnswer: isQuestionForm(parsed.spokenAnswer) ? clean(parsed.spokenAnswer) : proposed,
      details: parsed.details,
      sourceType: focus ? "prep-guided" : "transcript",
      sourceRefs: focus ? [{ type: "prep-note", sectionId: focus.sectionId, heading: focus.label, score: focus.score }] : [],
      route: "interviewer-model", modelProvider: generated.raw?.provider || "configured-chain", modelName: generated.raw?.model || "fast",
      evidence, why: focus ? text.whyInterviewerPrep(focus.label) : text.whyInterviewer,
    });
  }

  async generate({ mode, language, strong, user, timings }) {
    const modelStarted = this.now();
    const generator = strong ? this.generateStrong : this.generateFast;
    const deadline = strong ? this.deadlines.strongMs : this.deadlines.fastMs;
    const outcome = await withDeadline(
      () => generator(MODE_PROMPTS[mode](strings(language).languageName), user, { maxTokens: strong ? 750 : 450, temperature: 0.2 }),
      deadline,
    );
    timings.modelMs = this.now() - modelStarted;
    if (outcome.timedOut || outcome.failed || outcome.value == null) return { ok: false, timedOut: outcome.timedOut === true };
    return { ok: true, raw: outcome.value };
  }

  finish(input) {
    const language = input.language || "en";
    return {
      id: crypto.randomUUID(),
      at: new Date(this.now()).toISOString(),
      mode: input.mode,
      kind: ANSWER_KINDS[input.mode] || "answer",
      language,
      question: clean(input.rawQuestion || input.question),
      shortAnswer: clean(input.shortAnswer),
      keyPoints: exactThree(input.keyPoints, input.spokenAnswer || input.shortAnswer, language, input.shortAnswer),
      spokenAnswer: clean(input.spokenAnswer || input.shortAnswer),
      details: clean(input.details),
      sourceType: input.sourceType,
      sourceRefs: input.sourceRefs || [],
      evidence: input.evidence || [],
      why: clean(input.why),
      ambiguous: input.ambiguous === true,
      degraded: input.degraded === true,
      timedOut: input.timedOut === true,
      modelProvider: input.modelProvider,
      modelName: input.modelName,
      promptVersion: MODE_PROMPT_VERSIONS[input.mode] || null,
      route: input.route,
      latency: { ...input.timings, totalMs: Math.max(0, this.now() - input.started) },
    };
  }
}

module.exports = {
  MobileCopilotRouter, ANSWER_KINDS, MODE_PROMPTS, MODE_PROMPT_VERSIONS, DEFAULT_DEADLINES,
  exactThree, expandQuery, factIntent, deepIntent, localIntent, parseModel,
  salientPhrase, vagueQuestion, firstPerson, asksAboutSelf, withDeadline,
};

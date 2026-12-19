"use strict";

// Interview Copilot — live answer hints during job interviews (Interview Mode).
//
// Runs entirely OFF the transcript fast path: the provider calls
// enqueueFinal()/notePartial() fire-and-forget after the canonical transcript
// commit, mirroring the MeetingQaEngine boundary. Any failure here is counted
// in metrics and never touches audio capture, STT, or transcript state.
//
// Pipeline per finalized segment:
//   speaker filter → question detection → classification → rolling context →
//   prep-pack retrieval (speculative from stable partials) →
//   prepared-answer fast path OR 3-tier model routing → validation → hint.
//
// See 99_Config/Docs/even-brain-interview-mode.md for the full design.

const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");
const { searchPack, loadPack, sectionById } = require("./interview_prep_pack");
const userPersona = require("./user_persona");

const QUESTION_TYPES = Object.freeze([
  "INTRODUCTION", "MOTIVATION", "COMPANY", "BEHAVIORAL", "TECHNICAL", "BA_PO",
  "SITUATIONAL", "FOLLOW_UP", "SALARY", "AVAILABILITY", "LANGUAGE",
  "QUESTIONS_FOR_INTERVIEWER", "GENERIC",
]);

// Personal/experience question types must be grounded in the prep pack; a
// generic model is never allowed to invent personal history for these.
const PERSONAL_TYPES = new Set(["INTRODUCTION", "MOTIVATION", "BEHAVIORAL", "SALARY", "AVAILABILITY", "FOLLOW_UP"]);

const DEFAULT_CONFIG = Object.freeze({
  enabled: true,
  hint_frequency: "balanced",
  answer_length: "standard",
  interview_language: "auto",
  target_role: "",
  target_company: "",
  self_speaker_id: null,
  g2: { text_width: "narrow" },
  browser: { alignment: "left", font_size: 18, max_width: "medium" },
  // Budgets set from MEASUREMENT, not from arithmetic.
  //
  // With the real prompt and maxTokens 380, three runs per provider on this
  // machine: haiku 4.7-5.1s, gemini flash-lite 4.0-4.8s, openai luna 3.9-4.4s.
  // A single generation needs roughly four and a half seconds.
  //
  // A previous attempt to "fit the ladder inside 5s" set [1900, 1500, 1100],
  // which made every tier expire before any model could answer — 100% of model
  // calls failed and the hint fell back to a bare structure template. The
  // arithmetic was tidy and the result was useless.
  //
  // So the ceiling follows reality: the first tier gets enough time to succeed
  // (which is the ~5s the candidate accepts for anything not already in the
  // prep notes), and the fallbacks are allowed to run past it, because a late
  // answer beats a template. Anything that needs to be FAST must come from the
  // prep-note path below, which uses no model at all.
  latency: { pack_search_ms: 300, tier_budget_ms: [6000, 5000, 4500], hard_timeout_ms: 16000 },
  // Lowered so a solid prep-note match takes the instant path instead of
  // paying for a model round trip. The pack is the candidate's own rehearsed
  // material, so a decent match is more useful than a fresh generation.
  prepared_answer_min_score: 0.45,
  // A displayed hint is PROTECTED for this long. Replacing the hint a candidate
  // is reading mid-sentence is worse than showing nothing: they lose their place
  // in an answer they are actively delivering. Within the window only a genuine
  // interviewer question (see addressesCandidate) may take the panel.
  hint_hold_ms: 60000,
  // ...and the window ends early once the candidate has clearly stopped talking
  // for this long, since by then there is no answer left to protect.
  answer_settled_ms: 6000,
  models: {
    primary: { provider: "anthropic", model: "claude-haiku-4-5-20251001" },
    secondary: { provider: "gemini", model: "gemini-3.1-flash-lite" },
    tertiary: { provider: "openai", model: "gpt-5.6-luna" },
  },
  frequency_profiles: {
    // Tuned to answer every distinct interviewer question rather than staying
    // quiet: an interview has few speakers and the candidate wants a hint each
    // time. Dedup + per-question cooldown still prevent repeats of the SAME
    // question.
    low: { min_confidence: 0.72, cooldown_ms: 12000, max_per_minute: 4, proactive: false, min_words: 4 },
    balanced: { min_confidence: 0.6, cooldown_ms: 6000, max_per_minute: 8, proactive: true, min_words: 3 },
    high: { min_confidence: 0.52, cooldown_ms: 4000, max_per_minute: 12, proactive: true, min_words: 3 },
  },
});

function nowIso() { return new Date().toISOString(); }
function compact(value, max = 300) {
  const text = String(value || "").replace(/\s+/g, " ").trim();
  return text.length > max ? `${text.slice(0, max - 3)}...` : text;
}
function completeSentences(value, max = 360, maximumSentences = Infinity) {
  const text = String(value || "").replace(/\s+/g, " ").trim();
  if (!text) return "";
  const sentences = text.split(/(?<=[.!?])\s+/).filter(Boolean);
  if (sentences.length === 1) return text;
  const kept = [];
  for (const sentence of sentences) {
    if (kept.length >= maximumSentences) break;
    const candidate = [...kept, sentence].join(" ");
    if (kept.length && candidate.length > max) break;
    kept.push(sentence);
  }
  return kept.join(" ") || sentences[0];
}
function normalize(value) {
  return String(value || "").normalize("NFD").replace(/[̀-ͯ]/g, "")
    .toLowerCase().replace(/[^a-z0-9\s]/g, " ").replace(/\s+/g, " ").trim();
}
function wordCount(value) { return normalize(value).split(" ").filter(Boolean).length; }
function similarity(a, b) {
  const left = new Set(normalize(a).split(" ").filter((w) => w.length > 2));
  const right = new Set(normalize(b).split(" ").filter((w) => w.length > 2));
  if (!left.size || !right.size) return 0;
  let common = 0;
  for (const token of left) if (right.has(token)) common += 1;
  return common / Math.max(left.size, right.size);
}
function languageEvidence(value, language) {
  const patterns = {
    pt: /\b(eu|meu|minha|que|não|nao|com|para|uma|um|como|porque|também|tambem|foi|sou|tenho|fiz)\b/giu,
    en: /\b(i|my|the|and|with|for|because|was|am|have|did|this|that)\b/giu,
    fr: /\b(je|mon|ma|mes|le|la|les|et|avec|pour|parce que|suis|ai|fait|ce|cette)\b/giu,
  };
  return (String(value || "").match(patterns[language]) || []).length;
}
function withTimeout(promise, ms, label = "timeout") {
  let timer;
  return Promise.race([
    promise,
    new Promise((_, reject) => { timer = setTimeout(() => reject(new Error(label)), ms); if (timer.unref) timer.unref(); }),
  ]).finally(() => clearTimeout(timer));
}

// Meta-commentary the candidate must never see: the model sometimes prefaces
// the answer by describing the question ("The interviewer is asking X — this is
// the core Y question."). It is useless mid-interview and is stripped/rejected.
const META_PATTERNS = [
  /^the interviewer\b/i,
  /^they(?:'re| are)? (?:asking|wondering|trying to)/i,
  /^this (?:is|question|one)\b[^.!?]*\bquestion\b/i,
  /^the question (?:is|here|being asked)\b/i,
  /^(?:so )?(?:what )?(?:they|the interviewer)('| i)?s? (?:really )?asking\b/i,
  /^o entrevistador\b/i,
  /^(?:essa|a) pergunta\b/i,
  /^(?:o que )?(?:ele|ela|est[ãa]o) (?:est[áa] )?perguntando\b/i,
  /^target speaking time\b/i,
  /^speaking time\b/i,
  /^spoken answer\b/i,
];

function isMetaCommentary(text) {
  return META_PATTERNS.some((re) => re.test(String(text || "").trim()));
}

function stripMetaCommentary(text) {
  let value = String(text || "").replace(/\s+/g, " ").trim();
  // Strip meta preambles like "Target speaking time: 75 to 105 seconds", "Spoken answer:", "Resposta falada:"
  value = value.replace(/^(?:target speaking time|speaking time|spoken answer|suggested response|resposta falada|resposta|short answer|key points|core answer|extended answer)\s*[:\-–—]?\s*(?:\d+[\s\w–—\-]*seconds?|segundos?)?\s*(?:spoken answer\s*[:\-–—]?)?\s*/gi, "").trim();
  value = value.replace(/^spoken answer\s*[:\-–—]\s*/gi, "").trim();
  // Peel a leading "The interviewer is asking X — " / ": " clause.
  const clause = value.match(/^[^.!?]{0,140}?\b(asking|question|wants? to know|core|perguntando|pergunta)\b[^.!?]{0,80}?\s*[-–—:]\s+/i);
  if (clause && isMetaCommentary(value)) value = value.slice(clause[0].length).trim();
  // Drop any leading whole sentences that are still meta-commentary.
  const parts = value.split(/(?<=[.!?])\s+/);
  while (parts.length > 1 && isMetaCommentary(parts[0])) parts.shift();
  return parts.join(" ").trim();
}

// ---------------------------------------------------------------------------
// Question detection — no reliance on "?" (live STT punctuation is unreliable).
// Patterns cover EN/PT/FR direct questions, requests-for-example, implicit
// requests ("walk me through", "explain"), and early-partial openers.
// ---------------------------------------------------------------------------

const QUESTION_OPENERS = /^(what|why|how|when|where|which|who|whose|can|could|would|should|shall|will|must|might|may|do|does|did|is|are|was|were|have|has|had|tell me|walk me|give me|describe|explain|talk (?:to me )?about|qual|quais|como|quando|onde|quem|por que|o que|deveria|devemos|voce pode|você pode|me fal[ae]|me cont[ae]|me d[êe]|descreva|explique|pourquoi|comment|quand|quel|quelle|qui|devrait|devons|est-ce que|pouvez-vous|parlez-moi|expliquez|décrivez|donnez-moi)\b/i;

const QUESTION_ANYWHERE = [
  /[?？]\s*$/,
  /\b(tell (?:me|us) (?:about|how|what|why|the|more)|walk (?:me|us) through|give (?:me|us) an example|can you (?:describe|explain|give|tell|share)|what (?:is|are|was|were) your|how (?:do|did|would) you|why (?:do|did|would) you|what would you do)\b/i,
  /\b(me (?:fale|conte|de|dê|diga) (?:sobre|um exemplo)|pode (?:me )?(?:falar|contar|explicar|dar um exemplo)|como (?:voce|você) (?:faz|faria|fez|lida)|por que (?:voce|você)|qual (?:é|e|foi|seria) (?:a sua|sua|o seu|seu))\b/i,
  /\b(parlez-(?:moi|nous) de|pouvez-vous (?:décrire|expliquer|donner|me parler)|donnez-(?:moi|nous) un exemple|comment (?:faites|feriez|gérez)-vous|pourquoi (?:avez|voulez|souhaitez)-vous)\b/i,
];

// Early-detection openers usable on stable partials (speculative retrieval
// only — nothing is displayed from a partial).
const EARLY_OPENERS = /^(can you tell|tell me about|how would you|how do you|what is your experience|give me an example|why do you|walk me through|me fale sobre|pode me contar|como voce|como você|qual (?:é|e) sua|por que voce|por que você|pouvez-vous me parler|parlez-moi de|comment g[ée]rez)/i;

// An interviewer very often does NOT ask a question. They describe a problem
// and wait — "Long user conversations are becoming expensive and hard to
// manage." is a prompt to answer, not small talk, and it scored 0.00 before.
// These carry a lower base confidence than a real interrogative because the
// same shapes appear in ordinary narration; the interview profile's threshold
// decides whether that is enough.
const SCENARIO_PROMPTS = [
  // "X is/are becoming expensive / hard to manage / a problem"
  /\b(is|are|was|were|has|have|keeps?|keep)\s+(?:\w+\s+){0,3}?(becoming|getting|turning)\b/i,
  /\b(too (?:expensive|slow|long|complex|costly|difficult|hard|big)|expensive and|hard to (?:manage|scale|maintain|control)|difficult to (?:manage|scale|maintain)|does not scale|doesn't scale|not scaling|out of control|a real (?:problem|challenge|issue))\b/i,
  // Explicit problem framing
  /\b(we (?:have|are having|'re having|got) (?:a|an|some|this) (?:problem|issue|challenge|trouble|difficulty)|there (?:is|are) (?:a|an|some) (?:problem|issue|challenge|concern)|the (?:problem|issue|challenge|concern) (?:is|here is|we have))\b/i,
  /\b(nos temos um (?:problema|desafio)|o (?:problema|desafio) (?:e|é)|esta (?:ficando|dificil)|está (?:ficando|difícil))\b/i,
  /\b(nous avons un (?:probleme|problème|défi|defi)|le (?:probleme|problème) (?:est|c'est)|devient (?:trop|difficile))\b/i,
  // Hypotheticals anywhere in the sentence, not only at the start.
  /\b(what if|and what if|but what if|suppose (?:that|we|you)|let'?s say|imagine (?:that|if|we|you)|say that we|e se|imagine que|supondo que|et si|imaginons que|supposons que)\b/i,
  // Bare imperatives that are really requests for an answer.
  /\b(walk (?:me|us) through|talk (?:me|us) through|take (?:me|us) through|tell (?:me|us) how|show (?:me|us) how|help me understand|i'?d like to (?:hear|understand|know)|i want to (?:hear|understand|know)|curious (?:about|how|what)|gostaria de (?:saber|entender)|me ajuda a entender|j'aimerais (?:savoir|comprendre))\b/i,
  // "How would we/I ..." — the interviewer putting themselves in the scenario.
  /\bhow (?:do|would|should|might) (?:we|i|one)\b/i,
  // Spoken word order often inverts the auxiliary: "...ask is how you would
  // design the memory layer". The interrogative is embedded, so neither the
  // opener anchor nor "how would you" catches it.
  /\b(?:how|what|which|why|where|when)\s+(?:you|we|i|they)\s+(?:would|could|should|might|will|can)\b/i,
  /\bcomo (?:a gente|nos|nós) (?:faria|faz|deveria)\b/i,
  // A stakeholder demand is the classic case-question setup: "Alex wants a new
  // idea in the next sprint", "the lawyer wants more questions in intake".
  // Anchored on a determiner/quantifier so past-tense narration ("we shipped
  // the feature") cannot match.
  /\b(?:wants?|needs?|asks? for|is asking for|is pushing for|insists on|demands?)\s+(?:a|an|the|more|fewer|less|us|me|you|to|another)\b/i,
  /\b(?:quer|precisa|pede|est[aá] pedindo)\s+(?:um|uma|o|a|mais|menos|que)\b/i,
  /\b(?:veut|demande|a besoin d)\b/i,
  // Resource constraints framed as facts — "We only have two developers" is an
  // invitation to explain how you would cope, not an aside.
  /\b(?:only have|we only|there (?:is|are) only|with only|nao temos|não temos|apenas (?:temos|dois|duas)|so temos|só temos|n'avons que|seulement)\b/i,
];

// Interrogative but not an interview question. Without this the copilot burns a
// model call on "How are you doing?" at the top of every single interview and
// shows a useless hint while the candidate is still exchanging pleasantries.
const SMALL_TALK = /^(?:[^.?!]{0,40}\b)?(hello|hi|hey|good (?:morning|afternoon|evening)|how are you|how(?:'s| is) it going|how(?:'s| is) your (?:day|week)|nice to (?:meet|see) you|can you hear me|do you hear me|are you there|is my (?:audio|mic|video) (?:ok|okay|working)|testing|test test|tudo bem|como (?:voce|você) (?:esta|está)|bom dia|boa tarde|boa noite|ça va|comment allez-vous|bonjour|salut)\b/i;

// Grammatical person is the only speaker signal available here: diarization is
// off by default (it costs recognition accuracy on a single far-field mic), so
// every segment arrives with speakerId null and `isSelfSpeech` can never fire.
//
// The asymmetry is reliable in an interview. The interviewer addresses the
// candidate — "how would YOU decide" — while the candidate answers in the first
// person — "I would...", "the reason is...", "we only have two developers".
const SECOND_PERSON = /\b(you|your|yours|you'?re|you'?d|you'?ve|voce|você|voces|vocês|seu|sua|seus|suas|te|ti|vous|votre|vos)\b/gi;
// Singular first person is a STRONG candidate signal: only the person answering
// says "I would...". Plural is deliberately kept separate — "should we expand
// into another country?" is the interviewer speaking for the company, not the
// candidate answering, so "we" must not be read as self-reference.
const FIRST_PERSON_SINGULAR = /\b(i|i'?d|i'?ve|i'?m|i'?ll|my|mine|me|eu|meu|minha|meus|minhas|je|j'?ai|j'?e|mon|ma|mes)\b/gi;
const FIRST_PERSON_PLURAL = /\b(we|we'?d|we'?ve|we'?re|we'?ll|our|ours|us|nos|nós|nosso|nossa|nossos|nossas|nous|notre)\b/gi;

function personCounts(text) {
  const source = String(text || "");
  const singular = (source.match(FIRST_PERSON_SINGULAR) || []).length;
  const plural = (source.match(FIRST_PERSON_PLURAL) || []).length;
  return {
    second: (source.match(SECOND_PERSON) || []).length,
    firstSingular: singular,
    firstPlural: plural,
    first: singular + plural,
  };
}

/**
 * Is this plausibly the INTERVIEWER asking, rather than the candidate talking?
 *
 * Used only to decide whether an in-flight answer may be interrupted, never to
 * decide whether something is a question at all — a false negative here just
 * means the hint stays put a little longer, which is the safe direction.
 *
 * Two ways to qualify:
 *  - it addresses the candidate, and does so at least as much as it speaks in
 *    the first person; or
 *  - it is an explicit interrogative that the candidate is not speaking about
 *    themselves in, which covers impersonal case prompts ("And what if the
 *    lawyer wants more questions in intake?") and company-voice questions
 *    ("Should we expand into another country?"). Only SINGULAR first person
 *    disqualifies here, so a candidate's own rhetorical aside — "So how do I
 *    prioritise?" — still cannot interrupt their answer.
 */
// "Tell me about the architecture", "give me an example", "explain to me..." —
// these are the interviewer speaking, even though they contain "me". Treating
// singular first person as candidate evidence without this exception is what
// made the hold swallow genuine questions: 85 detections were dropped in one
// session, and an imperative request is one of the most common ways an
// interviewer asks for something.
const INTERVIEWER_IMPERATIVE = /\b(tell|walk|talk|take|show|explain|describe|give|help|ask)\s+(?:it\s+)?(?:to\s+)?(me|us)\b/i;

// The noise people actually open a spoken sentence with. Stripping it is what
// lets an opener anchored at ^ still match "And then when should we...".
const DISCOURSE_OPENERS = /^(?:(?:so|and|but|then|also|ok|okay|alright|now|right|well|cool|great|sure|uh+|um+|yeah|então|entao|e|mas|bom|ta|tá|depois|alors|donc|bon|ensuite|euh)[\s,.!-]+){1,4}/i;

function stripDiscourseOpeners(text) {
  return String(text || "").replace(DISCOURSE_OPENERS, "");
}

function addressesCandidate(text) {
  const source = String(text || "").trim();
  const { first, second, firstSingular } = personCounts(source);
  if (INTERVIEWER_IMPERATIVE.test(source)) return true;
  if (second > 0 && second >= first) return true;
  // An interrogative with no "I/my/me" is a question being put TO someone.
  // Plural "we" does not disqualify — "how do we decide what to build first?"
  // is the interviewer speaking for the company. The opener counts as well as
  // the question mark, because speech-to-text frequently drops final
  // punctuation on a trailing question.
  const interrogative = /[?？]\s*$/.test(source) || QUESTION_OPENERS.test(stripDiscourseOpeners(source));
  return interrogative && firstSingular === 0;
}

function detectQuestion(text) {
  const source = compact(text, 600);
  if (!source || wordCount(source) < 3) return { isQuestion: false, confidence: 0 };
  // Pleasantries are interrogative but carry no question to answer.
  if (SMALL_TALK.test(source) && wordCount(source) < 25) return { isQuestion: false, confidence: 0, text: source, smallTalk: true };
  let confidence = 0;
  if (/[?？]\s*$/.test(source)) confidence = Math.max(confidence, 0.88);
  // Strip the discourse markers people actually start sentences with, so
  // "So tell me the difference..." still matches an opener anchored at ^.
  if (QUESTION_OPENERS.test(stripDiscourseOpeners(source))) confidence = Math.max(confidence, 0.74);
  for (const re of QUESTION_ANYWHERE) if (re.test(source)) confidence = Math.max(confidence, 0.8);
  // Scenario prompts sit just above the balanced threshold on their own, so a
  // described problem gets answered while plain narration still does not.
  for (const re of SCENARIO_PROMPTS) if (re.test(source)) confidence = Math.max(confidence, 0.66);
  // Direct address ("you/your/você/vous") strengthens interview intent.
  if (confidence > 0 && /\b(you|your|voce|você|seu|sua|vous|votre)\b/i.test(source)) confidence = Math.min(1, confidence + 0.08);
  return { isQuestion: confidence >= 0.6, confidence, text: source };
}

const TYPE_PATTERNS = [
  { type: "QUESTIONS_FOR_INTERVIEWER", re: /\b(questions? for (?:us|me)|any questions?|do you have (?:any )?questions?|perguntas? para (?:nos|a gente|mim)|alguma pergunta|des questions? (?:pour nous|à nous poser)|avez-vous des questions)\b/i },
  { type: "INTRODUCTION", re: /\b(about yourself|introduce yourself|your background|who you are|sobre (?:voce|você) mesm|se apresent|fale sobre (?:voce|você)|parlez-moi de vous|présentez-vous|votre parcours)\b/i },
  { type: "SALARY", re: /\b(salary|compensation|pay|rate|expectations? (?:on|for) (?:pay|salary)|salario|salário|pretensao|pretensão|remuneracao|remuneração|salaire|rémunération|prétentions)\b/i },
  { type: "AVAILABILITY", re: /\b(when (?:can|could) you start|notice period|availab|start date|quando (?:voce|você) pode começar|disponibilidade|aviso previo|aviso prévio|disponibilité|préavis|quand pouvez-vous commencer)\b/i },
  { type: "LANGUAGE", re: /\b(answer in (?:french|english|portuguese)|switch to (?:french|english)|responder em (?:frances|francês|ingles|inglês)|en français|répondre en)\b/i },
  { type: "MOTIVATION", re: /\b(why (?:do you want|this role|this position|are you interested|are you applying)|what motivates|por que (?:essa vaga|este cargo|voce quer|você quer|se interessou)|o que (?:te|o) motiva|pourquoi (?:ce poste|ce rôle|voulez-vous)|qu'est-ce qui vous motive)\b/i },
  { type: "COMPANY", re: /\b(why (?:us|our company|this company)|know about (?:us|our company)|por que (?:nossa empresa|a empresa)|o que sabe sobre a empresa|pourquoi (?:notre entreprise|nous)|que savez-vous de)\b/i },
  { type: "BEHAVIORAL", re: /\b(tell (?:me|us) about a time|give (?:me|us) an example of|describe a (?:situation|time|conflict)|difficult (?:stakeholder|situation|colleague)|conte (?:sobre|uma vez)|me de um exemplo de|me dê um exemplo de|descreva uma situacao|descreva uma situação|stakeholder dificil|stakeholder difícil|racontez-moi une fois|donnez-moi un exemple de|décrivez une situation)\b/i },
  { type: "SITUATIONAL", re: /\b(what would you do (?:if|when)|how would you (?:handle|deal|approach)|imagine (?:that|you)|o que (?:voce|você) faria se|como (?:voce|você) lidaria|que feriez-vous si|comment géreriez-vous)\b/i },
  // Product/BA vocabulary, including the sprint and roadmap language an
  // interviewer uses constantly. "sprint" was missing entirely, so "how would
  // you define the goal of a sprint?" fell through to GENERIC.
  // NOTE on the `\w*` suffixes: every alternative in these groups is bounded by
  // the trailing `\b`, so a truncated stem like `prioriti[sz]` can never match
  // "prioritise" — the boundary fails mid-word. The stems below are explicitly
  // open-ended instead.
  { type: "BA_PO", re: /\b(backlog|requirements?|user stor(?:y|ies)|acceptance criteria|stakeholders?|prioriti[sz]\w*|product owner|business analyst|scrum|kanban|sprints?|roadmap|epics?|refinement|grooming|discovery|delivery|estimat\w*|capacity|velocity|what to build|build first|requisitos?|criterios de aceite|critérios de aceite|historias de usuario|histórias de usuário|prioriza\w*|exigences|critères d'acceptation)\b/i },
  // AI/architecture vocabulary. These are the topics this candidate's prep
  // notes are built around, and every one of them landed in GENERIC before,
  // which weakens both retrieval and the prompt.
  { type: "TECHNICAL", re: /\b(what is (?:an?|the)|difference between|how does .{3,40} work|explain (?:what|how)|api|sql|architecture|design(?:ing)? a system|rag|retrieval|context window|long context|embedding\w*|vector|chunk\w*|fine[- ]?tun\w*|hallucinat\w*|prompt engineering|token cost|latency|model routing|knowledge graph|orchestration|memory|case state|eval\w*|guardrail\w*|o que (?:e|é) (?:um|uma)|diferenca entre|diferença entre|como funciona|explique (?:o que|como)|qu'est-ce qu(?:'un|e)|différence entre|comment fonctionne)\b/i },
  { type: "FOLLOW_UP", re: /^(and |e |et |so |então |entao |alors )?\s*(what happened (?:next|after|then)|(?:and )?then what|how did (?:it|that) (?:end|go|turn out)|what was the (?:result|outcome)|o que aconteceu (?:depois|então|entao)|e depois|qual foi o resultado|como terminou|et (?:ensuite|après)|qu'est-il arrivé ensuite|quel a été le résultat)\b/i },
];

function classifyQuestion(text, previousTopic = "") {
  const source = String(text || "");
  for (const { type, re } of TYPE_PATTERNS) if (re.test(source)) return type;
  // Very short trailing questions lean on context — treat as follow-up when a
  // previous topic exists.
  if (wordCount(source) <= 5 && previousTopic) return "FOLLOW_UP";
  return "GENERIC";
}

// ---------------------------------------------------------------------------
// Deterministic templates (degraded / structure-only / no-LLM paths)
// ---------------------------------------------------------------------------

const STRUCTURE_TEMPLATES = {
  BEHAVIORAL: { pt: ["Contexto breve", "Sua responsabilidade", "O que você fez", "Resultado"], en: ["Brief context", "Your responsibility", "What you did", "Result"], fr: ["Contexte bref", "Votre responsabilité", "Ce que vous avez fait", "Résultat"] },
  GENERIC: { pt: ["Definição em 1 frase", "Como você usa na prática", "Exemplo do seu contexto"], en: ["One-sentence definition", "How you use it in practice", "Example from your context"], fr: ["Définition en 1 phrase", "Usage en pratique", "Exemple de votre contexte"] },
};

// Not every question wants a decision.
//
// The prep notes open with "How to answer every technical case" — decision
// first, reasoning, metric + guardrail — and that is right for a case. Forcing
// it onto "what are the weaknesses of RAG?" produces a rehearsed-sounding
// non-answer: there is no decision to make, and inventing a metric for a
// definition is worse than just answering well.
const ANSWER_SHAPES = {
  // A judgement call: prioritisation, trade-offs, "what would you do".
  DECISION: new Set(["BA_PO", "SITUATIONAL"]),
  // Knowledge: definitions, comparisons, weaknesses, "when would you use X".
  KNOWLEDGE: new Set(["TECHNICAL", "COMPANY"]),
  // Lived experience: must come from the prep notes, never invented.
  EXPERIENCE: new Set(["BEHAVIORAL", "INTRODUCTION", "MOTIVATION", "FOLLOW_UP"]),
  // Short and factual — a structure here is just padding.
  DIRECT: new Set(["SALARY", "AVAILABILITY", "LANGUAGE"]),
};

function answerShapeFor(type) {
  for (const [shape, types] of Object.entries(ANSWER_SHAPES)) if (types.has(type)) return shape;
  return "ADAPTIVE";
}

const SHAPE_RULES = {
  DECISION:
    "ANSWER SHAPE — DECISION. This question asks for a judgement call, so mirror the pattern the candidate rehearsed:\n"
    + "1. DECISION FIRST. Open with the call, not with context: \"My initial decision would be to...\" (pt: \"Minha decisão inicial seria...\"; fr: \"Ma décision initiale serait de...\").\n"
    + "2. REASONING AND APPROACH. \"The reason is...\", then the steps when the question deserves them.\n"
    + "3. METRIC + GUARDRAIL. \"The primary metric would be...\" and \"The main guardrail would be...\". The metric must be an OUTCOME (conversion, recall, resolution, failure rate), never \"features shipped\".\n"
    + "If information is missing, do NOT stall — commit anyway: \"I would want to confirm a couple of things before a final commitment, but based on what we know, my initial direction would be...\".\n"
    + "keyPoints = decision / reasoning / metric + guardrail.",
  KNOWLEDGE:
    "ANSWER SHAPE — KNOWLEDGE. This asks what something is, how it differs, or when to use it. There is NO decision to make, so do NOT open with \"my initial decision would be\" and do NOT invent a metric or a guardrail.\n"
    + "1. ANSWER THE QUESTION DIRECTLY in the first sentence — the definition, the difference, or the weakness itself.\n"
    + "2. THE TRADE-OFF or the condition that decides it: when each option applies, what it costs, what it risks.\n"
    + "3. A CONCRETE ANCHOR — where the candidate has seen it, from prepNotes when available.\n"
    + "It is fine and senior to end with a considered position (\"so I would lean towards a hybrid\"), but only after the explanation.\n"
    + "keyPoints = the core distinction / the trade-off / the practical anchor.",
  EXPERIENCE:
    "ANSWER SHAPE — EXPERIENCE. This asks about the candidate personally.\n"
    + "1. BRIEF CONTEXT — one sentence of situation.\n"
    + "2. WHAT THEY DID — their own actions, first person.\n"
    + "3. RESULT — what changed, with a number when prepNotes has one.\n"
    + "Use ONLY what prepNotes contains. Never invent an employer, a project, a metric or a result.\n"
    + "keyPoints = context / what you did / result.",
  DIRECT:
    "ANSWER SHAPE — DIRECT. Answer plainly in one or two sentences. No framework, no metric, no guardrail — a structure here sounds evasive.\n"
    + "keyPoints = the answer / one qualifier / one next step.",
  ADAPTIVE:
    "ANSWER SHAPE — ADAPTIVE. Judge the question before choosing a shape.\n"
    + "If it asks for a judgement call or what to do: decision first, then reasoning, then metric + guardrail.\n"
    + "If it asks what something is, how two things differ, or its weaknesses: answer it directly first, then the trade-off, then a concrete anchor — and do NOT force a decision, metric or guardrail onto it.\n"
    + "If it asks about the candidate's own experience: context, what they did, result, strictly from prepNotes.\n"
    + "Never open with a caveat. Sounding senior means answering first and qualifying second.",
};

function answerShapeRules(type) {
  return SHAPE_RULES[answerShapeFor(type)] || SHAPE_RULES.ADAPTIVE;
}

function structureOnlyHint(type, language) {
  const lang = ["pt", "en", "fr"].includes(language) ? language : "en";
  const template = STRUCTURE_TEMPLATES[type === "BEHAVIORAL" || type === "FOLLOW_UP" ? "BEHAVIORAL" : "GENERIC"][lang];
  const note = { pt: "Sem exemplo pessoal nas Prep Notes.", en: "No matching personal example in Prep Notes.", fr: "Aucun exemple personnel dans les Prep Notes." }[lang];
  return { shortAnswer: "", keyPoints: template, note, sourceType: "structure_only", confidenceLabel: "low" };
}

// ---------------------------------------------------------------------------

function hintId(question) {
  return `iv-${crypto.createHash("sha1").update(`${question}|${Date.now()}`).digest("hex").slice(0, 10)}`;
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

function deepMerge(base, patch) {
  const out = { ...base };
  for (const [key, value] of Object.entries(patch || {})) {
    out[key] = value && typeof value === "object" && !Array.isArray(value) && base[key] && typeof base[key] === "object"
      ? deepMerge(base[key], value)
      : value;
  }
  return out;
}

function loadConfig(root) {
  return deepMerge(DEFAULT_CONFIG, readJson(path.join(root, "99_Config", "interview-copilot.json"), {}));
}

class InterviewCopilot {
  // deps: { generateText(system,user,options)→Promise<string|null>, root, onHint(hint, sessionId), isSessionCurrent(id) }
  constructor(deps = {}) {
    this.root = deps.root || require("./runtime_paths").vaultRoot();
    this.generateText = deps.generateText || (async () => null);
    this.onHint = deps.onHint || (() => {});
    this.isSessionCurrent = deps.isSessionCurrent || (() => true);
    this.config = deepMerge(loadConfig(this.root), deps.config || {});
    this.stateFile = deps.stateFile || path.join(this.root, "99_Config", "interview-copilot-state.json");
    this.pack = null;
    this.reset();
    const persisted = readJson(this.stateFile, { hints: [], metrics: {} });
    this.hints = Array.isArray(persisted.hints) ? persisted.hints.slice(0, 100) : [];
    this.metrics = {
      segmentsReceived: 0, partialsSeen: 0, earlyDetections: 0, questionsDetected: 0,
      selfSpeechIgnored: 0, duplicatesSuppressed: 0, belowThreshold: 0, rateLimited: 0,
      // heldDuringAnswer: detections dropped because the candidate was still
      // answering. holdInterrupted: genuine interviewer questions that were
      // allowed through the hold anyway.
      heldDuringAnswer: 0, holdInterrupted: 0,
      packSearches: 0, preparedFastPath: 0, structureOnly: 0,
      modelCalls: 0, modelFallbacks: 0, modelErrors: 0, validationRejections: 0,
      hintsShown: 0, useful: 0, notUseful: 0,
      ...(persisted.metrics || {}),
    };
  }

  reset() {
    this.sessionId = null;
    this.segments = [];
    this.lastQuestion = null;
    this.lastMyAnswerText = "";
    this.currentTopic = "";
    this.emittedAt = [];
    this.generation = 0;
    this.speculative = null; // { queryText, result, at }
    this.askedByInterviewer = [];
    // Hint-hold state. `heldUntil` protects the displayed hint while the
    // candidate answers; `lastSpeechAt` is how we notice they have stopped.
    this.heldUntil = 0;
    this.lastSpeechAt = 0;
  }

  loadPackFromDisk() {
    // Prep Notes are rebuilt by the existing save/attachment route. Loading
    // the resulting pack here avoids a second, hardcoded notes architecture.
    const diskPack = loadPack(this.root);
    if (diskPack) this.pack = diskPack;
    return this.pack;
  }
  setPack(pack) { this.pack = pack; }

  /**
   * Is a displayed hint currently protected from replacement?
   *
   * True while inside the hold window AND the candidate still appears to be
   * talking. Silence for `answer_settled_ms` releases it early: the answer is
   * over, so the next question — however it is phrased — should come through.
   */
  isHoldingHint(now = Date.now()) {
    if (!this.heldUntil || now >= this.heldUntil) return false;
    const settledMs = Number(this.config.answer_settled_ms) || 0;
    if (settledMs > 0 && this.lastSpeechAt && now - this.lastSpeechAt >= settledMs) return false;
    return true;
  }

  profile() {
    const key = ["low", "balanced", "high"].includes(this.config.hint_frequency) ? this.config.hint_frequency : "balanced";
    return this.config.frequency_profiles[key];
  }

  interviewLanguage(detected) {
    const configured = this.config.interview_language;
    if (["pt", "en", "fr"].includes(configured)) return configured;
    return ["pt", "en", "fr"].includes(detected) ? detected : "en";
  }

  isSelfSpeech(speakerId) {
    const self = this.config.self_speaker_id;
    return self != null && speakerId != null && String(speakerId) === String(self);
  }

  // Stable-partial hook: speculative pack retrieval only — never displays.
  notePartial(text, meta = {}) {
    try {
      this.metrics.partialsSeen += 1;
      const source = compact(text, 300);
      if (!this.pack || this.isSelfSpeech(meta.speakerId)) return;
      if (!EARLY_OPENERS.test(source) || wordCount(source) < 4) return;
      if (this.speculative && similarity(this.speculative.queryText, source) > 0.6) return;
      this.metrics.earlyDetections += 1;
      const result = searchPack(this.pack, source, { limit: 4, contextTopic: this.currentTopic });
      this.speculative = { queryText: source, result, at: Date.now() };
    } catch { /* speculative path must never throw */ }
  }

  enqueueFinal(text, sessionId, meta = {}) {
    const startedAt = Date.now();
    if (!this.config.enabled || !text) return { queued: false };
    this.metrics.segmentsReceived += 1;
    if (this.sessionId !== sessionId) { this.reset(); this.sessionId = sessionId; }
    const segment = { text: compact(text, 900), speakerId: meta.speakerId ?? null, language: meta.language || null, at: startedAt };
    this.segments.push(segment);
    this.segments = this.segments.filter((item) => startedAt - item.at <= 90000).slice(-120);

    // Any speech at all means someone is still talking, which is what keeps the
    // hold window alive. Recorded before the self-speech branch so it counts
    // whether or not diarization is available.
    this.lastSpeechAt = startedAt;

    if (this.isSelfSpeech(segment.speakerId)) {
      this.lastMyAnswerText = compact(`${this.lastMyAnswerText} ${segment.text}`, 1200);
      this.metrics.selfSpeechIgnored += 1;
      return { queued: false, reason: "self_speech" };
    }

    setImmediate(() => this.process(segment, sessionId).catch((error) => {
      this.metrics.modelErrors += 1;
      console.error("[Interview] background process:", error.message);
    }));
    return { queued: true, latencyMs: Date.now() - startedAt };
  }

  contextWindow(ms, now = Date.now()) {
    return this.segments.filter((item) => now - item.at <= ms).map((item) => item.text).join(" ");
  }

  rollingContext() {
    return {
      last15s: compact(this.contextWindow(15000), 400),
      last30s: compact(this.contextWindow(30000), 700),
      last90s: compact(this.contextWindow(90000), 1400),
      previousQuestion: this.lastQuestion ? this.lastQuestion.questionText : "",
      myPreviousAnswer: compact(this.lastMyAnswerText, 500),
      currentTopic: this.currentTopic,
    };
  }

  async process(segment, sessionId) {
    const timings = { receivedAt: segment.at };
    const detection = detectQuestion(segment.text);
    timings.detectionMs = Date.now() - segment.at;
    if (!detection.isQuestion) return null;
    this.metrics.questionsDetected += 1;

    const prof = this.profile();
    if (detection.confidence < prof.min_confidence || wordCount(segment.text) < prof.min_words) {
      this.metrics.belowThreshold += 1;
      return null;
    }
    // Dedupe against recent questions (same question re-transcribed, echoes).
    const now = Date.now();
    const recent = this.hints.filter((hint) => now - new Date(hint.detectedAt).getTime() < prof.cooldown_ms * 4);
    if (recent.some((hint) => similarity(hint.questionText, detection.text) >= 0.72)) {
      this.metrics.duplicatesSuppressed += 1;
      return null;
    }

    // HOLD: protect the hint the candidate is currently reading.
    //
    // Without this, the candidate's own answer replaces it — measured on their
    // real prep material, 6 of 12 typical answer sentences trip detection
    // ("the problem is...", "with only two developers...", "what I learned
    // is..."), and every one of those swapped the panel mid-sentence. Bailing
    // out here also means no retrieval and no model call are spent on it.
    //
    // The window ends early once the candidate has been silent for
    // `answer_settled_ms`, because then there is no answer left to protect.
    if (this.isHoldingHint(now)) {
      if (!addressesCandidate(detection.text)) {
        this.metrics.heldDuringAnswer += 1;
        return null;
      }
      this.metrics.holdInterrupted += 1;
    }
    this.emittedAt = this.emittedAt.filter((at) => now - at < 60000);
    if (this.emittedAt.length >= prof.max_per_minute) { this.metrics.rateLimited += 1; return null; }

    const context = this.rollingContext();
    const type = classifyQuestion(detection.text, context.previousQuestion || context.currentTopic);
    timings.classifiedMs = Date.now() - segment.at;
    const language = this.interviewLanguage(segment.language);
    const generation = ++this.generation;

    // Retrieval: reuse a fresh speculative result when it matches, else search now.
    this.metrics.packSearches += 1;
    let retrieval = { matches: [], latencyMs: 0 };
    if (this.pack) {
      const searchQuery = type === "FOLLOW_UP"
        ? `${context.previousQuestion} ${context.currentTopic} ${detection.text}`
        : detection.text;
      const speculativeFresh = this.speculative && now - this.speculative.at < 12000
        && similarity(this.speculative.queryText, detection.text) > 0.5;
      retrieval = speculativeFresh
        ? this.speculative.result
        : searchPack(this.pack, searchQuery, { limit: 4, contextTopic: context.currentTopic });
    }
    timings.retrievalMs = retrieval.latencyMs;

    const hint = {
      id: hintId(detection.text), sessionId, questionText: detection.text, questionType: type,
      questionStatus: "confirmed", detectedAt: nowIso(), language,
      currentTopic: this.currentTopic, confidence: detection.confidence,
      prepNoteSources: retrieval.matches.map((match) => ({ type: match.type, sectionId: match.sectionId, score: Number(match.score?.toFixed(3)) })),
      answerStatus: "pending", shortAnswer: "", standardAnswer: "", keyPoints: [], starStructure: null,
      sourceType: "pending", modelProvider: null, modelName: null, fallbackUsed: false,
      latencyMs: timings, feedback: null,
    };

    const built = await this.buildAnswer(hint, retrieval, context, language);
    if (generation !== this.generation || !this.isSessionCurrent(sessionId)) return null; // question superseded
    Object.assign(hint, built);
    hint.latencyMs.totalMs = Date.now() - segment.at;
    hint.answerStatus = built.shortAnswer || built.keyPoints.length ? "ready" : "failed";
    if (hint.answerStatus === "failed") return null;

    // Track interview state.
    this.lastQuestion = hint;
    this.currentTopic = compact(`${type === "FOLLOW_UP" ? this.currentTopic + " " : ""}${detection.text}`, 200);
    this.lastMyAnswerText = "";
    // The candidate is about to start answering this one — protect it.
    this.heldUntil = Date.now() + (Number(this.config.hint_hold_ms) || 0);
    hint.heldUntil = new Date(this.heldUntil).toISOString();
    this.askedByInterviewer.push({ text: detection.text, type, at: nowIso() });
    this.emittedAt.push(Date.now());
    this.metrics.hintsShown += 1;
    this.hints.unshift(hint);
    this.hints = this.hints.slice(0, 100);
    this.persist();
    try { this.onHint(hint, sessionId); } catch (error) { console.error("[Interview] onHint:", error.message); }
    return hint;
  }

  async buildAnswer(hint, retrieval, context, language) {
    if (!this.pack) {
      this.loadPackFromDisk();
    }
    const type = hint.questionType;
    const best = retrieval.matches[0] || null;
    const packText = retrieval.matches
      .map((match) => match.answer || match.excerpt || (match.star ? `${match.star.situation} ${match.star.action} ${match.star.result}` : ""))
      .filter(Boolean).join("\n").slice(0, 2200);

    // Questions-for-interviewer: deterministic, straight from the pack.
    if (type === "QUESTIONS_FOR_INTERVIEWER" && this.pack?.questionsToAsk?.length) {
      const discussed = (question) => this.segments.some((segment) => similarity(segment.text, question) > 0.5);
      const remaining = this.pack.questionsToAsk.filter((question) => !discussed(question)).slice(0, 4);
      if (remaining.length) {
        this.metrics.preparedFastPath += 1;
        return { shortAnswer: remaining[0], standardAnswer: remaining.join("\n"), keyPoints: remaining, sourceType: "prep_notes", confidenceLabel: "high" };
      }
    }

    // Prepared-answer fast path: strong QA-pair / likely-question match → no LLM.
    if (best && (best.type === "qa_pair" || best.type === "likely_question") && best.score >= Number(this.config.prepared_answer_min_score) && best.answer) {
      this.metrics.preparedFastPath += 1;
      const sentences = best.answer.split(/(?<=[.!?])\s+/).filter(Boolean);
      return {
        shortAnswer: sentences.slice(0, 3).join(" "),
        standardAnswer: best.answer,
        // The note's own "3 key points" when it has them — those are the cues
        // the candidate rehearsed. Deriving points from the answer text is the
        // fallback, not the preference.
        keyPoints: best.keyPoints?.length ? best.keyPoints.slice(0, 4) : this.extractKeyPoints(best.answer),
        sourceType: "prep_notes", confidenceLabel: "high",
      };
    }

    // STAR fast path metadata (LLM still phrases the spoken version below when possible).
    let starStructure = null;
    if ((type === "BEHAVIORAL" || type === "SITUATIONAL") && best?.type === "star") {
      starStructure = {
        situation: best.star.situation || "", task: best.star.task || "",
        action: best.star.action || "", result: best.star.result || (language === "pt" ? "Resultado não encontrado nas Prep Notes." : language === "fr" ? "Résultat absent des Prep Notes." : "Result not found in Prep Notes."),
        resultMissing: !best.star.result,
      };
    }

    // Personal questions without pack evidence: never fabricate — structure only.
    if (PERSONAL_TYPES.has(type) && !packText) {
      this.metrics.structureOnly += 1;
      return { ...structureOnlyHint(type, language), starStructure };
    }

    // Model route (bounded per-tier budgets, deterministic pack fallback).
    const generated = await this.routeModel(hint, packText, context, language);
    if (generated) return { ...generated, starStructure: starStructure || generated.starStructure || null };

    // All models failed: degrade to best pack content or structure.
    if (packText) {
      return {
        shortAnswer: compact(packText.split("\n")[0], 260),
        standardAnswer: compact(packText, 800),
        keyPoints: this.extractKeyPoints(packText), starStructure,
        sourceType: "prep_notes_degraded", confidenceLabel: "medium",
      };
    }
    this.metrics.structureOnly += 1;
    return { ...structureOnlyHint(type, language), starStructure };
  }

  extractKeyPoints(text, max = 4) {
    const candidates = String(text || "").split(/[\n.;]+/).map((part) => compact(part, 60)).filter((part) => wordCount(part) >= 2);
    return candidates.slice(0, max);
  }

  buildPrompt(hint, packText, context, language) {
    const langName = { pt: "Brazilian Portuguese", en: "English", fr: "French" }[language] || "English";
    // The role being interviewed for comes from the interview's own settings,
    // then the user's profile. It used to default to the maintainer's
    // "Business Analyst / Product Owner", which a fresh public install then
    // assumed for every candidate.
    const role = this.config.target_role || userPersona.readProfile().role || "";
    const company = this.config.target_company || "";
    const personal = PERSONAL_TYPES.has(hint.questionType);
    const toneRule = language === "pt"
      ? "Use natural Brazilian Portuguese: direct, human and conversational."
      : language === "fr"
        ? "Use natural conversational French: direct, human and idiomatic."
        : "Use natural conversational English: direct, human and idiomatic.";
    return {
      system: `You are a silent live interview copilot for a candidate in an interview${role || company ? ` (${role || "role not specified"}${company ? ` at ${company}` : ""})` : ""}. ` +
        `Return JSON with THREE keys: "keyPoints", "shortAnswer", and "extendedAnswer".\n` +
        `STRUCTURE REQUIREMENTS:\n` +
        `- keyPoints: exactly 3 short cue phrases (2-5 words each), following the ANSWER SHAPE below.\n` +
        `- shortAnswer: THE CORE ~30-SECOND VERSION (2-3 concise, direct, natural first-person sentences in ${langName}). Start DIRECTLY with the answer — no preambles, no meta text like "Target speaking time".\n` +
        `- extendedAnswer: A COMPLEMENTARY EXTENSION (1-3 extra sentences adding metrics, deeper context, or specific examples from prepNotes IF the candidate wants to keep talking). It MUST build seamlessly on shortAnswer.\n\n` +
        // The candidate rehearses a specific spoken shape. A hint that does not
        // match it is useless under pressure: they have to translate it on the
        // fly, which is exactly what the prep notes exist to avoid.
        `${answerShapeRules(hint.questionType)}\n` +
        `CRITICAL DIRECTIVES:\n` +
        `1. PRIMARY SOURCE ("FONTE PRIMEIRA"): If \`prepNotes\` contains facts, metrics, projects, or answers related to the question, \`prepNotes\` MUST BE YOUR PRIMARY AND ABSOLUTE SOURCE OF TRUTH. Always extract and anchor shortAnswer and extendedAnswer on \`prepNotes\` FIRST.\n` +
        `2. NATURAL SPOKEN TONE: ${toneRule} Avoid stiff corporate jargon, textbook definitions, robotic structures, or artificial formalism.\n` +
        `3. NO META TEXT: NEVER write "Target speaking time", "Spoken answer:", "The interviewer is asking", or any preamble titles in your output. Output strictly the spoken text.\n` +
        `${personal
          ? "STRICT GROUNDING: question is personal. Use ONLY facts in prepNotes; NEVER invent employers, projects, metrics, or results."
          : "Generic question: answer practical, anchored in prepNotes when available, adapted to the candidate's role."}\n` +
        `Return STRICT JSON only: {"keyPoints":["beat 1","beat 2","beat 3"],"shortAnswer":"...","extendedAnswer":"..."}`,
      user: JSON.stringify({
        question: hint.questionText,
        questionType: hint.questionType,
        prepNotes: packText || "(none)",
        rollingContext: { previousQuestion: context.previousQuestion, myPreviousAnswer: context.myPreviousAnswer, last30s: context.last30s },
      }),
    };
  }

  async routeModel(hint, packText, context, language) {
    const prompt = this.buildPrompt(hint, packText, context, language);
    const tiers = [
      { name: "primary", ...this.config.models.primary },
      { name: "secondary", ...this.config.models.secondary },
      { name: "tertiary", ...this.config.models.tertiary },
    ];
    const budgets = this.config.latency.tier_budget_ms;
    const pin = {
      anthropic: { skipGlm: true, skipOpenai: true, skipGemini: true },
      openai: { skipGlm: true, skipAnthropic: true, skipGemini: true },
      gemini: { skipGlm: true, skipAnthropic: true, skipOpenai: true },
      glm: { onlyProvider: "glm" },
    };
    const overallDeadline = Date.now() + Number(this.config.latency.hard_timeout_ms || 5000);

    for (let index = 0; index < tiers.length; index += 1) {
      const tier = tiers[index];
      if (Date.now() >= overallDeadline) break;
      const budget = Math.min(Number(budgets[index] || 2200), overallDeadline - Date.now());
      const startedAt = Date.now();
      try {
        this.metrics.modelCalls += 1;
        const raw = await withTimeout(this.generateText(prompt.system, prompt.user, {
          maxTokens: this.config.answer_length === "detailed" ? 520 : (this.config.answer_length === "short" ? 260 : 380),
          temperature: 0.2,
          retries: 1,
          timeoutMs: budget,
          modelOverrides: { [tier.provider]: tier.model },
          ...(pin[tier.provider] || {}),
        }), budget, `${tier.name}_budget_exceeded`);
        const parsed = this.parseAnswer(raw);
        const validated = parsed && this.validateAnswer(parsed, hint, packText, language);
        if (validated) {
          hint.latencyMs[`model_${tier.name}Ms`] = Date.now() - startedAt;
          return {
            ...validated, sourceType: packText ? "prep_notes+model" : "generic_model",
            confidenceLabel: packText ? "high" : "medium",
            modelProvider: tier.provider, modelName: tier.model, fallbackUsed: index > 0,
          };
        }
        this.metrics.validationRejections += parsed ? 1 : 0;
        this.metrics.modelFallbacks += 1;
      } catch {
        hint.latencyMs[`model_${tier.name}Ms`] = Date.now() - startedAt;
        this.metrics.modelFallbacks += 1;
      }
    }
    this.metrics.modelErrors += 1;
    return null;
  }

  parseAnswer(raw) {
    if (!raw) return null;
    const text = String(raw).replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/i, "").trim();
    const start = text.indexOf("{"); const end = text.lastIndexOf("}");
    if (start < 0 || end <= start) return null;
    try {
      const parsed = JSON.parse(text.slice(start, end + 1));
      const rawShort = stripMetaCommentary(
        parsed.shortAnswer || parsed.spokenAnswer || parsed.standardAnswer || parsed.suggestedResponse || parsed.suggestion || "",
      );
      const rawExtended = stripMetaCommentary(parsed.extendedAnswer || "");
      const keyPoints = (Array.isArray(parsed.keyPoints) ? parsed.keyPoints : [])
        .map((point) => compact(stripMetaCommentary(point), 60)).filter(Boolean).slice(0, 5);

      const sentences = rawShort.split(/(?<=[.!?])\s+/).filter(Boolean);
      const core30s = completeSentences(rawShort, 360, 3);

      // If LLM didn't supply an extendedAnswer key, use any remaining sentences beyond
      // core30s as the complementary extension so NO content is ever truncated or lost.
      const remainingShort = sentences.length > 3 ? sentences.slice(3).join(" ") : "";
      let complement = [remainingShort, rawExtended].filter(Boolean).join(" ");
      complement = complement ? completeSentences(complement, 600, 4) : "";
      const fullAnswer = [core30s, complement].filter(Boolean).join("\n\n");

      return {
        keyPoints,
        shortAnswer: core30s,
        extendedAnswer: complement,
        standardAnswer: fullAnswer,
      };
    } catch { return null; }
  }

  // Deterministic validation — no second LLM call.
  validateAnswer(parsed, hint, packText, language) {
    if (!parsed.shortAnswer || wordCount(parsed.shortAnswer) < 3) return null;
    if (/\{|\}|"keyPoints"|spokenAnswer|shortAnswer/.test(parsed.shortAnswer)) return null; // leaked JSON
    if (isMetaCommentary(parsed.shortAnswer)) return null; // still describing the question
    // Reject only a strong wrong-language signal. Absence of stopwords is not
    // an error: names, acronyms and concise technical answers are valid.
    if (["pt", "en", "fr"].includes(language)) {
      const targetEvidence = languageEvidence(parsed.shortAnswer, language);
      const otherEvidence = ["pt", "en", "fr"]
        .filter((item) => item !== language)
        .map((item) => languageEvidence(parsed.shortAnswer, item));
      if (targetEvidence === 0 && Math.max(...otherEvidence) >= 3) return null;
    }
    // Duplicate of a recent hint answer?
    if (this.hints.slice(0, 5).some((recent) => similarity(recent.shortAnswer, parsed.shortAnswer) > 0.85)) return null;
    return parsed;
  }

  // -------------------------------------------------------------------------
  getCurrent() { return this.hints.find((hint) => hint.sessionId === this.sessionId && hint.answerStatus === "ready") || this.hints[0] || null; }
  getRecent(limit = 20) { return this.hints.slice(0, Math.max(1, Math.min(100, Number(limit) || 20))); }
  feedback(id, useful, reason = "") {
    const hint = this.hints.find((item) => item.id === id);
    if (!hint) return null;
    hint.feedback = useful ? "useful" : "not_useful";
    hint.feedbackReason = compact(reason, 200);
    hint.feedbackAt = nowIso();
    this.metrics[useful ? "useful" : "notUseful"] += 1;
    this.persist();
    return hint;
  }

  updateConfig(patch) {
    this.config = deepMerge(this.config, patch || {});
    writeJsonAtomic(path.join(this.root, "99_Config", "interview-copilot.json"), {
      ...readJson(path.join(this.root, "99_Config", "interview-copilot.json"), {}),
      ...patch,
    });
    return this.config;
  }

  getStatus() {
    return {
      ok: true,
      enabled: this.config.enabled,
      sessionId: this.sessionId,
      packReady: !!this.pack,
      packSections: this.pack?.sections?.length || 0,
      packQaPairs: this.pack?.qaPairs?.length || 0,
      packStarStories: this.pack?.starStories?.length || 0,
      hintFrequency: this.config.hint_frequency,
      answerLength: this.config.answer_length,
      g2Width: this.config.g2.text_width,
      selfSpeakerId: this.config.self_speaker_id,
      targetRole: this.config.target_role,
      targetCompany: this.config.target_company,
      interviewLanguage: this.config.interview_language,
      models: this.config.models,
      current: this.getCurrent() ? { id: this.getCurrent().id, questionType: this.getCurrent().questionType } : null,
      // Surfaced so the UI can say the hint is pinned rather than looking stuck.
      holdingHint: this.isHoldingHint(),
      holdMsRemaining: Math.max(0, this.heldUntil - Date.now()),
      metrics: { ...this.metrics },
    };
  }

  sessionSummary(sessionId = this.sessionId) {
    const hints = this.hints.filter((hint) => hint.sessionId === sessionId);
    const unprepared = hints.filter((hint) => hint.sourceType === "structure_only" || hint.sourceType === "generic_model");
    return {
      sessionId,
      questions: hints.length,
      byType: hints.reduce((acc, hint) => ({ ...acc, [hint.questionType]: (acc[hint.questionType] || 0) + 1 }), {}),
      usefulCount: hints.filter((hint) => hint.feedback === "useful").length,
      fallbacksUsed: hints.filter((hint) => hint.fallbackUsed).length,
      averageTotalMs: hints.length ? Math.round(hints.reduce((sum, hint) => sum + Number(hint.latencyMs?.totalMs || 0), 0) / hints.length) : 0,
      prepGaps: unprepared.map((hint) => ({ question: hint.questionText, type: hint.questionType })),
    };
  }

  healthCheck({ keysAvailable = {} } = {}) {
    const modelsOk = ["primary", "secondary", "tertiary"].map((tier) => ({
      tier, provider: this.config.models[tier].provider, model: this.config.models[tier].model,
      keyConfigured: !!keysAvailable[this.config.models[tier].provider],
    }));
    const anyModel = modelsOk.some((model) => model.keyConfigured);
    const packReady = !!this.pack && (this.pack.sections?.length || 0) > 0;
    return {
      status: packReady && modelsOk[0].keyConfigured ? "READY" : (packReady || anyModel ? "READY_WITH_FALLBACKS" : "NOT_READY"),
      packReady, packSections: this.pack?.sections?.length || 0,
      models: modelsOk,
      preparedAnswerFastPath: (this.pack?.qaPairs?.length || 0) + (this.pack?.likelyQuestions?.length || 0) > 0,
    };
  }

  // Full persistence is bounded (100 hints) and atomic; interview content is
  // sensitive, so this file is gitignored alongside the other runtime state.
  persist() {
    try { writeJsonAtomic(this.stateFile, { generatedAt: nowIso(), hints: this.hints.slice(0, 100), metrics: this.metrics }); }
    catch (error) { console.error("[Interview] state persistence:", error.message); }
  }
}

InterviewCopilot.detectQuestion = detectQuestion;
InterviewCopilot.classifyQuestion = classifyQuestion;
InterviewCopilot.addressesCandidate = addressesCandidate;
InterviewCopilot.answerShapeFor = answerShapeFor;
InterviewCopilot.answerShapeRules = answerShapeRules;
InterviewCopilot.personCounts = personCounts;
InterviewCopilot.QUESTION_TYPES = QUESTION_TYPES;
InterviewCopilot.PERSONAL_TYPES = PERSONAL_TYPES;
InterviewCopilot.DEFAULT_CONFIG = DEFAULT_CONFIG;
InterviewCopilot.EARLY_OPENERS = EARLY_OPENERS;

module.exports = InterviewCopilot;

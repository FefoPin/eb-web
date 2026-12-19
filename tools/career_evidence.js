"use strict";

// Career evidence for Live Product Case: "tell me about a time…" → the prepared
// story that fits, or an honest "nothing fits".
//
// The source is one small, hand-curated pack (JSON), never a career archive:
//   stories  short, interview-ready, each with its evidence level and limits
//   claims   figures that may come up ("your CV says…") with the wording that is
//            safe to say; an unresolved figure can never appear in a story
//
// Matching is rules only. No model is called and the pack never leaves the
// machine: the model prompt is built from the case, and career turns are left
// out of it (see live_product_case.js).
//
// The pack lives in the vault's 99_Config as JSON, which the vault indexer
// (Markdown only) does not read. Start from config/career-evidence.example.json.

const fs = require("fs");

const EVIDENCE = Object.freeze({
  verified: "Backed by a record",
  self_reported: "Your own account, no record attached",
  proposal: "Proposed or evaluated only: do not say it shipped",
});

// Never a story, whatever the pack says: job-hunting tools are not evidence for
// a product interview.
const EXCLUDED = /\b(job (search|opportunity|hunt\w*|radar|scout)|opportunity radar)\b/i;

// What a question is about. Stories list the topics they answer, best first.
const TOPICS = Object.freeze({
  intro: /\b(about yourself|introduce yourself|your (background|career|journey|cv|resume|résumé)\b(?!\s+(says?|mentions?|claims?)))/i,
  failure: /\b(fail\w*|mistakes?|went wrong|go wrong|(didn'?t|did not) (go|work)\b|regret\w*|do differently|low point|setback|(assumption|you) (was|were|turned out( to be)?) wrong|wrong assumption)\b/i,
  say_no: /\b(say(ing)? no|said no|turn(ed)? down|push(ed|ing)? back|refus\w*|reject\w* (a|the) request)\b/i,
  conflict: /\b(conflicts?|disagree\w*|difficult (stakeholder|person|colleague|client|customer)|resist\w*|convinc\w*|persuad\w*|stakeholders?)\b/i,
  prioritisation: /\b(prioriti[sz]\w*|trade[- ]?offs?|(hard|tough|difficult)(est)? (choice|decision|call)|competing (needs|requests|priorities))\b/i,
  strategy: /\b(strateg\w*|vision|long[- ]term|platform (thinking|decision)|build (vs|versus|or) buy)\b/i,
  zero_to_one: /\b(zero[- ]to[- ]one|0[- ]to[- ]1|from scratch|new product|launch\w*|proud\w*|(product|something|feature) (that )?you('ve| have)? (built|created|shipped|launched))\b/i,
  discovery: /\b(discover\w*|user research|real problem|understood? the problem|ambigu\w*|uncertain\w*|incomplete information|unclear)\b/i,
  customer_feedback: /\b(feedback|customer (need|voice|insight|visit|contact)s?|changed? (the|your) roadmap|work\w* (directly )?with (customers|clients|users))\b/i,
  mvp: /\b(mvp|minimum viable|smallest|scop(e|ed|ing)|first version|simplif\w*)\b/i,
  metrics: /\b(metrics?|kpis?|measur\w*|data[- ]driven|experiment\w*|a\/b|hypothes[ie]s)\b/i,
  risk_rollout: /\b(risk\w*|roll[- ]?outs?|safe(ly)?|migrat\w*|shadow|incident|high[- ]stakes)\b/i,
  regulated: /\b(regulat\w*|complian\w*|legal|audit\w*|privacy|pci|gdpr)\b/i,
  technical: /\b(technical\w*|apis?|architecture|integrat\w*|data (model|contract))\b/i,
  leadership: /\b(leadership|\bled\b|lead(ing)? (a|the|without)|without (formal )?authority|influenc\w*|cross[- ]functional|align\w*)\b/i,
  ai_product: /\b(ai|llms?|machine learning|rag|generative|agents?|automat\w*)\b/i,
  international: /\b(international|countries|country|markets?|locali[sz]\w*|regional|cultur\w*)\b/i,
  small_company: /\b(start[- ]?ups?|small (company|team)|hands[- ]on|wear\w* many hats|scrappy)\b/i,
  adoption: /\b(adopt\w*|change management|train(ed|ing)? users|onboard\w*|habits?)\b/i,
});

const STORY_NOUN = "(time|situation|example|occasion|moment|project|product|feature|decision|failure|mistake|conflict|disagreement|challenge|achievement|launch|stakeholder|experience)";
// "What would you…" is a case question, however it starts.
const HYPOTHETICAL_YOU = /\b(you would|would you|you'd|you could|you might|you should|should we|would we|we would)\b/i;

// Unmistakable: safe even in practice, where the learner asks the questions.
const STRONG = [
  /\b(tell|walk|talk|take) (me|us) (about|through) (a|an|one|any|the|your)\b[^.?!]{0,60}\btime\b[^.?!]*\byou/i,
  new RegExp(`\\b(describe|share|give (me|us)|tell (me|us) about|talk about|think of)\\s+(a|an|one|any|your|the)\\b[^.?!]{0,40}\\b${STORY_NOUN}\\b[^.?!]{0,40}\\b(you|your|you're|you've)\\b`, "i"),
  /\b(tell (me|us) about yourself|introduce yourself|walk (me|us) through your (background|career|cv|resume|résumé|experience))\b/i,
  /\btell (me|us) about your (biggest|greatest|proudest|worst|last|most|background|career|experience)\b/i,
];
// Career questions from an interviewer that a learner could also ask of a case.
const LOOSE = [
  /\b(in|from) your (own )?(experience|career|current role|last role|previous role|work at)\b/i,
  /\bhave you (ever|built|worked|led|managed|launched|shipped|dealt|handled|had to|used ai|done)\b/i,
  /\bwhat('s| is| was| are| were)? your (own )?(biggest|greatest|proudest|hardest|toughest|worst|most \w+)\b/i,
  /\bwhat('s| is| was| are| were)? the (biggest|greatest|proudest|hardest|toughest|worst|most \w+)\b[^.?!]{0,50}\byou('ve| have| ever| made| faced| had| did)\b/i,
  /\b(are you|you're|you are) (most )?proud\b/i,
  /\bwhat (ai |software |digital )?(products?|projects?|tools?) (have|did) you\b/i,
  /\bwhy did you (move|leave|change|switch|become|go into)\b/i,
];

// Asking about a figure the candidate is supposed to have written or said.
const CLAIM_CONTEXT = /\b(your (cv|resume|résumé|profile|linkedin|work|role|experience|project|application)|on (the|your) (cv|resume|résumé)|you('ve| have)? (mention|wrote|write|written|said|say|claim|achiev|improv|increas|reduc|deliver|cut)\w*)\b/i;

// Follow-ups to the story already on screen. Past tense only: "how do you know
// the pilot caused it" belongs to the case.
const FOLLOW_UPS = [
  ["role", /\b(what (was|were) your (own |exact |specific )?(role|part|contribution|responsibilit\w+)|what did you (personally|actually|specifically) do|your (own|personal) contribution)\b/i],
  ["measure", /\b(what (was|were) the (results?|outcomes?|impact|numbers)|how did you (measure|know|track)|what (impact|difference|result) did)\b/i],
  ["learning", /\b(what did you learn|what would you (do|have done) differently|in hindsight|looking back|lessons?)\b/i],
  ["decision", /\b(why did you (choose|decide|pick|go with|do)|how did you (decide|choose|prioriti[sz]e)|what (alternatives|options) did you|what was the trade[- ]?off)\b/i],
];
// "Why?" on its own asks for more of the story, not for the case.
const BARE_FOLLOW_UP = /^\W*((and|so|ok(ay)?|but|right)[\s,]+)?(why( (was|is) that)?|how so|then what|and then|then|what happened( next| then| after( that)?)?|what else|go on|like what|such as|for example|really|tell me more|(can|could) you (elaborate|expand|say more|tell me more|give (me )?more detail)( (on|about) (that|it))?)\W*$/i;
// The candidate telling a story nobody was heard asking for.
const OWN_PAST_WORK = /\b((in|at|from|on) my (previous|last|former|old|current|first) (role|job|company|team|position|employer|project)|when i (worked|was working|was) (at|for|in|on|with)|in my (own )?(experience|career)|back (at|when i))\b/i;
const BACK_TO_CASE = /\b(back to (the|our) (case|problem|exercise)|returning to the (case|problem)|let'?s (go back|get back|return|continue with the case|move on))\b/i;

const FIELDS = ["cue", "situation", "role", "decision", "learning", "result", "measure"];
const norm = (text) => String(text || "").toLowerCase().replace(/\bper ?cent\b/g, "%").replace(/\s+%/g, "%").replace(/\s+/g, " ").trim();
const escapeRe = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
// Whole words; figures keep their decimals ("3.1%" is not inside "13.1%").
function hasPhrase(text, phrase) {
  const value = norm(phrase);
  return Boolean(value) && new RegExp(`(^|[^a-z0-9.])${escapeRe(value)}(?![a-z0-9]|\\.\\d)`, "i").test(norm(text));
}

function isCareerQuestion(text, { strict = false } = {}) {
  const value = String(text || "");
  const strong = STRONG.some((p) => p.test(value));
  if (strong) return /\btime\b/i.test(value) || !HYPOTHETICAL_YOU.test(value);
  if (strict || HYPOTHETICAL_YOU.test(value)) return false;
  return LOOSE.some((p) => p.test(value));
}

function followUpField(text) {
  const value = String(text || "");
  const hit = FOLLOW_UPS.find(([, p]) => p.test(value));
  if (hit) return hit[0];
  if (!BARE_FOLLOW_UP.test(value)) return null;
  return /\bwhy\b/i.test(value) ? "decision" : "situation";
}
const isOwnPastWork = (text) => OWN_PAST_WORK.test(String(text || ""));
const isBackToCase = (text) => BACK_TO_CASE.test(String(text || ""));
const topicsOf = (text) => Object.entries(TOPICS).filter(([, p]) => p.test(String(text || ""))).map(([id]) => id);

/** Checks the pack and drops what must not be said, with the reason. */
function validatePack(raw) {
  const dropped = [];
  const claims = [];
  for (const claim of Array.isArray(raw?.claims) ? raw.claims : []) {
    const match = (Array.isArray(claim?.match) ? claim.match : []).map(String).filter((m) => m.trim());
    if (!claim?.id || !match.length || !claim.safe_wording) { dropped.push({ id: String(claim?.id || "?"), reason: "claim needs id, match and safe_wording" }); continue; }
    claims.push({
      id: String(claim.id), label: String(claim.label || claim.id), match,
      // Words that must also be there before a question counts as this claim,
      // so "you said 2.4% of orders" in a case does not open a CV answer.
      context: (Array.isArray(claim.context) ? claim.context : []).map(String).filter((c) => c.trim()),
      status: claim.status === "verified" ? "verified" : "unresolved",
      safeWording: String(claim.safe_wording), missing: claim.missing ? String(claim.missing) : null,
    });
  }
  const stories = [];
  const seen = new Set();
  for (const story of Array.isArray(raw?.stories) ? raw.stories : []) {
    const id = String(story?.id || "?");
    const drop = (reason) => dropped.push({ id, reason });
    if (!story?.id || !story.title || !story.cue) { drop("story needs id, title and cue"); continue; }
    if (seen.has(id)) { drop("duplicate id"); continue; }
    if (!EVIDENCE[story.evidence]) { drop(`evidence must be one of ${Object.keys(EVIDENCE).join(", ")}`); continue; }
    const topics = (Array.isArray(story.topics) ? story.topics : []).map(String);
    const unknownTopic = topics.find((t) => !TOPICS[t]);
    if (unknownTopic) { drop(`unknown topic "${unknownTopic}"`); continue; }
    const spoken = [story.title, ...FIELDS.map((f) => story[f])].filter(Boolean).join(" \n ");
    if (EXCLUDED.test(spoken)) { drop("job-search material is never used as evidence"); continue; }
    const bad = claims.find((c) => c.status === "unresolved" && c.match.some((m) => hasPhrase(spoken, m)));
    if (bad) { drop(`quotes an unresolved figure (${bad.label})`); continue; }
    seen.add(id);
    stories.push({
      id, title: String(story.title), topics,
      keywords: (Array.isArray(story.keywords) ? story.keywords : []).map(String).filter((k) => k.trim()),
      primary: story.primary === true, evidence: story.evidence, evidenceNote: EVIDENCE[story.evidence],
      ...Object.fromEntries(FIELDS.map((f) => [f, story[f] ? String(story[f]) : ""])),
      caution: (Array.isArray(story.caution) ? story.caution : []).map(String),
    });
  }
  return { stories, claims, dropped };
}

class CareerEvidence {
  constructor({ file = null, pack = null } = {}) {
    this.file = file;
    this.cache = pack ? { key: "inline", value: { status: "ready", ...validatePack(pack) } } : null;
  }

  /** Re-read only when the file changes, so editing the pack needs no restart. */
  pack() {
    if (this.cache?.key === "inline") return this.cache.value;
    const empty = { stories: [], claims: [], dropped: [] };
    let stat;
    try { stat = fs.statSync(this.file); } catch { this.cache = null; return { status: "missing", ...empty }; }
    const key = `${stat.mtimeMs}:${stat.size}`;
    if (this.cache?.key === key) return this.cache.value;
    let value;
    try {
      const checked = validatePack(JSON.parse(fs.readFileSync(this.file, "utf8").replace(/^\uFEFF/, "")));
      value = { status: checked.stories.length || checked.claims.length ? "ready" : "empty", ...checked };
    } catch {
      value = { status: "invalid", ...empty };
    }
    this.cache = { key, value };
    return value;
  }

  summary() {
    const { status, stories, claims, dropped } = this.pack();
    return { status, stories: stories.length, claims: claims.length, dropped };
  }

  story(id) { return this.pack().stories.find((s) => s.id === id) || null; }

  /** A question about a listed figure, or null. */
  claimAsked(text) {
    if (!CLAIM_CONTEXT.test(String(text || ""))) return null;
    return this.pack().claims.find((c) => c.match.some((m) => hasPhrase(text, m))
      && (!c.context.length || c.context.some((w) => hasPhrase(text, w)))) || null;
  }

  /** Unresolved figures quoted in an answer. */
  unresolvedIn(text) {
    return this.pack().claims.filter((c) => c.status === "unresolved" && c.match.some((m) => hasPhrase(text, m)));
  }

  /**
   * Up to `limit` stories, best first. A story must share a topic or a keyword
   * with the question; nothing in common means no story, not the nearest one.
   */
  match(question, limit = 3) {
    const topics = topicsOf(question);
    return this.pack().stories
      .map((story, order) => {
        let score = 0;
        for (const topic of topics) {
          const rank = story.topics.indexOf(topic);
          if (rank !== -1) score += Math.max(1, 3 - rank * 0.5);
        }
        const keywords = story.keywords.filter((k) => hasPhrase(question, k));
        score += Math.min(2, keywords.length) * 4;
        const relevant = score > 0;
        if (story.primary) score += 0.75;
        if (story.evidence === "proposal") score -= 0.5;
        return { story, score, order, relevant };
      })
      .filter((m) => m.relevant)
      .sort((a, b) => b.score - a.score || a.order - b.order)
      .slice(0, limit)
      .map((m) => m.story);
  }
}

module.exports = { CareerEvidence, validatePack, isCareerQuestion, followUpField, isBackToCase, isOwnPastWork, topicsOf, TOPICS, EVIDENCE };

"use strict";

// Notices that a "Normal Conversation" is actually a job interview and
// proposes switching to one of the two interview modes.
//
// Why: on 2026-09-23 the user ran a 48-minute interview in Normal Conversation.
// The QA Copilot answered every interviewer question in the first person, as if
// the user were the candidate ("I translated the technical findings..."), when
// the user was the one asking. The interviewer mode existed; nobody picked it.
//
// This only SUGGESTS. It never switches by itself: the transcript cannot tell
// reliably which voice is the user's, so which side of the table the user is on
// stays the user's call. The guess only decides which button is highlighted.

const INTERVIEW_CUES = [
  // Words that name the situation outright.
  [/\b(job )?interview\b|\bentrevista\b|\bentretien\b/i, 2],
  [/\b(this|the) (role|position|opportunity|vacancy)\b|\b(a|esta|essa) (vaga|posi[cç][aã]o)\b|\bce poste\b/i, 1],
  [/\bcandidat[eo]?s?\b/i, 1],
  // Things an interviewer says.
  [/\btell me (a little( bit)? )?about (yourself|your (background|experience|career|last))/i, 2],
  [/\bwalk me through\b/i, 1],
  [/\byour (background|experience|career|cv|resume|résumé)\b/i, 1],
  [/\bscenario[- ]based question/i, 2],
  [/\b(do|would) you have any questions? (for me|about the role)\b|\bturn the tables\b/i, 2],
  [/\bnext steps? (in|of) the (process|interview)\b|\b(recruitment|hiring) process\b/i, 2],
  [/\b(salary expectations?|notice period)\b|\bpretens[aã]o salarial\b/i, 2],
  [/\b(strengths?|weaknesses?) (and|or) (weakness|strength)/i, 2],
  [/\bme (fala|conte) (sobre|um pouco sobre) (voc[eê]|sua (experi[eê]ncia|trajet[oó]ria))/i, 2],
  [/\bparlez[- ]moi de (vous|votre parcours)\b|\bvotre parcours\b/i, 2],
  // Things a candidate says.
  [/\bthank you for (having me|the opportunity)\b|\bobrigad[oa] pela oportunidade\b/i, 2],
  [/\bwhat (would|does) (success|a typical day|the day[- ]to[- ]day) look like\b/i, 2],
];

// Cues that suggest the USER is conducting it (the interviewer usually frames
// the structure of the call), versus being interviewed.
const INTERVIEWER_SIDE = [
  /\b(the (goal|objective|idea) of this (interview|call)|i (usually )?split this interview|i('ll| will| might) ask you|i('m| am) going to ask you|we('ll| will) get back to you)\b/i,
  /\bnow we turn the tables\b/i,
];
const CANDIDATE_SIDE = [
  /\bthank you for (having me|the opportunity)\b|\bobrigad[oa] pela oportunidade\b/i,
  /\b(i('m| am) applying|when can i expect)\b/i,
];

const DEFAULTS = Object.freeze({
  minScore: 5,
  minDistinctCues: 3,
});

class InterviewDetector {
  constructor(options = {}) {
    this.config = { ...DEFAULTS, ...options };
    this.reset(null);
  }

  reset(sessionId) {
    this.sessionId = sessionId;
    this.score = 0;
    this.matched = new Set();
    this.evidence = [];
    this.interviewerVotes = 0;
    this.candidateVotes = 0;
    this.suggestion = null;
    this.dismissed = false;
  }

  /**
   * Feed one committed transcript segment. Returns the suggestion the first
   * time the evidence crosses the bar, otherwise null.
   */
  push(text, sessionId) {
    if (sessionId !== this.sessionId) this.reset(sessionId);
    if (this.suggestion || this.dismissed) return null;
    const clean = String(text || "").trim();
    if (!clean) return null;
    INTERVIEW_CUES.forEach(([pattern, weight], index) => {
      if (this.matched.has(index) || !pattern.test(clean)) return;
      this.matched.add(index);
      this.score += weight;
      const excerpt = clean.slice(0, 140);
      if (this.evidence.length < 4 && !this.evidence.includes(excerpt)) this.evidence.push(excerpt);
    });
    if (INTERVIEWER_SIDE.some((pattern) => pattern.test(clean))) this.interviewerVotes += 1;
    if (CANDIDATE_SIDE.some((pattern) => pattern.test(clean))) this.candidateVotes += 1;
    if (this.score < this.config.minScore || this.matched.size < this.config.minDistinctCues) return null;
    const guess = this.interviewerVotes > this.candidateVotes ? "interviewer"
      : this.candidateVotes > this.interviewerVotes ? "interview"
        : null;
    this.suggestion = {
      sessionId,
      detectedAt: new Date().toISOString(),
      suggestedModes: ["interviewer", "interview"],
      guess,
      score: this.score,
      evidence: [...this.evidence],
    };
    return this.suggestion;
  }

  /** The user chose a mode or waved the suggestion away: never ask again this session. */
  dismiss() {
    this.dismissed = true;
    this.suggestion = null;
  }

  /** The pending suggestion, only for the meeting it was made in. */
  current(sessionId = this.sessionId) {
    if (this.dismissed || sessionId !== this.sessionId) return null;
    return this.suggestion;
  }
}

module.exports = { InterviewDetector };

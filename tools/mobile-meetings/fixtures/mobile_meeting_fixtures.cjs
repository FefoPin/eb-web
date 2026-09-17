"use strict";

// Deterministic fixtures for the mobile/G2 Conversation and Interview modes.
// Everything here is offline and stable: no clock, no network, no model.
// The three languages are the ones the mobile client offers (EN, FR, PT-BR).

const PREP_EN = `# ROLE
Senior Product Owner, payments and checkout.

# PREPARED ANSWERS

How do you decide what to build first?
3 key points
Score by user impact and evidence
Commit only what the sprint can finish
Say no in writing, not by silence
Spoken answer
I score every idea by user impact, the evidence behind it and the effort it needs, then I commit only what the sprint can actually finish. Everything else gets an explicit no in writing so nobody is left guessing.

How do you handle a founder who adds an idea mid-sprint?
3 key points
Ask what leaves the sprint
Make the trade explicit
Protect one sprint goal
Spoken answer
I ask what leaves the sprint if the new idea enters it. The founder makes that trade explicitly, and the team keeps exactly one sprint goal instead of two half-finished ones.
`;

const PREP_FR = `# RÔLE
Product Owner senior, paiements et checkout.

# RÉPONSES PRÉPARÉES

Comment décidez-vous quoi construire en premier ?
3 key points
Noter chaque idée par impact et preuve
Engager seulement ce que le sprint termine
Refuser par écrit, jamais par silence
Spoken answer
Je note chaque idée selon l'impact utilisateur, les preuves disponibles et l'effort nécessaire, puis je n'engage que ce que le sprint peut réellement terminer. Le reste reçoit un refus écrit et explicite.

Comment gérez-vous un fondateur qui ajoute une idée en plein sprint ?
3 key points
Demander ce qui sort du sprint
Rendre l'arbitrage explicite
Protéger un seul objectif
Spoken answer
Je demande ce qui sort du sprint si la nouvelle idée y entre. Le fondateur tranche explicitement, et l'équipe garde un seul objectif de sprint.
`;

const PREP_PT = `# PAPEL
Product Owner sênior, pagamentos e checkout.

# RESPOSTAS PREPARADAS

Como você decide o que construir primeiro?
3 key points
Pontuar cada ideia por impacto e evidência
Comprometer só o que a sprint termina
Dizer não por escrito, nunca por silêncio
Spoken answer
Eu pontuo cada ideia pelo impacto no usuário, pela evidência disponível e pelo esforço necessário, e aí comprometo só o que a sprint consegue terminar. O resto recebe um não explícito por escrito.

Como você lida com um fundador que adiciona uma ideia no meio da sprint?
3 key points
Perguntar o que sai da sprint
Tornar a troca explícita
Proteger um único objetivo
Spoken answer
Eu pergunto o que sai da sprint se a ideia nova entrar. O fundador faz essa troca de forma explícita, e o time mantém um único objetivo de sprint.
`;

// The same question prepared twice with different answers: a real hazard when
// a note is pasted twice or edited in two places.
const PREP_CONFLICTING = `# VERSION A

How do you measure delivery quality?
3 key points
Escaped defects per release
Change failure rate
Time to restore service
Spoken answer
I measure delivery quality with escaped defects per release, the change failure rate and the time it takes us to restore service after an incident.

# VERSION B

How do you measure delivery quality?
3 key points
Customer reported incidents
Support contact rate
Checkout conversion
Spoken answer
I measure delivery quality by customer reported incidents, the support contact rate and whether checkout conversion moves after a release.
`;

const TRANSCRIPTS = Object.freeze({
  empty: [],
  // One short segment with no question: real audio often starts mid-thought.
  partial: ["So about the checkout migration"],
  conversationEn: [
    "We reviewed the checkout migration this morning.",
    "How do you decide what to build first?",
  ],
  conversationFr: [
    "Nous avons revu la migration du checkout ce matin.",
    "Comment décidez-vous quoi construire en premier ?",
  ],
  conversationPt: [
    "Nós revisamos a migração do checkout hoje de manhã.",
    "Como você decide o que construir primeiro?",
  ],
  // Interviewer mode: the candidate answers, and only then is a follow-up due.
  candidateTurnEn: [
    "Tell me about a project you owned.",
    "I led the Atlas payments migration for two years with a team of six engineers.",
  ],
  candidateShrugEn: [
    "Tell me about a project you owned.",
    "Sure, absolutely.",
  ],
});

function transcriptText(key) { return (TRANSCRIPTS[key] || []).join("\n"); }

const QUESTIONS = Object.freeze({
  en: "How do you decide what to build first?",
  fr: "Comment décidez-vous quoi construire en premier ?",
  "pt-BR": "Como você decide o que construir primeiro?",
  ambiguous: "And that?",
  unprepared: "What is our team holiday policy?",
  quality: "How do you measure delivery quality?",
});

// A generator that answers from a script instead of a model, and records every
// call so a test can prove which route ran.
function scriptedGenerator(responses = {}) {
  const calls = [];
  const generator = async (system, user, options) => {
    calls.push({ system, user, options });
    const mode = /^Mode: (\w+)/m.exec(user)?.[1] || "conversation";
    const value = responses[mode] ?? responses.default;
    if (value instanceof Error) throw value;
    return typeof value === "function" ? value(user) : value;
  };
  generator.calls = calls;
  return generator;
}

function neverResolvingGenerator() {
  const calls = [];
  const generator = async (system, user) => { calls.push({ system, user }); return new Promise(() => {}); };
  generator.calls = calls;
  return generator;
}

const MODEL_JSON = Object.freeze({
  conversationEn: JSON.stringify({ shortAnswer: "Start with the checkout defect backlog.", keyPoints: ["Highest user impact", "Evidence already collected", "Two-day effort"], spokenAnswer: "I would start with the checkout defect backlog because it carries the highest user impact and the evidence is already collected.", details: "Based on the mobile transcript only." }),
  interviewerQuestion: JSON.stringify({ shortAnswer: "What was the hardest trade-off in that migration?", keyPoints: ["A concrete trade-off", "The option they rejected", "The measured result"], spokenAnswer: "What was the hardest trade-off you had to make in that migration?", details: "Moves from scope to judgement." }),
  // A model that forgets it is the interviewer and writes a candidate answer.
  interviewerWrong: JSON.stringify({ shortAnswer: "I led the migration end to end and delivered it on time.", keyPoints: ["Owned delivery", "Six engineers", "Two years"], spokenAnswer: "I led the migration end to end.", details: "" }),
});

module.exports = { PREP_EN, PREP_FR, PREP_PT, PREP_CONFLICTING, TRANSCRIPTS, QUESTIONS, MODEL_JSON, transcriptText, scriptedGenerator, neverResolvingGenerator };

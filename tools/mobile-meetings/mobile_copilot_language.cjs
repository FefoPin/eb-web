"use strict";

// Language resolution and localized deterministic text for the mobile/G2
// Copilot. Kept separate from the router so every fallback string is testable
// on its own and no English default can leak into a French or Brazilian
// Portuguese meeting.

const ANSWER_LANGUAGES = Object.freeze(["en", "fr", "pt-BR"]);

// Word markers are deliberately disjoint between French and Portuguese:
// shared spellings ("projet"/"projeto", "equipe"/"équipe") would make the
// detector flip on a single accent.
const LANGUAGE_MARKERS = Object.freeze({
  "pt-BR": new Set("voce você qual quais como porque não nao obrigado reunião reuniao empresa projeto equipe entrevista trabalho poderia deveria estamos nossa nosso sobre agora então entao fizemos decisão decisao pergunta resposta".split(" ")),
  fr: new Set("vous quelle quel pourquoi comment nous notre votre entreprise équipe entretien travail projet pouvez pourriez avez dites cette avec alors prochaine réunion decision décision réponse".split(" ")),
});

function words(value) {
  return String(value || "").toLowerCase().split(/[^\p{L}]+/u).filter(Boolean);
}

// Returns "" when nothing in the text is decisive, so the caller can keep the
// session language instead of guessing.
function detectLanguage(text) {
  const tokens = words(text);
  if (!tokens.length) return "";
  const scores = { "pt-BR": 0, fr: 0 };
  for (const token of tokens) {
    if (LANGUAGE_MARKERS["pt-BR"].has(token)) scores["pt-BR"] += 1;
    if (LANGUAGE_MARKERS.fr.has(token)) scores.fr += 1;
  }
  if (scores["pt-BR"] > scores.fr) return "pt-BR";
  if (scores.fr > scores["pt-BR"]) return "fr";
  return "";
}

// Session language wins when the user picked one explicitly; "auto" falls back
// to detection and finally to English.
function resolveLanguage(sessionLanguage, ...samples) {
  const requested = String(sessionLanguage || "").trim();
  if (ANSWER_LANGUAGES.includes(requested)) return requested;
  for (const sample of samples) {
    const detected = detectLanguage(sample);
    if (detected) return detected;
  }
  return "en";
}

const STRINGS = Object.freeze({
  en: {
    languageName: "English",
    defaults: ["Use the latest cited value.", "Check the reference date and scope.", "Verify again if the decision is sensitive to change."],
    insufficientShort: "I do not have enough evidence in this meeting to answer that yet.",
    insufficientSpoken: "I do not have enough evidence in this meeting to answer that yet. I would rather check the source than guess.",
    insufficientPoints: ["No Prep Note or transcript evidence matched", "Nothing was invented to fill the gap", "Select a Prep Note or ask again with more context"],
    clarifyShort: "Could you repeat that with a little more context?",
    clarifySpoken: "I only caught a fragment. Could you repeat the question with a little more context?",
    clarifyPoints: ["The question was too short to ground", "No transcript context was available yet", "Repeat it and the answer will follow"],
    unavailableShort: "The answer source did not respond in time.",
    unavailableSpoken: "The answer source did not respond in time, so I have nothing verified to give you yet. It is safe to ask again.",
    unavailablePoints: ["The request passed its time limit", "No unsupported answer was invented", "Ask again when the connection recovers"],
    ambiguousNote: "Two Prep sections matched almost equally; the closest one was used.",
    duplicateNote: "Your Prep Note answers this question more than once; the first version was used.",
    openingQuestion: "Could you walk me through the project you are most proud of?",
    listenFor: ["Listen for a concrete example", "Listen for the trade-off they rejected", "Listen for the measured outcome"],
    followUp: (topic) => `You mentioned ${topic}. What was the hardest trade-off there, and how did you decide?`,
    whyPrep: (heading) => `Prepared answer from your Prep Note section "${heading}".`,
    whyPrepFact: (heading) => `Current structured fact combined with your Prep Note section "${heading}".`,
    whyFact: (title) => `Current structured public source: ${title}.`,
    whyLocal: (count) => `${count} matching note${count === 1 ? "" : "s"} from your local Even Brain knowledge.`,
    whyModel: "No stored evidence matched, so the configured model answered from the meeting context only.",
    whyInterviewerPrep: (heading) => `Follow-up built on the candidate's latest answer and your Prep focus "${heading}".`,
    whyInterviewer: "Follow-up built on the candidate's latest answer.",
    whyInterviewerNoContext: "No candidate answer has been captured yet, so this is a neutral opening question.",
    whyNone: "No reliable source was available, so nothing was asserted.",
    wikiCode: "en",
    factPopulation: (place, value, year) => `${place} has a recorded population of approximately ${value} (${year}).`,
    factPopulationPoints: (value, year) => [`Approximately ${value} residents`, `Reference year: ${year}`, "Structured source: Wikidata P1082"],
    factPopulationDetails: "Current structured population statement; the year is shown explicitly.",
  },
  fr: {
    languageName: "French",
    defaults: ["Utiliser la valeur citée la plus récente.", "Vérifier la date et le périmètre de référence.", "Revérifier si la décision y est sensible."],
    insufficientShort: "Je n'ai pas encore assez d'éléments dans cette réunion pour répondre.",
    insufficientSpoken: "Je n'ai pas encore assez d'éléments dans cette réunion pour répondre. Je préfère vérifier la source plutôt que deviner.",
    insufficientPoints: ["Aucune note de préparation ni transcription ne correspond", "Rien n'a été inventé pour combler le vide", "Sélectionnez une note ou reposez la question avec plus de contexte"],
    clarifyShort: "Pouvez-vous répéter avec un peu plus de contexte ?",
    clarifySpoken: "Je n'ai saisi qu'un fragment. Pouvez-vous répéter la question avec un peu plus de contexte ?",
    clarifyPoints: ["La question était trop courte pour être ancrée", "Aucun contexte de transcription n'était disponible", "Reposez-la et la réponse suivra"],
    unavailableShort: "La source de réponse n'a pas répondu à temps.",
    unavailableSpoken: "La source de réponse n'a pas répondu à temps, je n'ai donc rien de vérifié à vous donner. Vous pouvez redemander.",
    unavailablePoints: ["La requête a dépassé son délai", "Aucune réponse non fondée n'a été inventée", "Redemandez quand la connexion revient"],
    ambiguousNote: "Deux sections de préparation correspondaient presque autant ; la plus proche a été retenue.",
    duplicateNote: "Votre note de préparation répond plusieurs fois à cette question ; la première version a été utilisée.",
    openingQuestion: "Pouvez-vous me présenter le projet dont vous êtes le plus fier ?",
    listenFor: ["Écouter un exemple concret", "Écouter le compromis écarté", "Écouter le résultat mesuré"],
    followUp: (topic) => `Vous avez mentionné ${topic}. Quel a été le compromis le plus difficile, et comment l'avez-vous tranché ?`,
    whyPrep: (heading) => `Réponse préparée issue de votre section « ${heading} ».`,
    whyPrepFact: (heading) => `Fait structuré actuel combiné à votre section « ${heading} ».`,
    whyFact: (title) => `Source publique structurée actuelle : ${title}.`,
    whyLocal: (count) => `${count} note${count === 1 ? "" : "s"} correspondante${count === 1 ? "" : "s"} de votre base Even Brain locale.`,
    whyModel: "Aucune preuve stockée ne correspondait ; le modèle configuré a répondu à partir du seul contexte de la réunion.",
    whyInterviewerPrep: (heading) => `Relance construite sur la dernière réponse du candidat et votre axe « ${heading} ».`,
    whyInterviewer: "Relance construite sur la dernière réponse du candidat.",
    whyInterviewerNoContext: "Aucune réponse du candidat n'a encore été captée : question d'ouverture neutre.",
    whyNone: "Aucune source fiable n'était disponible ; rien n'a été affirmé.",
    wikiCode: "fr",
    factPopulation: (place, value, year) => `${place} compte une population enregistrée d'environ ${value} (${year}).`,
    factPopulationPoints: (value, year) => [`Environ ${value} habitants`, `Année de référence : ${year}`, "Source structurée : Wikidata P1082"],
    factPopulationDetails: "Déclaration structurée actuelle de population ; l'année est indiquée explicitement.",
  },
  "pt-BR": {
    languageName: "Brazilian Portuguese",
    defaults: ["Use o valor citado mais recente.", "Confira a data e o escopo de referência.", "Verifique de novo se a decisão for sensível a isso."],
    insufficientShort: "Ainda não tenho evidência suficiente nesta reunião para responder.",
    insufficientSpoken: "Ainda não tenho evidência suficiente nesta reunião para responder. Prefiro verificar a fonte a chutar.",
    insufficientPoints: ["Nenhuma Prep Note ou transcrição correspondeu", "Nada foi inventado para preencher a lacuna", "Selecione uma Prep Note ou pergunte de novo com mais contexto"],
    clarifyShort: "Pode repetir com um pouco mais de contexto?",
    clarifySpoken: "Só peguei um fragmento. Pode repetir a pergunta com um pouco mais de contexto?",
    clarifyPoints: ["A pergunta foi curta demais para ancorar", "Ainda não havia contexto de transcrição", "Repita e a resposta vem em seguida"],
    unavailableShort: "A fonte da resposta não respondeu a tempo.",
    unavailableSpoken: "A fonte da resposta não respondeu a tempo, então não tenho nada verificado ainda. Pode perguntar de novo.",
    unavailablePoints: ["A requisição passou do limite de tempo", "Nenhuma resposta sem base foi inventada", "Pergunte de novo quando a conexão voltar"],
    ambiguousNote: "Duas seções da Prep Note ficaram quase empatadas; a mais próxima foi usada.",
    duplicateNote: "Sua Prep Note responde a esta pergunta mais de uma vez; a primeira versão foi usada.",
    openingQuestion: "Pode me contar o projeto do qual você mais se orgulha?",
    listenFor: ["Ouvir um exemplo concreto", "Ouvir o trade-off descartado", "Ouvir o resultado medido"],
    followUp: (topic) => `Você mencionou ${topic}. Qual foi o trade-off mais difícil ali, e como você decidiu?`,
    whyPrep: (heading) => `Resposta preparada da seção "${heading}" da sua Prep Note.`,
    whyPrepFact: (heading) => `Fato estruturado atual combinado com a seção "${heading}" da sua Prep Note.`,
    whyFact: (title) => `Fonte pública estruturada atual: ${title}.`,
    whyLocal: (count) => `${count} nota${count === 1 ? "" : "s"} correspondente${count === 1 ? "" : "s"} do seu Even Brain local.`,
    whyModel: "Nenhuma evidência armazenada correspondeu; o modelo configurado respondeu apenas com o contexto da reunião.",
    whyInterviewerPrep: (heading) => `Follow-up construído sobre a última resposta do candidato e o foco "${heading}" da Prep Note.`,
    whyInterviewer: "Follow-up construído sobre a última resposta do candidato.",
    whyInterviewerNoContext: "Nenhuma resposta do candidato foi captada ainda, então esta é uma pergunta de abertura neutra.",
    whyNone: "Nenhuma fonte confiável estava disponível, então nada foi afirmado.",
    wikiCode: "pt",
    factPopulation: (place, value, year) => `${place} tem uma população registrada de aproximadamente ${value} (${year}).`,
    factPopulationPoints: (value, year) => [`Aproximadamente ${value} habitantes`, `Ano de referência: ${year}`, "Fonte estruturada: Wikidata P1082"],
    factPopulationDetails: "Declaração estruturada atual de população; o ano é mostrado explicitamente.",
  },
});

function strings(language) { return STRINGS[language] || STRINGS.en; }

module.exports = { ANSWER_LANGUAGES, STRINGS, detectLanguage, resolveLanguage, strings };

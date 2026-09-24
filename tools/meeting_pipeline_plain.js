"use strict";

// Plain-language layer for the Pipeline view.
//
// The pipeline speaks in the system's own words — `stall_no_text`,
// `pc_mic_plus_system_loopback`, `streaming_stt_demoted_to_fallback`. Those are
// right for grepping a log and useless in the middle of a meeting. This module
// turns each stage and each event into a sentence a person can act on, in the
// cockpit's language, and keeps the technical name alongside for when it is
// needed. [pt, en, fr] everywhere.

const LANG_INDEX = { pt: 0, en: 1, fr: 2 };
const pick = (lang, triple) => (Array.isArray(triple) ? triple[LANG_INDEX[lang] ?? 0] : triple);
const cap = (s) => (s ? String(s).charAt(0).toUpperCase() + String(s).slice(1) : s);
const PROVIDER = { soniox: "Soniox", deepgram: "Deepgram", "openai-realtime": "OpenAI Realtime", groq: "Groq", openai: "OpenAI" };
const providerName = (id) => PROVIDER[id] || cap(id || "?");

// What each stage IS, for someone who has never read the code.
const EXPLAIN = {
  capture: [
    "Pega o som do seu microfone e o som que sai do computador (a outra pessoa na chamada) e junta os dois.",
    "Takes your microphone and the sound coming out of the computer (the other side of the call) and mixes them.",
    "Récupère votre micro et le son de l’ordinateur (l’autre côté de l’appel) et les mélange.",
  ],
  gate: [
    "Decide o que é fala e o que é silêncio. Só a fala segue adiante — enviar silêncio faz a IA inventar palavras.",
    "Decides what is speech and what is silence. Only speech goes on — sending silence makes the AI invent words.",
    "Distingue la parole du silence. Seule la parole continue — envoyer du silence fait inventer des mots à l’IA.",
  ],
  stt: [
    "O serviço que transforma voz em texto (Soniox, Deepgram ou OpenAI). Se um falha, o sistema troca para o próximo.",
    "The service that turns voice into text (Soniox, Deepgram or OpenAI). If one fails, the system moves to the next.",
    "Le service qui transforme la voix en texte (Soniox, Deepgram ou OpenAI). Si l’un échoue, le système passe au suivant.",
  ],
  filters: [
    "Joga fora texto que a IA inventou (em silêncio, em outro idioma) e repetições, antes de gravar.",
    "Throws away text the AI invented (in silence, in another language) and repetitions, before saving.",
    "Écarte le texte inventé par l’IA (dans le silence, dans une autre langue) et les répétitions, avant d’enregistrer.",
  ],
  transcript: [
    "O texto que fica na reunião e é salvo na nota. O que aparece aqui não muda mais.",
    "The text that stays in the meeting and is saved to the note. Once here it does not change.",
    "Le texte qui reste dans la réunion et est enregistré dans la note. Une fois ici, il ne change plus.",
  ],
  copilot: [
    "A IA que lê a transcrição e sugere respostas, perguntas ou ações, conforme o modo escolhido.",
    "The AI that reads the transcript and suggests answers, questions or actions, depending on the mode.",
    "L’IA qui lit la transcription et suggère des réponses, questions ou actions, selon le mode.",
  ],
};

// What to DO when a stage is yellow or red.
const ADVICE = {
  capture: [
    "Confira se o microfone e o som do PC estão ligados. A captura reinicia sozinha em poucos segundos.",
    "Check that the microphone and PC sound are on. Capture restarts by itself within seconds.",
    "Vérifiez que le micro et le son du PC sont actifs. La capture redémarre seule en quelques secondes.",
  ],
  gate: [
    "A voz está chegando fraca e picotada. Aproxime o microfone ou aumente o volume da chamada.",
    "Speech is arriving weak and choppy. Move closer to the microphone or raise the call volume.",
    "La voix arrive faible et hachée. Rapprochez le micro ou montez le volume de l’appel.",
  ],
  stt: [
    "O provedor não está devolvendo texto. Troque agora nos botões abaixo — o que já foi transcrito não se perde.",
    "The provider is not returning text. Switch now with the buttons below — nothing already transcribed is lost.",
    "Le fournisseur ne renvoie pas de texte. Changez maintenant avec les boutons ci-dessous — rien de déjà transcrit n’est perdu.",
  ],
  filters: [
    "Muita coisa está sendo descartada como ruído. Se a pessoa fala baixo ou com sotaque, pode ser a voz real.",
    "A lot is being discarded as noise. If the speaker is quiet or has an accent, it may be real speech.",
    "Beaucoup est écarté comme bruit. Si la personne parle bas ou avec un accent, c’est peut-être sa vraie voix.",
  ],
  transcript: [
    "Alguém está falando e nada vira texto. O problema costuma estar na etapa de transcrição (STT).",
    "Someone is talking and nothing becomes text. The problem is usually the speech-to-text stage.",
    "Quelqu’un parle et rien ne devient texte. Le problème vient en général de l’étape de transcription.",
  ],
  copilotSuggestion: [
    "Parece uma entrevista: escolha “Sou o entrevistador” ou “Sou o candidato” no aviso do Copilot.",
    "Looks like an interview: pick “I am the interviewer” or “I am the candidate” in the Copilot notice.",
    "On dirait un entretien : choisissez « Je suis le recruteur » ou « Je suis le candidat » dans l’avis du Copilot.",
  ],
  copilotAi: [
    "Um dos provedores de IA está fora (por exemplo, a rede da empresa bloqueia o Groq). O Copilot usa os outros — não precisa fazer nada.",
    "One of the AI providers is unavailable (for example, the company network blocks Groq). The Copilot uses the others — nothing to do.",
    "Un des fournisseurs d’IA est indisponible (par ex. le réseau de l’entreprise bloque Groq). Le Copilot utilise les autres — rien à faire.",
  ],
};

const SOURCES = {
  pc_mic_plus_system_loopback: ["Seu microfone + som do computador", "Your microphone + computer sound", "Votre micro + son de l’ordinateur"],
  pc: ["Microfone do computador", "Computer microphone", "Micro de l’ordinateur"],
  g2: ["Microfone dos óculos", "Glasses microphone", "Micro des lunettes"],
  "g2+pc": ["Óculos + computador", "Glasses + computer", "Lunettes + ordinateur"],
  browser: ["Áudio pelo navegador", "Browser audio", "Audio du navigateur"],
};

// Why a provider was paused, in words.
const CAUSES = {
  stall_no_text: ["ficou mudo (recebia fala e não devolvia texto)", "went mute (received speech, returned no text)", "est resté muet (recevait la parole sans renvoyer de texte)"],
  provider_idle_timeout: ["desligou por ficar sem receber áudio", "hung up after receiving no audio", "a raccroché faute d’audio"],
  network_drop: ["a conexão caiu", "the connection dropped", "la connexion est tombée"],
  provider_no_credit: ["a conta está sem créditos", "the account has no credit", "le compte n’a plus de crédit"],
  provider_bad_key: ["a chave de API é inválida", "the API key is invalid", "la clé d’API est invalide"],
  provider_rate_limited: ["atingiu o limite de uso", "hit its usage limit", "a atteint sa limite d’utilisation"],
  provider_outage: ["está com instabilidade no serviço", "has a service outage", "a une panne de service"],
  tls_interception: ["foi bloqueado pelo proxy da empresa", "was blocked by the company proxy", "a été bloqué par le proxy de l’entreprise"],
  connect_timeout: ["demorou demais para conectar", "took too long to connect", "a mis trop de temps à se connecter"],
  dns_failure: ["não foi encontrado na rede", "could not be found on the network", "introuvable sur le réseau"],
  unknown: ["falhou por um motivo não reconhecido", "failed for an unrecognised reason", "a échoué pour une raison inconnue"],
};
const cause = (lang, code) => pick(lang, CAUSES[code] || CAUSES.unknown);

// Event name -> sentence builder. Receives (fields, lang).
const EVENTS = {
  meeting_started: () => ["Reunião iniciada", "Meeting started", "Réunion démarrée"],
  streaming_stt_connected: (f) => [
    `${providerName(f.provider)} conectou${f.latencyMs ? ` em ${(f.latencyMs / 1000).toFixed(1)} s` : ""}`,
    `${providerName(f.provider)} connected${f.latencyMs ? ` in ${(f.latencyMs / 1000).toFixed(1)} s` : ""}`,
    `${providerName(f.provider)} connecté${f.latencyMs ? ` en ${(f.latencyMs / 1000).toFixed(1)} s` : ""}`,
  ],
  streaming_stt_cooldown: (f, lang) => [
    `${providerName(f.provider)} pausado por ${Math.round((f.cooldownMs || 0) / 1000)} s: ${cause(lang, f.cause)}`,
    `${providerName(f.provider)} paused for ${Math.round((f.cooldownMs || 0) / 1000)} s: ${cause(lang, f.cause)}`,
    `${providerName(f.provider)} en pause ${Math.round((f.cooldownMs || 0) / 1000)} s : ${cause(lang, f.cause)}`,
  ],
  streaming_stt_demoted_to_fallback: (f) => [
    `${providerName(f.provider)} parou de devolver texto — mudando de provedor`,
    `${providerName(f.provider)} stopped returning text — switching provider`,
    `${providerName(f.provider)} ne renvoie plus de texte — changement de fournisseur`,
  ],
  streaming_stt_preferred_recovery: () => ["Procurando o próximo provedor disponível", "Looking for the next available provider", "Recherche du prochain fournisseur disponible"],
  streaming_stt_upgraded: (f) => [`Voltou para ${providerName(f.to)}, o preferido`, `Back on ${providerName(f.to)}, the preferred one`, `Retour sur ${providerName(f.to)}, le préféré`],
  streaming_stt_closed: (f) => [`${providerName(f.provider)} fechou a conexão`, `${providerName(f.provider)} closed the connection`, `${providerName(f.provider)} a fermé la connexion`],
  streaming_stt_error: (f) => [`${providerName(f.provider)} informou um erro`, `${providerName(f.provider)} reported an error`, `${providerName(f.provider)} a signalé une erreur`],
  streaming_stt_connect_failed: (f) => [`Não conseguiu conectar em ${providerName(f.provider)}`, `Could not connect to ${providerName(f.provider)}`, `Connexion impossible à ${providerName(f.provider)}`],
  streaming_stt_probe_failed: (f) => [`Tentativa de voltar a ${providerName(f.provider)} falhou`, `Attempt to return to ${providerName(f.provider)} failed`, `Échec du retour à ${providerName(f.provider)}`],
  streaming_stt_manual_switch: (f) => [`Você trocou para ${providerName(f.to)}`, `You switched to ${providerName(f.to)}`, `Vous êtes passé à ${providerName(f.to)}`],
  streaming_stt_manual_switch_failed: (f) => [`Troca manual para ${providerName(f.provider)} falhou`, `Manual switch to ${providerName(f.provider)} failed`, `Échec du changement manuel vers ${providerName(f.provider)}`],
  streaming_stt_manual_auto: () => ["Você voltou para a escolha automática", "You went back to automatic choice", "Retour au choix automatique"],
  stt_slow: (f) => [
    `Transcrição lenta: ${Math.round((f.sttMs || 0) / 1000)} s para ${Number(f.audioSec || 0).toFixed(0)} s de áudio`,
    `Slow transcription: ${Math.round((f.sttMs || 0) / 1000)} s for ${Number(f.audioSec || 0).toFixed(0)} s of audio`,
    `Transcription lente : ${Math.round((f.sttMs || 0) / 1000)} s pour ${Number(f.audioSec || 0).toFixed(0)} s d’audio`,
  ],
  transcript_segment_suppressed: (f) => {
    const why = String(f.reason || "");
    const kind = /no_speech/.test(why) ? 0 : /acknowledgement/.test(why) ? 1 : /language/.test(why) ? 2 : 3;
    return [
      ["Trecho descartado: não havia fala no áudio", "Trecho descartado: “ok/sim” repetido", "Trecho descartado: idioma não suportado", "Trecho descartado como ruído"][kind],
      ["Segment dropped: no speech in the audio", "Segment dropped: repeated “ok/yes”", "Segment dropped: unsupported language", "Segment dropped as noise"][kind],
      ["Segment écarté : pas de parole dans l’audio", "Segment écarté : « ok/oui » répété", "Segment écarté : langue non prise en charge", "Segment écarté comme bruit"][kind],
    ];
  },
  transcript_segment_sanitized: () => ["Trecho limpo: repetições removidas", "Segment cleaned: repetitions removed", "Segment nettoyé : répétitions retirées"],
  transcript_segment_not_committed: () => ["Trecho repetido não gravado de novo", "Repeated segment not saved again", "Segment répété non réenregistré"],
  transcript_segment_preserved_for_review: () => ["Trecho mantido, mas o idioma parecia incerto", "Segment kept, but its language looked uncertain", "Segment conservé, langue incertaine"],
  transcript_stable_prefix_committed: () => ["Frase longa gravada em partes para não se perder", "Long sentence saved in parts so it is not lost", "Longue phrase enregistrée en parties"],
  ai_provider_degraded: (f) => [
    `Um provedor de IA está fora${f.headline ? `: ${f.headline}` : ""} — o Copilot usa os outros`,
    `An AI provider is unavailable${f.headline ? `: ${f.headline}` : ""} — the Copilot uses the others`,
    `Un fournisseur d’IA est indisponible${f.headline ? ` : ${f.headline}` : ""} — le Copilot utilise les autres`,
  ],
  mode_suggestion: () => ["Parece uma entrevista — sugerido trocar o modo", "Looks like an interview — mode switch suggested", "On dirait un entretien — changement de mode suggéré"],
  capture_forced_restart: () => ["A captura de áudio foi reiniciada", "Audio capture was restarted", "La capture audio a été redémarrée"],
  capture_degraded: () => ["A captura de áudio ficou instável", "Audio capture became unstable", "La capture audio est devenue instable"],
  meeting_abandoned_finalised: () => ["Reunião esquecida aberta foi encerrada sozinha", "A forgotten open meeting was closed automatically", "Une réunion oubliée a été fermée automatiquement"],
  vault_autosave_committed: (f) => [`Salvo no histórico (${f.files} arquivo(s))`, `Saved to history (${f.files} file(s))`, `Enregistré dans l’historique (${f.files} fichier(s))`],
  vault_autosave_failed: () => ["Não conseguiu salvar no histórico agora (tenta de novo)", "Could not save to history now (will retry)", "Impossible d’enregistrer maintenant (nouvel essai)"],
};

function eventText(name, fields, lang) {
  const builder = EVENTS[name];
  if (!builder) return null;
  try { return pick(lang, builder(fields || {}, lang)); } catch { return null; }
}

function sourceLabel(source, lang) {
  return SOURCES[source] ? pick(lang, SOURCES[source]) : source;
}

module.exports = { EXPLAIN, ADVICE, pick, eventText, sourceLabel, providerName, cause };

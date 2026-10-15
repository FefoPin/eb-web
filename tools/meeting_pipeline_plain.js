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
  systemLost: [
    "1) No Teams: Configurações → Dispositivos. Se o microfone for o do fone Bluetooth, escolha o microfone do computador ou da câmera: o fone volta ao modo estéreo e o som dos outros volta a ser capturado. 2) A captura reabre os dispositivos sozinha quando um aparece; espere uns 10 s. 3) Se continuar sem sinal, saia e entre de novo na chamada do Teams. Não adianta trocar de provedor de transcrição.",
    "1) In Teams: Settings → Devices. If the microphone is the Bluetooth headset's, pick the computer or camera microphone: the headset goes back to stereo and the others' audio is captured again. 2) The capture re-opens devices by itself when one appears; wait about 10 s. 3) If there is still no signal, leave and rejoin the Teams call. Switching transcription provider does not help.",
    "1) Dans Teams : Paramètres → Appareils. Si le micro est celui du casque Bluetooth, choisissez le micro de l’ordinateur ou de la caméra : le casque repasse en stéréo et le son des autres est de nouveau capturé. 2) La capture rouvre les appareils d’elle-même ; attendez environ 10 s. 3) Si le signal ne revient pas, quittez et rejoignez l’appel. Changer de fournisseur de transcription n’aide pas.",
  ],
  sttWhileSystemLost: [
    "Não troque de provedor agora: o som dos outros não está chegando, então qualquer provedor vai parecer mudo. Resolva primeiro a etapa Captura.",
    "Do not switch provider now: the others' audio is not arriving, so any provider will look mute. Fix the Capture stage first.",
    "Ne changez pas de fournisseur : le son des autres n’arrive pas, donc tout fournisseur paraîtra muet. Réglez d’abord l’étape Capture.",
  ],
  copilotSuggestion: [
    "Parece uma entrevista: escolha “Sou o entrevistador” ou “Sou o candidato” no aviso do Assistente de Respostas.",
    "Looks like an interview: pick “I am the interviewer” or “I am the candidate” in the Answer Assistant notice.",
    "On dirait un entretien : choisissez « Je suis le recruteur » ou « Je suis le candidat » dans l’avis de l’Assistant de réponses.",
  ],
  copilotAi: [
    "Um dos provedores de IA está fora (por exemplo, a rede da empresa bloqueia o Groq). O Assistente de Respostas usa os outros — não precisa fazer nada.",
    "One of the AI providers is unavailable (for example, the company network blocks Groq). The Answer Assistant uses the others — nothing to do.",
    "Un des fournisseurs d’IA est indisponible (par ex. le réseau de l’entreprise bloque Groq). L’Assistant de réponses utilise les autres — rien à faire.",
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
  streaming_stt_demoted_to_fallback: (f) => (f.captureSuspect ? [
    `${providerName(f.provider)} ficou sem texto porque o som dos outros não está chegando — o provedor não foi penalizado`,
    `${providerName(f.provider)} had no text because the others' audio is not arriving — the provider was not penalised`,
    `${providerName(f.provider)} sans texte car le son des autres n’arrive pas — le fournisseur n’est pas pénalisé`,
  ] : [
    `${providerName(f.provider)} parou de devolver texto — mudando de provedor`,
    `${providerName(f.provider)} stopped returning text — switching provider`,
    `${providerName(f.provider)} ne renvoie plus de texte — changement de fournisseur`,
  ]),
  system_audio_lost: () => [
    "O som dos outros participantes parou de chegar (veja a etapa Captura)",
    "The other participants' audio stopped arriving (see the Capture stage)",
    "Le son des autres participants n’arrive plus (voir l’étape Capture)",
  ],
  system_audio_restored: () => ["O som dos outros participantes voltou", "The other participants' audio is back", "Le son des autres participants est revenu"],
  capture_device_change: (f) => {
    const hf = f.handsFree;
    const what = f.kind === "output" ? [`saída padrão: ${f.from || "?"} → ${f.to || "?"}`, `default output: ${f.from || "?"} → ${f.to || "?"}`, `sortie par défaut : ${f.from || "?"} → ${f.to || "?"}`]
      : f.kind === "input" ? [`microfone padrão: ${f.from || "?"} → ${f.to || "?"}`, `default microphone: ${f.from || "?"} → ${f.to || "?"}`, `micro par défaut : ${f.from || "?"} → ${f.to || "?"}`]
        : [`saídas novas: ${f.appeared || "—"}; sumiram: ${f.vanished || "—"}`, `new outputs: ${f.appeared || "—"}; gone: ${f.vanished || "—"}`, `nouvelles sorties : ${f.appeared || "—"} ; disparues : ${f.vanished || "—"}`];
    return [
      `Dispositivo de som mudou (${what[0]})${hf ? " — fone em Hands-Free" : ""}; a captura reabre sozinha`,
      `Sound device changed (${what[1]})${hf ? " — headset in Hands-Free" : ""}; capture re-opens by itself`,
      `Appareil son modifié (${what[2]})${hf ? " — casque en mains libres" : ""} ; la capture se rouvre seule`,
    ];
  },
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
    `Um provedor de IA está fora${f.headline ? `: ${f.headline}` : ""} — o Assistente de Respostas usa os outros`,
    `An AI provider is unavailable${f.headline ? `: ${f.headline}` : ""} — the Answer Assistant uses the others`,
    `Un fournisseur d’IA est indisponible${f.headline ? ` : ${f.headline}` : ""} — l’Assistant de réponses utilise les autres`,
  ],
  mode_suggestion: () => ["Parece uma entrevista — sugerido trocar o modo", "Looks like an interview — mode switch suggested", "On dirait un entretien — changement de mode suggéré"],
  capture_forced_restart: () => ["A captura de áudio foi reiniciada", "Audio capture was restarted", "La capture audio a été redémarrée"],
  capture_degraded: () => ["A captura de áudio ficou instável", "Audio capture became unstable", "La capture audio est devenue instable"],
  system_audio_call_uncaptured: (f) => [
    `${f.apps || "A chamada"} está tocando em ${f.endpoints || "?"}, que não está sendo capturado (veja a etapa Captura)`,
    `${f.apps || "The call"} is playing on ${f.endpoints || "?"}, which is not being captured (see the Capture stage)`,
    `${f.apps || "L’appel"} joue sur ${f.endpoints || "?"}, non capturé (voir l’étape Capture)`,
  ],
  meeting_abandoned_finalised: (f) => (f.reason === "call_ended" ? [
    `A chamada terminou há ${f.idleMinutes || 30} min — a gravação foi encerrada e salva sozinha`,
    `The call ended ${f.idleMinutes || 30} min ago — the recording was stopped and saved automatically`,
    `L’appel s’est terminé il y a ${f.idleMinutes || 30} min — l’enregistrement a été arrêté et sauvegardé`,
  ] : ["Reunião esquecida aberta foi encerrada sozinha", "A forgotten open meeting was closed automatically", "Une réunion oubliée a été fermée automatiquement"]),
  vault_autosave_committed: (f) => [`Salvo no histórico (${f.files} arquivo(s))`, `Saved to history (${f.files} file(s))`, `Enregistré dans l’historique (${f.files} fichier(s))`],
  vault_autosave_failed: () => ["Não conseguiu salvar no histórico agora (tenta de novo)", "Could not save to history now (will retry)", "Impossible d’enregistrer maintenant (nouvel essai)"],
};

// ---------------------------------------------------------------------------
// Capture checklist: the diagnosis of 2026-09-29, run live, in order. Each item
// is { label, status: ok|warn|error|idle, detail, fix? } — the user reads it
// top to bottom and the first red line is where the audio is being lost.
// ---------------------------------------------------------------------------
const HANDS_FREE = /hands-?free/i;

function captureChecks({ health = {}, recording = false, lastDevice = null } = {}, lang = "pt") {
  const P = (triple) => pick(lang, triple);
  const pctText = (v) => `${Math.round((Number(v) || 0) * 1000) / 10}%`;
  const secs = (msValue) => `${Math.round((msValue || 0) / 1000)} s`;
  const checks = [];
  const idle = !recording;

  // 1. Is the capture process connected at all?
  const connected = !!health.pcSocketUp;
  checks.push({
    label: P(["Programa de captura conectado", "Capture program connected", "Programme de capture connecté"]),
    status: idle ? "idle" : connected ? "ok" : "error",
    detail: connected ? P(["recebendo áudio do computador", "receiving computer audio", "reçoit l’audio de l’ordinateur"]) : P(["não conectado", "not connected", "non connecté"]),
    fix: connected ? null : P([
      "Ele reinicia sozinho em poucos segundos. Se não voltar em 30 s, feche e abra o Even Brain.",
      "It restarts by itself within seconds. If it is not back in 30 s, close and reopen Even Brain.",
      "Il redémarre seul en quelques secondes. S’il ne revient pas en 30 s, fermez et rouvrez Even Brain.",
    ]),
  });

  // 1b. Is ALL the audio arriving? (2026-10-14: 53-79% of it, for two weeks,
  // while every other line here said "ok".)
  if (Number.isFinite(health.audioReceivedPct)) {
    const pct = health.audioReceivedPct;
    checks.push({
      label: P(["Áudio chegando completo", "All the audio is arriving", "Tout l’audio arrive"]),
      status: idle ? "idle" : pct >= 90 ? "ok" : pct >= 75 ? "warn" : "error",
      detail: P([`${pct}% da reunião chegou à transcrição`, `${pct}% of the meeting reached transcription`, `${pct}% de la réunion est arrivé à la transcription`]),
      fix: idle || pct >= 90 ? null : P([
        "Parte da fala nunca chegou ao provedor. Se acontecer de novo, feche e abra o Even Brain e avise — o relatório da reunião mostra quando.",
        "Part of the speech never reached the provider. If it happens again, close and reopen Even Brain and report it — the meeting report shows when.",
        "Une partie de la parole n’est jamais arrivée au fournisseur. Si cela se reproduit, fermez et rouvrez Even Brain et signalez-le.",
      ]),
    });
  }

  // 2. Your microphone.
  const micOk = (Number(health.pcMicPeak) || 0) > 0.003;
  checks.push({
    label: P(["Seu microfone", "Your microphone", "Votre micro"]),
    status: idle ? "idle" : micOk ? "ok" : "warn",
    detail: `${P(["nível", "level", "niveau"])} ${pctText(health.pcMicPeak)}`,
    fix: idle || micOk ? null : P([
      "Sem sinal do microfone. Veja se ele está mudo no Windows ou se o Windows está usando outro microfone.",
      "No signal from the microphone. Check it is not muted in Windows, or that Windows is not using another microphone.",
      "Aucun signal du micro. Vérifiez qu’il n’est pas coupé dans Windows ou que Windows n’en utilise pas un autre.",
    ]),
  });

  // 3. The other people on the call (computer sound / loopback).
  if (health.loopTelemetry) {
    const since = health.loopMsSinceBlock;
    const flowing = Number.isFinite(since) && since < 5000 && health.loopHasBlocks;
    const lost = health.loopback === "lost";
    checks.push({
      label: P(["Som dos outros na chamada (som do computador)", "The others on the call (computer sound)", "Les autres dans l’appel (son de l’ordinateur)"]),
      status: idle ? "idle" : lost ? "error" : flowing ? "ok" : health.loopEverReceived ? "warn" : "idle",
      detail: flowing
        ? `${P(["chegando", "arriving", "arrive"])} · ${pctText(health.pcLoopPeak)}`
        : health.loopEverReceived || lost
          ? P([`sem som há ${secs(since)}`, `no sound for ${secs(since)}`, `aucun son depuis ${secs(since)}`])
          : P(["nada tocando ainda (normal antes da chamada começar)", "nothing playing yet (normal before the call starts)", "rien ne joue encore (normal avant l’appel)"]),
      fix: lost ? pick(lang, ADVICE.systemLost) : null,
    });

    // 3b. Is a call app (Teams, Zoom…) playing, and on a captured output?
    if (health.callKnown) {
      const apps = (health.callApps || []).join(", ");
      const uncaptured = health.callUncaptured || [];
      const endedMin = Math.round((Number(health.callEndedForMs) || 0) / 60000);
      checks.push({
        label: P(["Chamada ativa (Teams, Zoom…)", "Active call (Teams, Zoom…)", "Appel actif (Teams, Zoom…)"]),
        status: idle ? "idle" : health.callActive ? (uncaptured.length ? "error" : "ok") : health.callEndedForMs ? "warn" : "idle",
        detail: health.callActive
          ? (uncaptured.length
            ? P([`${apps} toca em ${uncaptured.join(", ")} — não capturado`, `${apps} plays on ${uncaptured.join(", ")} — not captured`, `${apps} joue sur ${uncaptured.join(", ")} — non capturé`])
            : P([`${apps} tocando numa saída capturada`, `${apps} playing on a captured output`, `${apps} joue sur une sortie capturée`]))
          : health.callEndedForMs
            ? P([`a chamada terminou há ${endedMin} min (a gravação encerra sozinha aos 30 min)`, `the call ended ${endedMin} min ago (recording stops by itself at 30 min)`, `l’appel s’est terminé il y a ${endedMin} min (arrêt automatique à 30 min)`])
            : P(["nenhum app de chamada tocando som (normal em reunião presencial)", "no call app playing sound (normal for an in-person meeting)", "aucune app d’appel ne joue (normal en présentiel)"]),
        fix: health.callActive && uncaptured.length ? P([
          `No Teams, troque o alto-falante para uma saída normal (ou use o microfone do computador, para o fone não entrar em Hands-Free).`,
          `In Teams, switch the speaker to a normal output (or use the computer microphone so the headset does not go Hands-Free).`,
          `Dans Teams, choisissez une sortie normale (ou le micro de l’ordinateur pour que le casque ne passe pas en mains libres).`,
        ]) : null,
      });
    }

    // 4. Which outputs are being listened to.
    const endpoints = health.loopEndpoints || [];
    const failed = health.loopFailedEndpoints || [];
    checks.push({
      label: P(["Saídas de som sendo ouvidas", "Sound outputs being listened to", "Sorties son écoutées"]),
      status: idle ? "idle" : failed.length ? "warn" : "ok",
      detail: endpoints.join(" · ") || "—",
      fix: failed.length ? P([
        `Não foi possível ouvir: ${failed.join(", ")}. Se o Teams tocar nessa saída, o som dos outros não será capturado — escolha outra saída ou o microfone do computador no Teams.`,
        `Could not listen to: ${failed.join(", ")}. If Teams plays there, the others will not be captured — pick another output, or the computer microphone, in Teams.`,
        `Impossible d’écouter : ${failed.join(", ")}. Si Teams joue là, les autres ne seront pas capturés — choisissez une autre sortie, ou le micro de l’ordinateur, dans Teams.`,
      ]) : null,
    });

    // 5. Bluetooth headset in Hands-Free (phone-quality) mode.
    const handsFreeOpen = endpoints.some((name) => HANDS_FREE.test(name));
    const handsFreeFailed = failed.some((name) => HANDS_FREE.test(name));
    const recentSwitch = lastDevice && lastDevice.fields && lastDevice.fields.handsFree;
    if (handsFreeOpen || handsFreeFailed || recentSwitch) {
      checks.push({
        label: P(["Fone Bluetooth em modo Hands-Free", "Bluetooth headset in Hands-Free mode", "Casque Bluetooth en mode mains libres"]),
        status: handsFreeFailed ? "error" : "warn",
        detail: handsFreeFailed
          ? P(["o fone mudou de modo e essa saída não pôde ser capturada", "the headset switched mode and that output could not be captured", "le casque a changé de mode et cette sortie n’a pas pu être capturée"])
          : P(["o fone mudou de modo (o Teams está usando o microfone dele); a captura já inclui a saída nova", "the headset switched mode (Teams is using its microphone); capture already includes the new output", "le casque a changé de mode (Teams utilise son micro) ; la capture inclut déjà la nouvelle sortie"]),
        fix: P([
          "Para evitar: no Teams, use o microfone do computador ou da câmera. Assim o fone fica em estéreo e nada muda no meio da reunião.",
          "To avoid it: in Teams, use the computer or camera microphone. The headset then stays in stereo and nothing changes mid-meeting.",
          "Pour l’éviter : dans Teams, utilisez le micro de l’ordinateur ou de la caméra. Le casque reste en stéréo.",
        ]),
      });
    }
  }
  return checks;
}

function eventText(name, fields, lang) {
  const builder = EVENTS[name];
  if (!builder) return null;
  try { return pick(lang, builder(fields || {}, lang)); } catch { return null; }
}

function sourceLabel(source, lang) {
  return SOURCES[source] ? pick(lang, SOURCES[source]) : source;
}

module.exports = { EXPLAIN, ADVICE, pick, eventText, sourceLabel, providerName, cause, captureChecks };

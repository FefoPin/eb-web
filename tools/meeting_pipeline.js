"use strict";

// Live view of the meeting pipeline, stage by stage:
//
//   capture -> voice gate -> STT provider -> text filters -> transcript -> copilot
//
// Why this exists: every meeting failure so far was diagnosed by grepping
// ~/.openclaw/logs/g2-command-center-provider.log after the fact. On
// 2026-09-23 the voice gate flapped 304 times and Soniox went mute for a minute,
// and the only live signal was a transcript that "felt" choppy. This module
// keeps the same events in memory, grouped by the stage that emitted them, so
// the dashboard can show which box is unhealthy while it is happening.
//
// It never owns state. The provider hands it live snapshots (health, routing,
// VAD) at read time; the monitor only adds the recent-event history and rates.
// Every string it returns is already in the cockpit's language (pt/en/fr).

const plain = require("./meeting_pipeline_plain");

const STAGES = ["capture", "gate", "stt", "filters", "transcript", "copilot"];

// Event name -> stage. Checked in order; first match wins.
const STAGE_RULES = [
  [/^(capture_|audio_|pcm_|system_audio_|meeting_abandoned|meeting_started)/, "capture"],
  [/^vad_/, "gate"],
  [/^(streaming_stt_|stt_|provider_)/, "stt"],
  [/^transcript_segment_(suppressed|sanitized|not_committed)|hallucination/, "filters"],
  [/^(transcript_|meeting_saved|vault_autosave)/, "transcript"],
  [/^(qa_|interview|copilot_|mode_suggestion|ai_provider_|cue)/, "copilot"],
];

const WARN_EVENTS = /cooldown|demoted|degraded|suppressed|sanitized|not_committed|slow|forced_restart|abandoned|closed|mode_suggestion|system_audio_lost|call_uncaptured|device_change/;
const ERROR_EVENTS = /failed|error|unreadable/;

// High-volume events worth counting but not worth showing one row each.
const QUIET_EVENTS = new Set(["vad_speech_start", "vad_speech_end", "vad_speech_resumed", "transcript_committed", "copilot_output"]);

// Sparkline shape: 20 buckets of 15 s = the last 5 minutes.
const SERIES_BUCKETS = 20;
const SERIES_BUCKET_MS = 15_000;

// ---------------------------------------------------------------------------
// Strings. key -> [pt, en, fr]. Functions receive the values to interpolate.
// ---------------------------------------------------------------------------
const STR = {
  capture: ["Captura de áudio", "Audio capture", "Capture audio"],
  gate: ["Filtro de voz", "Voice gate", "Filtre vocal"],
  stt: ["Transcrição (STT)", "Speech to text", "Transcription (STT)"],
  filters: ["Filtros de texto", "Text filters", "Filtres de texte"],
  transcript: ["Transcrição", "Transcript", "Transcription"],
  copilot: ["Assistente de Respostas", "Answer Assistant", "Assistant de réponses"],
  filtersSub: ["alucinação · repetição · eco", "hallucination · repetition · echo", "hallucination · répétition · écho"],
  gateOpen: ["aberto · fala", "open · speech", "ouvert · parole"],
  gateClosed: ["fechado · silêncio", "closed · silence", "fermé · silence"],
  mic: ["Microfone", "Microphone", "Micro"],
  loop: ["Loopback (remoto)", "Loopback (remote)", "Loopback (distant)"],
  lastPacket: ["Último pacote", "Last packet", "Dernier paquet"],
  forcedRestarts: ["Reinícios forçados", "Forced restarts", "Redémarrages forcés"],
  crashRestarts: ["Quedas da captura", "Capture crashes", "Plantages de capture"],
  closesMin: ["Cortes (1 min)", "Cuts (1 min)", "Coupures (1 min)"],
  resumesMin: ["Pausas recuperadas (1 min)", "Pauses recovered (1 min)", "Pauses récupérées (1 min)"],
  opensTotal: ["Falas detectadas (sessão)", "Speech turns (session)", "Prises de parole (session)"],
  noiseFloor: ["Piso de ruído", "Noise floor", "Plancher de bruit"],
  openThreshold: ["Limiar de abertura", "Open threshold", "Seuil d’ouverture"],
  gatedRatio: ["Fração descartada", "Share gated out", "Part filtrée"],
  speechNoText: ["Fala sem texto", "Speech without text", "Parole sans texte"],
  switches10: ["Trocas (10 min)", "Switches (10 min)", "Changements (10 min)"],
  reconnects: ["Reconexões", "Reconnects", "Reconnexions"],
  lastError: ["Último erro", "Last error", "Dernière erreur"],
  lastPartial: ["Último parcial", "Last partial", "Dernier partiel"],
  connectLatency: ["Latência de conexão", "Connect latency", "Latence de connexion"],
  textLag: ["Atraso do texto (fala → tela)", "Text delay (speech → screen)", "Retard du texte (parole → écran)"],
  textLagHigh: [(s) => `O texto está chegando ~${s} s depois da fala.`, (s) => `Text is arriving ~${s} s after the speech.`, (s) => `Le texte arrive ~${s} s après la parole.`],
  connectedFor: ["Conectado há", "Connected for", "Connecté depuis"],
  suppressed5: ["Descartados (5 min)", "Suppressed (5 min)", "Écartés (5 min)"],
  sanitized5: ["Limpos (5 min)", "Cleaned (5 min)", "Nettoyés (5 min)"],
  notCommitted5: ["Não gravados (5 min)", "Not committed (5 min)", "Non enregistrés (5 min)"],
  suppressionRate: ["Taxa de descarte", "Suppression rate", "Taux d’écart"],
  segMin: ["Trechos (1 min)", "Segments (1 min)", "Segments (1 min)"],
  segTotal: ["Trechos (sessão)", "Segments (session)", "Segments (session)"],
  words: ["Palavras (sessão)", "Words (session)", "Mots (session)"],
  wpm: ["Palavras/min (1 min)", "Words/min (1 min)", "Mots/min (1 min)"],
  lastSeg: ["Último trecho", "Last segment", "Dernier segment"],
  strategy: ["Estratégia", "Strategy", "Stratégie"],
  outputs: ["Saídas (sessão)", "Outputs (session)", "Sorties (session)"],
  lastOutput: ["Última saída", "Last output", "Dernière sortie"],
  aiDegraded: ["IA degradada (5 min)", "AI degraded (5 min)", "IA dégradée (5 min)"],
  active: ["ativo", "active", "actif"],
  standby: ["reserva", "standby", "réserve"],
  cooldown: ["pausado", "paused", "en pause"],
  missingKey: ["sem chave", "no key", "sans clé"],
  noProvider: ["Nenhum provedor conectado.", "No provider connected.", "Aucun fournisseur connecté."],
  suggestion: ["Parece uma entrevista: troque o modo.", "Looks like an interview: switch the mode.", "On dirait un entretien : changez de mode."],
  aiDeg: ["Provedor de IA degradado.", "AI provider degraded.", "Fournisseur d’IA dégradé."],
  captureDown: ["Nenhum áudio chegou nos últimos segundos.", "No audio arrived in the last few seconds.", "Aucun audio reçu ces dernières secondes."],
  captureDeg: ["Captura degradada.", "Capture degraded.", "Capture dégradée."],
  callUncaptured: [
    (a, e) => `${a} está tocando em ${e}, que não está sendo capturado — o som dos outros não será transcrito.`,
    (a, e) => `${a} is playing on ${e}, which is not being captured — the others will not be transcribed.`,
    (a, e) => `${a} joue sur ${e}, non capturé — les autres ne seront pas transcrits.`,
  ],
  systemLost: [
    (s) => `O som dos outros participantes parou de chegar há ${s} s. Seu microfone continua sendo transcrito.`,
    (s) => `The other participants' audio stopped arriving ${s} s ago. Your microphone is still transcribed.`,
    (s) => `Le son des autres participants n’arrive plus depuis ${s} s. Votre micro est toujours transcrit.`,
  ],
  loopSince: ["Som do computador: último bloco", "Computer sound: last block", "Son de l’ordinateur : dernier bloc"],
  loopEndpoints: ["Saídas capturadas", "Outputs captured", "Sorties capturées"],
  loopFailed: ["Saídas que falharam", "Outputs that failed", "Sorties en échec"],
  lastDevice: ["Última troca de dispositivo", "Last device change", "Dernier changement d’appareil"],
  none: ["—", "—", "—"],
  sttStatus: {
    idle: ["parado", "idle", "inactif"],
    live: ["ao vivo", "live", "en direct"],
    connecting: ["conectando", "connecting", "connexion"],
    fallback: ["fallback", "fallback", "repli"],
    closed: ["fechado", "closed", "fermé"],
  },
  strategies: {
    general_hints: ["respostas e dicas", "answers and hints", "réponses et conseils"],
    candidate_answer: ["respostas do candidato", "candidate answers", "réponses du candidat"],
    interviewer_question: ["perguntas do entrevistador", "interviewer questions", "questions du recruteur"],
  },
  gateFlap: [(n) => `${n} cortes/min: a fala pode estar sendo picotada.`, (n) => `${n} cuts/min: speech may be getting chopped.`, (n) => `${n} coupures/min : la parole est peut-être hachée.`],
  noTextFor: [(s) => `Fala enviada há ${s} s sem texto de volta.`, (s) => `Speech sent for ${s} s with no text back.`, (s) => `Parole envoyée depuis ${s} s sans texte en retour.`],
  fallback: [(r) => `Em fallback: ${r}.`, (r) => `On fallback: ${r}.`, (r) => `En repli : ${r}.`],
  fallbackSub: [(p) => `fallback · ${p}`, (p) => `fallback · ${p}`, (p) => `repli · ${p}`],
  suppressedShare: [(p) => `${p}% dos trechos descartados nos últimos 5 min.`, (p) => `${p}% of segments suppressed in the last 5 min.`, (p) => `${p}% des segments écartés ces 5 dernières min.`],
  talkingNoText: [(s) => `Alguém está falando e nada entra há ${s} s.`, (s) => `Someone is talking and nothing has been committed for ${s} s.`, (s) => `Quelqu’un parle et rien n’est enregistré depuis ${s} s.`],
  ago: [(s) => `há ${s}`, (s) => `${s} ago`, (s) => `il y a ${s}`],
  paused: [(s, c) => `pausado ${s}${c ? ` · ${c}` : ""}`, (s, c) => `paused ${s}${c ? ` · ${c}` : ""}`, (s, c) => `en pause ${s}${c ? ` · ${c}` : ""}`],
};

const LANG_INDEX = { pt: 0, en: 1, fr: 2 };

function makeL(language) {
  const i = LANG_INDEX[language] ?? 0;
  const L = (key, ...args) => {
    const entry = STR[key];
    if (!entry) return key;
    const value = entry[i];
    return typeof value === "function" ? value(...args) : value;
  };
  L.strategy = (id) => (STR.strategies[id] ? STR.strategies[id][i] : id || "—");
  L.sttStatus = (id) => (STR.sttStatus[id] ? STR.sttStatus[id][i] : id || "—");
  return L;
}

function stageOf(name) {
  for (const [pattern, stage] of STAGE_RULES) if (pattern.test(name)) return stage;
  return null;
}

function levelOf(name) {
  if (ERROR_EVENTS.test(name)) return "error";
  if (WARN_EVENTS.test(name)) return "warn";
  return "info";
}

function ms(value) {
  const n = typeof value === "number" ? value : Date.parse(value || "");
  return Number.isFinite(n) ? n : null;
}

/** "12 s", "3 min", "1 h 04" */
function duration(msValue) {
  if (msValue == null || !Number.isFinite(msValue)) return "—";
  const s = Math.max(0, Math.round(msValue / 1000));
  if (s < 90) return `${s} s`;
  const m = Math.floor(s / 60);
  if (m < 90) return `${m} min`;
  return `${Math.floor(m / 60)} h ${String(m % 60).padStart(2, "0")}`;
}

function summarize(event) {
  const skip = new Set(["event", "time", "text"]);
  return Object.entries(event)
    .filter(([key, value]) => !skip.has(key) && value !== undefined && value !== null && value !== "")
    .map(([key, value]) => `${key}=${typeof value === "object" ? JSON.stringify(value) : String(value)}`)
    .join(" ")
    .slice(0, 300);
}

function countWords(text) {
  return String(text || "").trim().split(/\s+/).filter(Boolean).length;
}

class PipelineMonitor {
  constructor(options = {}) {
    this.maxEvents = options.maxEvents || 800;
    this.now = options.now || (() => Date.now());
    this.reset();
  }

  reset(sessionId = null) {
    this.sessionId = sessionId;
    this.events = [];
    this.clearCounters();
  }

  clearCounters() {
    // Timestamps per event name, for rates. Bounded to the last 10 minutes.
    this.times = new Map();
    this.counts = new Map();
    this.wordTimes = []; // [at, words] of committed segments, last 10 minutes
    this.words = 0;
    this.lastCommitted = null;
    this.lastConnect = null;
    // Which STT provider was live, and from when: drawn as a band on the timeline.
    this.providerSpans = [];
  }

  /**
   * A new meeting started. Rates and totals restart; the event history is kept
   * (with a marker) so the previous meeting's trouble is still visible.
   */
  startSession(sessionId) {
    this.sessionId = sessionId;
    this.sessionStartedAt = this.now();
    this.clearCounters();
    this.record({ event: "meeting_started", session: sessionId });
  }

  /** Feed one event (the same object logEvent writes). Never throws. */
  record(event) {
    try {
      const name = String(event?.event || "");
      const stage = stageOf(name);
      if (!stage) return;
      // Our own clock, not the event's `time`: rates must never see an
      // out-of-order or future timestamp.
      const at = this.now();
      this.counts.set(name, (this.counts.get(name) || 0) + 1);
      const list = this.times.get(name) || [];
      list.push(at);
      while (list.length && at - list[0] > 10 * 60_000) list.shift();
      this.times.set(name, list);
      if (name === "transcript_committed") {
        const words = countWords(event.text);
        this.words += words;
        this.wordTimes.push([at, words]);
        while (this.wordTimes.length && at - this.wordTimes[0][0] > 10 * 60_000) this.wordTimes.shift();
        this.lastCommitted = { at, text: String(event.text || "").slice(0, 200), provider: event.provider || null };
      }
      if (name === "streaming_stt_connected") {
        this.lastConnect = { at, provider: event.provider || null, latencyMs: Number(event.latencyMs) || null };
        const open = this.providerSpans[this.providerSpans.length - 1];
        if (open && open.end == null) open.end = at;
        this.providerSpans.push({ provider: event.provider || "?", start: at, end: null });
        if (this.providerSpans.length > 50) this.providerSpans.shift();
      }
      if (name === "streaming_stt_closed" || name === "streaming_stt_demoted_to_fallback") {
        const open = this.providerSpans[this.providerSpans.length - 1];
        if (open && open.end == null) open.end = at;
      }
      if (QUIET_EVENTS.has(name)) return;
      const fields = {};
      for (const [key, value] of Object.entries(event)) {
        if (key !== "event" && key !== "time" && key !== "text" && (typeof value !== "object" || value === null)) fields[key] = value;
      }
      this.events.push({ at, stage, name, level: levelOf(name), detail: summarize(event), fields });
      if (this.events.length > this.maxEvents) this.events.splice(0, this.events.length - this.maxEvents);
    } catch {
      // Observability must never break the pipeline it observes.
    }
  }

  /** How many `name` events happened in the last `windowMs`. */
  rate(name, windowMs = 60_000) {
    const now = this.now();
    return (this.times.get(name) || []).filter((at) => now - at <= windowMs).length;
  }

  /** The most recent recorded event called `name`, or null. */
  lastEvent(name) {
    for (let i = this.events.length - 1; i >= 0; i -= 1) if (this.events[i].name === name) return this.events[i];
    return null;
  }

  lastAt(name) {
    const list = this.times.get(name);
    return list && list.length ? list[list.length - 1] : null;
  }

  count(name) {
    return this.counts.get(name) || 0;
  }

  /** Event counts per 15 s bucket over the last 5 minutes, oldest first. */
  series(name) {
    const now = this.now();
    const buckets = new Array(SERIES_BUCKETS).fill(0);
    for (const at of this.times.get(name) || []) {
      const index = SERIES_BUCKETS - 1 - Math.floor((now - at) / SERIES_BUCKET_MS);
      if (index >= 0 && index < SERIES_BUCKETS) buckets[index] += 1;
    }
    return buckets;
  }

  wordSeries() {
    const now = this.now();
    const buckets = new Array(SERIES_BUCKETS).fill(0);
    for (const [at, words] of this.wordTimes) {
      const index = SERIES_BUCKETS - 1 - Math.floor((now - at) / SERIES_BUCKET_MS);
      if (index >= 0 && index < SERIES_BUCKETS) buckets[index] += words;
    }
    return buckets;
  }

  /**
   * Build the view. `live` is read by the provider at call time:
   * { language, recording, sessionId, startedAt, mode, modeLabel, health,
   *   routing, vad, copilot: { strategy, outputs, lastOutputAt, suggestion } }
   */
  snapshot(live = {}) {
    const L = makeL(live.language);
    const now = this.now();
    const health = live.health || {};
    const routing = live.routing || {};
    const streaming = routing.streaming || {};
    const vad = live.vad || {};
    const recording = !!live.recording;
    const age = (at) => (at ? Math.max(0, now - at) : null);
    const ago = (at) => (at ? L("ago", duration(age(at))) : L("none"));
    const status = (warn, error) => (!recording ? "idle" : error ? "error" : warn ? "warn" : "ok");
    const pct = (value) => (value != null && Number.isFinite(value) ? `${Math.round(value * 1000) / 10}%` : L("none"));

    // --- capture -----------------------------------------------------------
    const msSinceAudio = health.msSinceAudioPacket;
    const captureDown = recording && (health.capture === "down" || health.pcm === "stalled" || (msSinceAudio != null && msSinceAudio > 5000));
    // The system-audio (other people on the call) lane. "lost" = it HAD been
    // arriving in this meeting and stopped — the 2026-09-28 failure.
    const systemLost = recording && health.loopback === "lost";
    const callUncaptured = recording && health.loopback === "call_uncaptured";
    // Only a device change during THIS meeting counts: the event history is
    // kept across meetings on purpose, and yesterday's Hands-Free switch must
    // not raise a warning today.
    const meetingStartAt = this.sessionStartedAt;
    const deviceEvent = this.lastEvent("capture_device_change");
    const lastDevice = deviceEvent && (!meetingStartAt || deviceEvent.at >= meetingStartAt) ? deviceEvent : null;
    const capture = {
      id: "capture",
      title: L("capture"),
      subtitle: health.audioSource || L("none"),
      status: status(health.degraded || (health.forcedRestarts || 0) > 0, captureDown || systemLost || callUncaptured),
      reason: captureDown ? L("captureDown")
        : systemLost ? L("systemLost", Math.round((health.loopMsSinceBlock || 0) / 1000))
          : callUncaptured ? L("callUncaptured", (health.callApps || []).join(", ") || "?", (health.callUncaptured || []).join(", ") || "?")
          : health.degraded ? L("captureDeg") : "",
      kpi: `${pct(health.pcMicPeak)} · ${pct(health.pcLoopPeak)}`,
      levels: { mic: Math.min(1, Number(health.pcMicPeak) || 0), loop: Math.min(1, Number(health.pcLoopPeak) || 0) },
      metrics: [
        [L("mic"), pct(health.pcMicPeak)],
        [L("loop"), pct(health.pcLoopPeak)],
        [L("loopSince"), health.loopMsSinceBlock != null ? duration(health.loopMsSinceBlock) : L("none")],
        [L("loopEndpoints"), (health.loopEndpoints || []).join(" · ") || L("none")],
        [L("loopFailed"), (health.loopFailedEndpoints || []).join(" · ") || L("none")],
        [L("lastDevice"), lastDevice ? `${ago(lastDevice.at)} · ${lastDevice.fields.handsFree ? "Hands-Free" : lastDevice.fields.kind || ""}` : L("none")],
        [L("lastPacket"), msSinceAudio != null ? `${Math.round(msSinceAudio / 100) / 10} s` : L("none")],
        [L("forcedRestarts"), String(health.forcedRestarts || 0)],
        [L("crashRestarts"), String(health.crashRestarts || 0)],
      ],
      checks: plain.captureChecks({ health, recording, lastDevice }, Object.keys(LANG_INDEX).includes(live.language) ? live.language : "pt"),
    };

    // --- voice gate ----------------------------------------------------------
    const closesPerMin = this.rate("vad_speech_end");
    const resumesPerMin = this.rate("vad_speech_resumed");
    const gateFlapping = closesPerMin >= 10;
    const gate = {
      id: "gate",
      title: L("gate"),
      subtitle: vad.open ? L("gateOpen") : L("gateClosed"),
      status: status(gateFlapping, false),
      reason: gateFlapping ? L("gateFlap", closesPerMin) : "",
      kpi: `${closesPerMin} / min`,
      live: !!vad.open,
      series: this.series("vad_speech_start"),
      metrics: [
        [L("closesMin"), String(closesPerMin)],
        [L("resumesMin"), String(resumesPerMin)],
        [L("opensTotal"), String(this.count("vad_speech_start"))],
        [L("noiseFloor"), vad.noiseFloor != null ? String(vad.noiseFloor) : L("none")],
        [L("openThreshold"), vad.openThreshold != null ? String(vad.openThreshold) : L("none")],
        [L("gatedRatio"), vad.gatedRatio != null ? `${Math.round(vad.gatedRatio * 100)}%` : L("none")],
      ],
    };

    // --- STT ---------------------------------------------------------------
    const lastSpeech = ms(streaming.lastSpeechSentAt);
    const lastPartial = ms(streaming.lastPartialAt);
    const lastText = ms(streaming.lastTranscriptAt) || lastPartial;
    // Only while someone is still talking: once speech stops, a stale gap
    // would otherwise sit on screen as "no text for 30 s" forever.
    const speechRecent = lastSpeech && now - lastSpeech < 5000;
    const speechWithoutTextMs = speechRecent && (!lastText || lastSpeech > lastText) && streaming.connectedAt
      ? Math.max(0, lastSpeech - Math.max(lastText || 0, ms(streaming.connectedAt) || 0))
      : 0;
    const sttLive = streaming.status === "live";
    const sttError = recording && ((!sttLive && streaming.status !== "fallback") || speechWithoutTextMs >= 25_000);
    // Smoothed speech-to-screen delay reported by the provider. Soniox is
    // normally well under a second; 3 s sustained is worth a yellow box.
    const textLagMs = Number.isFinite(streaming.textLagAvgMs) ? streaming.textLagAvgMs : null;
    const textLagHigh = sttLive && textLagMs != null && textLagMs >= 3000;
    const sttWarn = streaming.status === "fallback" || speechWithoutTextMs >= 10_000 || textLagHigh || this.rate("streaming_stt_cooldown", 5 * 60_000) > 0;
    const cooldowns = streaming.cooldowns || {};
    const providers = (streaming.providerOrder || []).map((id) => {
      const cd = cooldowns[id];
      const remaining = cd && cd.remainingMs > 0 ? cd.remainingMs : 0;
      const active = sttLive && streaming.provider === id;
      const configured = routing[`${id === "openai-realtime" ? "openaiRealtime" : id}Configured`];
      const state = active ? "active" : remaining ? "cooldown" : configured === false ? "missing_key" : "standby";
      return {
        id,
        active,
        state,
        label: { active: L("active"), cooldown: L("cooldown"), missing_key: L("missingKey"), standby: L("standby") }[state],
        detail: remaining ? L("paused", duration(remaining), cd.cause || "") : "",
      };
    });
    const stt = {
      id: "stt",
      title: L("stt"),
      subtitle: sttLive ? `${streaming.provider} · ${streaming.model || ""}` : streaming.status === "fallback" ? L("fallbackSub", routing.fallbackProvider || "batch") : L.sttStatus(streaming.status),
      status: status(sttWarn, sttError),
      reason: speechWithoutTextMs >= 10_000
        ? L("noTextFor", Math.round(speechWithoutTextMs / 1000))
        : streaming.status === "fallback" ? L("fallback", streaming.fallbackReason || "—")
          : recording && !sttLive ? L("noProvider")
            : textLagHigh ? L("textLagHigh", Math.round(textLagMs / 100) / 10) : "",
      kpi: sttLive ? String(streaming.provider) : L.sttStatus(streaming.status),
      series: this.series("transcript_committed"),
      metrics: [
        [L("textLag"), textLagMs != null ? `${Math.round(textLagMs / 100) / 10} s` : L("none")],
        [L("speechNoText"), `${Math.round(speechWithoutTextMs / 1000)} s`],
        [L("lastPartial"), ago(lastPartial)],
        [L("connectedFor"), streaming.connectedAt ? duration(age(ms(streaming.connectedAt))) : L("none")],
        [L("connectLatency"), this.lastConnect && this.lastConnect.latencyMs ? `${Math.round(this.lastConnect.latencyMs / 100) / 10} s` : L("none")],
        [L("switches10"), String(this.rate("streaming_stt_connected", 10 * 60_000))],
        [L("reconnects"), String(streaming.reconnects || 0)],
        [L("lastError"), streaming.lastError ? String(streaming.lastError).slice(0, 80) : L("none")],
      ],
      providers,
    };

    // --- filters -------------------------------------------------------------
    const suppressed5 = this.rate("transcript_segment_suppressed", 5 * 60_000);
    const committed5 = this.rate("transcript_committed", 5 * 60_000);
    const suppressionRatio = suppressed5 + committed5 ? suppressed5 / (suppressed5 + committed5) : 0;
    const suppressionPct = Math.round(suppressionRatio * 100);
    const filters = {
      id: "filters",
      title: L("filters"),
      subtitle: L("filtersSub"),
      status: status(suppressionRatio >= 0.15 && suppressed5 >= 3, suppressionRatio >= 0.4 && suppressed5 >= 5),
      reason: suppressed5 >= 3 && suppressionRatio >= 0.15 ? L("suppressedShare", suppressionPct) : "",
      kpi: `${suppressionPct}%`,
      series: this.series("transcript_segment_suppressed"),
      metrics: [
        [L("suppressed5"), String(suppressed5)],
        [L("sanitized5"), String(this.rate("transcript_segment_sanitized", 5 * 60_000))],
        [L("notCommitted5"), String(this.rate("transcript_segment_not_committed", 5 * 60_000))],
        [L("suppressionRate"), `${suppressionPct}%`],
      ],
    };

    // --- transcript ------------------------------------------------------------
    const lastCommitAt = this.lastAt("transcript_committed");
    const quietFor = age(lastCommitAt);
    const speakingNow = recording && lastSpeech && now - lastSpeech < 5000;
    const wordsLastMinute = this.wordTimes.filter(([at]) => now - at <= 60_000).reduce((sum, [, w]) => sum + w, 0);
    const transcript = {
      id: "transcript",
      title: L("transcript"),
      subtitle: `${this.words} · ${wordsLastMinute}/min`,
      quote: this.lastCommitted ? this.lastCommitted.text : "",
      status: status(speakingNow && quietFor != null && quietFor > 20_000, speakingNow && quietFor != null && quietFor > 45_000),
      reason: speakingNow && quietFor > 20_000 ? L("talkingNoText", Math.round(quietFor / 1000)) : "",
      kpi: `${wordsLastMinute} / min`,
      series: this.wordSeries(),
      metrics: [
        [L("words"), String(this.words)],
        [L("wpm"), String(wordsLastMinute)],
        [L("segMin"), String(this.rate("transcript_committed"))],
        [L("segTotal"), String(this.count("transcript_committed"))],
        [L("lastSeg"), ago(lastCommitAt)],
      ],
    };

    // --- copilot ---------------------------------------------------------------
    const cp = live.copilot || {};
    const aiDegraded = this.rate("ai_provider_degraded", 5 * 60_000);
    const copilot = {
      id: "copilot",
      title: L("copilot"),
      subtitle: live.modeLabel || live.mode || L("none"),
      status: status(aiDegraded > 0 || !!cp.suggestion, false),
      reason: cp.suggestion ? L("suggestion") : aiDegraded ? L("aiDeg") : "",
      kpi: String(cp.outputs || 0),
      series: this.series("copilot_output"),
      metrics: [
        [L("strategy"), L.strategy(cp.strategy)],
        [L("outputs"), String(cp.outputs || 0)],
        [L("lastOutput"), ago(cp.lastOutputAt)],
        [L("aiDegraded"), String(aiDegraded)],
      ],
    };

    const nodes = [capture, gate, stt, filters, transcript, copilot];

    // Plain language on top of the technical view: what the stage is, what to
    // do when it is not green, and a subtitle without internal identifiers. The
    // technical subtitle is kept as its own row for when it is needed.
    const lang = Object.keys(LANG_INDEX).includes(live.language) ? live.language : "pt";
    const plainSub = {
      capture: plain.sourceLabel(health.audioSource, lang) || L("none"),
      stt: sttLive
        ? plain.pick(lang, [`${plain.providerName(streaming.provider)} transcrevendo`, `${plain.providerName(streaming.provider)} transcribing`, `${plain.providerName(streaming.provider)} transcrit`])
        : streaming.status === "fallback"
          ? plain.pick(lang, ["modo reserva (mais lento)", "backup mode (slower)", "mode de secours (plus lent)"])
          : plain.pick(lang, ["nenhum provedor ativo", "no active provider", "aucun fournisseur actif"]),
      filters: plain.pick(lang, ["remove texto inventado e repetido", "removes invented and repeated text", "retire le texte inventé et répété"]),
      transcript: plain.pick(lang, [`${this.words} palavras · ${wordsLastMinute} por minuto`, `${this.words} words · ${wordsLastMinute} per minute`, `${this.words} mots · ${wordsLastMinute} par minute`]),
    };
    for (const node of nodes) {
      node.explain = plain.pick(lang, plain.EXPLAIN[node.id]);
      if (plainSub[node.id] && plainSub[node.id] !== node.subtitle) {
        node.metrics.push([plain.pick(lang, ["Nome técnico", "Technical name", "Nom technique"]), node.subtitle]);
        node.subtitle = plainSub[node.id];
      }
      if (systemLost && (node.id === "capture" || node.id === "stt")) {
        // The remote side is missing from the audio. Point at the real layer:
        // on 2026-09-28 the STT "stalls" this causes looked like a provider
        // problem and cost 44 pointless provider switches.
        node.advice = plain.pick(lang, node.id === "capture" ? plain.ADVICE.systemLost : plain.ADVICE.sttWhileSystemLost);
        if (node.id === "stt" && node.status === "ok") node.status = "warn";
        continue;
      }
      if (node.status === "warn" || node.status === "error") {
        node.advice = node.id === "copilot"
          ? plain.pick(lang, cp.suggestion ? plain.ADVICE.copilotSuggestion : plain.ADVICE.copilotAi)
          : node.id === "stt" && !node.reason
            // Yellow only because a provider was paused in the last minutes.
            ? plain.pick(lang, ["Houve uma troca de provedor há pouco, e a transcrição já voltou. Nada a fazer.", "A provider was switched recently and transcription is back. Nothing to do.", "Un fournisseur a été changé récemment et la transcription est revenue. Rien à faire."])
            : plain.pick(lang, plain.ADVICE[node.id]);
      }
    }
    // Manual control of the transcription provider (the user's override).
    stt.controls = {
      recording,
      pin: live.manualPin || null,
      current: sttLive ? streaming.provider : null,
      options: providers.map((p) => ({ id: p.id, name: plain.providerName(p.id), state: p.state, label: p.label, detail: p.detail })),
    };
    // An edge "flows" when its downstream stage produced something recently.
    const flowing = {
      "capture>gate": recording && msSinceAudio != null && msSinceAudio < 3000,
      "gate>stt": recording && !!vad.open,
      "stt>filters": recording && lastText != null && now - lastText < 5000,
      "filters>transcript": recording && quietFor != null && quietFor < 5000,
      "transcript>copilot": recording && cp.lastOutputAt && age(cp.lastOutputAt) < 8000,
    };
    const edges = STAGES.slice(0, -1).map((from, index) => {
      const to = STAGES[index + 1];
      return { from, to, flowing: !!flowing[`${from}>${to}`] };
    });
    const alerts = nodes.filter((node) => node.reason && node.status !== "ok" && node.status !== "idle")
      .map((node) => ({ stage: node.id, level: node.status, text: node.reason }));

    // Timeline of the last 10 minutes: warn/error events and provider bands.
    const windowStart = now - 10 * 60_000;
    const timeline = {
      start: windowStart,
      end: now,
      marks: this.events.filter((event) => event.at >= windowStart && event.level !== "info")
        .map((event) => ({ at: event.at, stage: event.stage, level: event.level, name: event.name })),
      providers: this.providerSpans.filter((span) => (span.end ?? now) >= windowStart)
        .map((span) => ({ provider: span.provider, start: Math.max(span.start, windowStart), end: span.end ?? now })),
    };

    return {
      ok: true,
      language: Object.keys(LANG_INDEX).includes(live.language) ? live.language : "pt",
      generatedAt: new Date(now).toISOString(),
      recording,
      sessionId: live.sessionId ?? null,
      startedAt: live.startedAt || null,
      summary: {
        provider: sttLive ? streaming.provider : null,
        words: this.words,
        segments: this.count("transcript_committed"),
        suppressed: this.count("transcript_segment_suppressed"),
        switches: this.count("streaming_stt_connected"),
        problems: this.events.filter((event) => event.level !== "info" && event.at >= windowStart).length,
      },
      nodes,
      edges,
      alerts,
      timeline,
      events: this.events.slice(-200).reverse().map((event) => ({ ...event, plain: plain.eventText(event.name, event.fields, lang) })),
    };
  }
}

module.exports = { PipelineMonitor, stageOf, levelOf, STAGES, duration };

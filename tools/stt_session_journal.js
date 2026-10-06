"use strict";

/**
 * Per-conversation diagnostic journal for the live transcription subsystem.
 *
 * The live Diagnostics drawer answers "what is happening right now". It cannot
 * answer the question that actually matters after a bad meeting: *why did the
 * transcript go wrong, and whose fault was it?* By the time you look, the
 * provider has already reconnected and every gauge reads green.
 *
 * This module keeps the other half: an append-only, meeting-relative timeline of
 * every streaming-STT lifecycle event, per-provider tallies, and — the part that
 * makes it shareable — a classifier that turns a raw socket error into a cause
 * with a plain-language explanation and a fix. "self-signed certificate in
 * certificate chain" is meaningless to the person reading the report; "your
 * corporate proxy is intercepting TLS, point G2_STT_CA_FILE at its root CA" is
 * not.
 *
 * Pure data + pure functions. No I/O, no timers, no side effects: the caller
 * owns the clock (`now`) so tests are deterministic and the whole thing is safe
 * to require from anywhere.
 */

const DEFAULT_MAX_EVENTS = 500;

// ---------------------------------------------------------------------------
// Cause classification
// ---------------------------------------------------------------------------

/**
 * Failure taxonomy.
 *
 * `permanent` means "retrying in a few seconds cannot possibly help" — an
 * account with no credit does not acquire credit because we reconnected. That
 * flag is what stops the fallback ladder from burning a connect timeout on a
 * dead provider once per recovery cycle, which is dead air in the meeting.
 *
 * `cooldownMs` is the minimum time to leave a provider alone after this kind of
 * failure. Transient causes get a short one and grow by backoff at the call
 * site; permanent ones get a long one.
 */
const CAUSES = Object.freeze({
  tls_interception: {
    severity: "critical",
    permanent: false,
    cooldownMs: 60_000,
    en: {
      title: "TLS interception (corporate proxy or antivirus)",
      explain: "The secure connection to the speech provider was re-signed by a middlebox on this network, so Node.js refused it. This hits every provider at once, which is why all three fail together.",
      fix: "Export the corporate root CA and point G2_STT_CA_FILE (or NODE_EXTRA_CA_CERTS) at the .pem file, then restart the provider. On a home/hotspot network the problem disappears on its own.",
    },
    pt: {
      title: "Interceptação de TLS (proxy corporativo ou antivírus)",
      explain: "A conexão segura com o provedor de fala foi reassinada por um equipamento intermediário desta rede, e o Node.js recusou. Isso atinge os três provedores ao mesmo tempo — por isso todos falham juntos.",
      fix: "Exporte a CA raiz corporativa e aponte G2_STT_CA_FILE (ou NODE_EXTRA_CA_CERTS) para o arquivo .pem, depois reinicie o provider. Em rede doméstica ou roteando pelo celular o problema some sozinho.",
    },
  },
  provider_no_credit: {
    severity: "critical",
    permanent: true,
    cooldownMs: 30 * 60_000,
    en: {
      title: "Provider rejected the session: no credit (HTTP 402)",
      explain: "The account behind this provider has no remaining balance, so it refuses the connection before any audio is sent.",
      fix: "Top the account up, or drop the provider from G2_STREAMING_STT_PROVIDERS so it stops being tried.",
    },
    pt: {
      title: "Provedor recusou a sessão: sem crédito (HTTP 402)",
      explain: "A conta desse provedor está sem saldo, então ele recusa a conexão antes de qualquer áudio ser enviado.",
      fix: "Recarregue a conta, ou tire o provedor de G2_STREAMING_STT_PROVIDERS para ele parar de ser tentado.",
    },
  },
  provider_bad_key: {
    severity: "critical",
    permanent: true,
    cooldownMs: 30 * 60_000,
    en: {
      title: "Provider rejected the API key (HTTP 401)",
      explain: "The key was sent but the provider did not accept it — expired, revoked, or from the wrong account.",
      fix: "Replace the credential in System → Configuration & Secrets and reconnect the provider.",
    },
    pt: {
      title: "Provedor recusou a chave de API (HTTP 401)",
      explain: "A chave foi enviada mas o provedor não aceitou — expirada, revogada ou de outra conta.",
      fix: "Troque a credencial em System → Configuration & Secrets e reconecte o provider.",
    },
  },
  provider_forbidden: {
    severity: "critical",
    permanent: true,
    cooldownMs: 30 * 60_000,
    en: {
      title: "Provider refused access to this model (HTTP 403)",
      explain: "The key is valid but is not allowed to use the requested streaming model.",
      fix: "Enable the model on the provider account, or pick a model the key is entitled to.",
    },
    pt: {
      title: "Provedor negou acesso a este modelo (HTTP 403)",
      explain: "A chave é válida mas não tem permissão para o modelo de streaming pedido.",
      fix: "Libere o modelo na conta do provedor, ou escolha um modelo ao qual a chave tem direito.",
    },
  },
  provider_rate_limited: {
    severity: "warning",
    permanent: false,
    cooldownMs: 120_000,
    en: {
      title: "Provider rate limit (HTTP 429)",
      explain: "Too many sessions were opened in a short window. Every reconnect makes this worse, so the reconnect loop can sustain it by itself.",
      fix: "Nothing to do beyond letting it settle; the backoff already spaces the retries out.",
    },
    pt: {
      title: "Limite de requisições do provedor (HTTP 429)",
      explain: "Sessões demais foram abertas em pouco tempo. Cada reconexão piora, então o próprio laço de reconexão consegue se auto-alimentar.",
      fix: "Nada a fazer além de deixar assentar; o backoff já espaça as tentativas.",
    },
  },
  provider_outage: {
    severity: "warning",
    permanent: false,
    cooldownMs: 60_000,
    en: {
      title: "Provider-side error (HTTP 5xx)",
      explain: "The provider accepted the request and then failed on its own side. Nothing local is wrong.",
      fix: "Wait it out — the fallback ladder covers the meeting meanwhile.",
    },
    pt: {
      title: "Erro do lado do provedor (HTTP 5xx)",
      explain: "O provedor aceitou a requisição e falhou por conta própria. Não há nada errado localmente.",
      fix: "Aguardar — a escada de fallback cobre a reunião nesse meio-tempo.",
    },
  },
  connect_timeout: {
    severity: "warning",
    permanent: false,
    cooldownMs: 30_000,
    en: {
      title: "Connection timed out",
      explain: "The socket never finished opening. Usually a firewall that drops outbound WebSocket traffic, or a saturated link.",
      fix: "Check that wss:// to the provider is allowed on this network.",
    },
    pt: {
      title: "Tempo esgotado ao conectar",
      explain: "O socket nunca terminou de abrir. Normalmente é firewall bloqueando WebSocket de saída, ou link saturado.",
      fix: "Verifique se wss:// para o provedor é permitido nesta rede.",
    },
  },
  dns_failure: {
    severity: "warning",
    permanent: false,
    cooldownMs: 30_000,
    en: {
      title: "Provider hostname could not be resolved",
      explain: "DNS failed, so the connection never even started. Typically the machine lost the network or the VPN changed resolvers.",
      fix: "Check connectivity; nothing in the meeting pipeline can work around it.",
    },
    pt: {
      title: "Não foi possível resolver o host do provedor",
      explain: "O DNS falhou, então a conexão nem começou. Em geral a máquina perdeu a rede ou a VPN trocou os resolvers.",
      fix: "Verifique a conectividade; nada no pipeline da reunião contorna isso.",
    },
  },
  network_drop: {
    severity: "warning",
    permanent: false,
    cooldownMs: 20_000,
    en: {
      title: "Connection dropped mid-stream",
      explain: "The socket closed abnormally while audio was flowing — Wi-Fi roaming, VPN reconnect, or the provider hanging up.",
      fix: "Already finalized speech is committed before the socket goes, so at most the utterance in flight is affected.",
    },
    pt: {
      title: "Conexão caiu no meio do stream",
      explain: "O socket fechou de forma anormal com áudio em trânsito — troca de Wi-Fi, reconexão de VPN, ou o provedor desligando.",
      fix: "O que o provedor já tinha finalizado é gravado antes do socket cair, então no máximo a fala em trânsito é afetada.",
    },
  },
  provider_idle_timeout: {
    severity: "info",
    permanent: false,
    cooldownMs: 15_000,
    en: {
      title: "Provider closed an idle stream",
      explain: "The provider hung up because it went too long without receiving audio. The voice gate only forwards speech, so a long silent stretch can look idle from the provider's side.",
      fix: "Handled automatically: the gate sends periodic digital silence and the stream is re-established.",
    },
    pt: {
      title: "Provedor fechou um stream ocioso",
      explain: "O provedor desligou por ficar tempo demais sem receber áudio. O gate de voz só encaminha fala, então um trecho longo de silêncio parece ociosidade do lado dele.",
      fix: "Tratado automaticamente: o gate envia silêncio digital periódico e o stream é restabelecido.",
    },
  },
  stall_no_text: {
    severity: "warning",
    permanent: false,
    cooldownMs: 15_000,
    en: {
      title: "Provider went quiet while speech was being sent",
      explain: "Real speech was forwarded but the provider returned no text for longer than the stall window, so it was demoted and another one was tried.",
      fix: "First check the report for \"system audio lost\": if the remote side stopped reaching the capture, every provider looks mute and switching does not help. Otherwise it is usually a provider-side hiccup; if it repeats on the same provider, move it down the order.",
    },
    pt: {
      title: "Provedor ficou mudo com fala sendo enviada",
      explain: "Fala real foi encaminhada mas o provedor não devolveu texto por mais tempo que a janela de travamento, então ele foi rebaixado e outro foi tentado.",
      fix: "Primeiro veja se o relatório tem \"áudio do sistema perdido\": se o lado remoto parou de chegar à captura, todo provedor parece mudo e trocar não resolve. Senão, costuma ser soluço do provedor; se repetir no mesmo, rebaixe-o na ordem.",
    },
  },
  key_missing: {
    severity: "warning",
    permanent: true,
    cooldownMs: 10 * 60_000,
    en: {
      title: "No API key configured for this provider",
      explain: "The provider is in the fallback order but has no key, so it is skipped on every attempt.",
      fix: "Add the credential in System → Configuration & Secrets, or remove the provider from the order.",
    },
    pt: {
      title: "Nenhuma chave de API configurada para este provedor",
      explain: "O provedor está na ordem de fallback mas não tem chave, então é pulado em toda tentativa.",
      fix: "Adicione a credencial em System → Configuration & Secrets, ou tire o provedor da ordem.",
    },
  },
  streaming_disabled: {
    severity: "info",
    permanent: true,
    cooldownMs: 60 * 60_000,
    en: {
      title: "Streaming transcription is switched off",
      explain: "G2_STREAMING_STT=0, so the meeting ran on the slower chunked fallback path.",
      fix: "Unset G2_STREAMING_STT to get live streaming back.",
    },
    pt: {
      title: "Transcrição em streaming está desligada",
      explain: "G2_STREAMING_STT=0, então a reunião rodou pelo caminho de fallback em blocos, mais lento.",
      fix: "Remova G2_STREAMING_STT para voltar ao streaming ao vivo.",
    },
  },
  unknown: {
    severity: "warning",
    permanent: false,
    cooldownMs: 30_000,
    en: {
      title: "Unclassified provider failure",
      explain: "The provider failed with a message this system does not recognise yet. The raw text is kept verbatim below.",
      fix: "Share this report — the raw message is the useful part.",
    },
    pt: {
      title: "Falha do provedor não classificada",
      explain: "O provedor falhou com uma mensagem que este sistema ainda não reconhece. O texto bruto está preservado abaixo.",
      fix: "Compartilhe este relatório — a mensagem bruta é a parte útil.",
    },
  },
});

// Ordered most-specific first: a message containing both "402" and "timeout"
// is a payment problem, not a timeout.
const CAUSE_MATCHERS = Object.freeze([
  ["tls_interception", /self[- ]signed certificate|unable to verify the first certificate|unable to get local issuer|UNABLE_TO_VERIFY_LEAF_SIGNATURE|DEPTH_ZERO_SELF_SIGNED_CERT|SELF_SIGNED_CERT_IN_CHAIN|CERT_HAS_EXPIRED|ERR_TLS/i],
  ["key_missing", /key not configured|no api key|missing api key/i],
  ["streaming_disabled", /^disabled$/i],
  // Every provider words "you have not paid" differently, and the cost of missing
  // one is not cosmetic: an unmatched message falls through to `unknown` (30 s) or,
  // once the socket closes behind it, to `network_drop` (20 s) — so a permanently
  // dead account is re-dialled all meeting instead of being parked for 30 minutes.
  // That is exactly what OpenAI Realtime did on 2026-09-11: 555 attempts, 544
  // connects, 70 finals, from an account with no balance.
  //
  // Deepgram : "Unexpected server response: 402"
  // OpenAI   : "You have no credits remaining. Add credits to continue using the API at …"
  //            ("insufficient_quota" / "billing_hard_limit_reached" on the REST paths)
  ["provider_no_credit", /\b402\b|payment required|insufficient (credit|balance|funds)|out of credit|no credits? remaining|add credits|credit balance is too low|insufficient_quota|billing_hard_limit|exceeded your current quota/i],
  ["provider_bad_key", /\b401\b|unauthorized|invalid[_ ]api[_ ]key|authentication failed|invalid token/i],
  ["provider_forbidden", /\b403\b|forbidden|not entitled|access denied/i],
  ["provider_rate_limited", /\b429\b|rate.?limit|too many requests|quota exceeded/i],
  ["provider_outage", /\b5\d\d\b|internal server error|service unavailable|bad gateway|gateway timeout/i],
  ["stall_no_text", /sem texto novo|no new text|stalled|stall/i],
  ["dns_failure", /ENOTFOUND|EAI_AGAIN|getaddrinfo/i],
  ["connect_timeout", /connect timeout|ETIMEDOUT|connection timed out|timeout after \d+ms/i],
  // Soniox says exactly "Request timeout." when it hangs up an idle stream.
  // Deepgram closes 1011 NET-0001 "did not receive audio data or a text message
  // within the timeout window" (2026-09-23: read as `unknown` and cost a 30 s park).
  ["provider_idle_timeout", /request timeout|did not receive audio data|net0001/i],
  ["network_drop", /ECONNRESET|ECONNREFUSED|EPIPE|socket hang up|websocket was closed|closed 100[16]|network|abnormal closure/i],
]);

/**
 * Map a raw provider/socket error to a cause code.
 *
 * Never throws and never returns null — an unrecognised message is `unknown`,
 * which still carries the verbatim text into the report. Silently dropping a
 * message we cannot classify is exactly how a diagnostic becomes useless.
 */
function classifyProviderFailure(message) {
  const text = String(message == null ? "" : message);
  if (!text.trim()) return "unknown";
  for (const [code, pattern] of CAUSE_MATCHERS) {
    if (pattern.test(text)) return code;
  }
  return "unknown";
}

function causeDetail(code, language = "en") {
  const cause = CAUSES[code] || CAUSES.unknown;
  const lang = language === "pt" ? "pt" : "en";
  return { code, severity: cause.severity, permanent: cause.permanent, cooldownMs: cause.cooldownMs, ...cause[lang] };
}

/** Cooldown a provider deserves after this failure, before any backoff growth. */
function cooldownForFailure(message) {
  return (CAUSES[classifyProviderFailure(message)] || CAUSES.unknown).cooldownMs;
}

function isPermanentFailure(message) {
  return (CAUSES[classifyProviderFailure(message)] || CAUSES.unknown).permanent === true;
}

// ---------------------------------------------------------------------------
// The journal
// ---------------------------------------------------------------------------

/** Events that end the current provider's live interval. */
const LIVENESS_END = new Set([
  "provider_closed",
  "provider_demoted",
  "provider_error",
  "provider_rollover",
  "session_ended",
]);

function emptyProviderTally() {
  return { attempts: 0, connects: 0, failures: 0, errors: 0, closes: 0, demotions: 0, finals: 0, liveMs: 0 };
}

function fmtClock(ms) {
  const total = Math.max(0, Math.round(Number(ms) || 0) / 1000);
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = Math.floor(total % 60);
  return h > 0
    ? `${h}:${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}`
    : `${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}`;
}

class SttSessionJournal {
  constructor({ maxEvents = DEFAULT_MAX_EVENTS } = {}) {
    // Floored and range-checked: a non-integer lets the truncation splice a
    // fractional count (silently keeping one extra event forever), and
    // Infinity/a huge value disables eviction outright — this is meant to be a
    // bound, not an accidental unbounded array.
    const requested = Math.floor(Number(maxEvents));
    this.maxEvents = Number.isFinite(requested) ? Math.max(50, Math.min(20_000, requested)) : DEFAULT_MAX_EVENTS;
    this.begin({});
  }

  /** Start a new conversation. Everything from the previous one is discarded. */
  begin({ sessionId = null, startedAt = null, title = null, providerOrder = [], now = Date.now() } = {}) {
    this.sessionId = sessionId;
    this.title = title;
    this.startedAtMs = startedAt ? new Date(startedAt).getTime() : now;
    if (!Number.isFinite(this.startedAtMs)) this.startedAtMs = now;
    this.startedAt = new Date(this.startedAtMs).toISOString();
    this.endedAt = null;
    this.endedAtMs = null;
    this.providerOrder = Array.isArray(providerOrder) ? providerOrder.slice() : [];
    this.events = [];
    this.dropped = 0;
    this.providers = new Map();
    this.activeProvider = null;
    this.activeSince = null;
    this.finals = 0;
    this.suppressions = 0;
    this.suppressionReasons = new Map();
    this.audioGaps = 0;
    this.captureRestarts = 0;
    this.systemAudioLosses = 0;
    this.systemAudioLostMs = 0;
    this.textLagSamples = [];
    this.systemAudioLostSince = null;
    return this;
  }

  tally(provider) {
    const key = String(provider || "unknown");
    if (!this.providers.has(key)) this.providers.set(key, emptyProviderTally());
    return this.providers.get(key);
  }

  closeLiveInterval(now) {
    if (!this.activeProvider || this.activeSince == null) return;
    this.tally(this.activeProvider).liveMs += Math.max(0, now - this.activeSince);
    this.activeProvider = null;
    this.activeSince = null;
  }

  /**
   * Append one event.
   *
   * `type` is a stable machine key; everything else is free-form detail that
   * travels verbatim into the report. Unknown types are recorded rather than
   * rejected — a diagnostic that refuses data it does not understand is worse
   * than one that shows it.
   */
  record(type, detail = {}) {
    const now = Number.isFinite(Number(detail.now)) ? Number(detail.now) : Date.now();
    const provider = detail.provider ? String(detail.provider) : null;
    const message = detail.message == null ? null : String(detail.message).slice(0, 400);

    if (provider && provider !== "none") {
      const tally = this.tally(provider);
      if (type === "provider_connect_attempt") tally.attempts += 1;
      if (type === "provider_connected") tally.connects += 1;
      if (type === "provider_connect_failed") tally.failures += 1;
      if (type === "provider_error") tally.errors += 1;
      if (type === "provider_closed") tally.closes += 1;
      if (type === "provider_demoted") tally.demotions += 1;
    }

    if (type === "provider_connected") {
      this.closeLiveInterval(now);
      this.activeProvider = provider;
      this.activeSince = now;
    } else if (LIVENESS_END.has(type)) {
      // Only the provider that is actually live can end the live interval; a
      // stray error from a socket we already replaced must not zero the clock
      // of the one currently carrying the meeting.
      if (!provider || provider === this.activeProvider) this.closeLiveInterval(now);
    }

    // The remote side of a call (system/loopback audio) stopped arriving, or
    // came back. Tallied here so a saved report says how much of the meeting
    // was heard with only the local microphone.
    if (type === "system_audio_lost" && this.systemAudioLostSince == null) {
      this.systemAudioLosses += 1;
      this.systemAudioLostSince = now;
    } else if ((type === "system_audio_restored" || type === "session_ended") && this.systemAudioLostSince != null) {
      this.systemAudioLostMs += Math.max(0, now - this.systemAudioLostSince);
      this.systemAudioLostSince = null;
    }

    const cause = message ? classifyProviderFailure(message) : null;
    const event = {
      atMs: Math.max(0, now - this.startedAtMs),
      at: new Date(now).toISOString(),
      type,
      ...(provider ? { provider } : {}),
      ...(detail.model ? { model: String(detail.model) } : {}),
      ...(message ? { message } : {}),
      ...(cause ? { cause } : {}),
      ...(Number.isFinite(Number(detail.latencyMs)) ? { latencyMs: Math.round(Number(detail.latencyMs)) } : {}),
      ...(detail.reason ? { reason: String(detail.reason).slice(0, 300) } : {}),
      ...(Number.isFinite(Number(detail.attempt)) ? { attempt: Number(detail.attempt) } : {}),
      ...(Number.isFinite(Number(detail.cooldownMs)) ? { cooldownMs: Math.round(Number(detail.cooldownMs)) } : {}),
      ...(Array.isArray(detail.endpoints) ? { endpoints: detail.endpoints.slice(0, 8).map((name) => String(name).slice(0, 80)) } : {}),
      ...(Number.isFinite(Number(detail.msSinceBlock)) && detail.msSinceBlock !== null ? { msSinceBlock: Math.round(Number(detail.msSinceBlock)) } : {}),
      ...(detail.captureSuspect === true ? { captureSuspect: true } : {}),
    };

    this.events.push(event);
    if (this.events.length > this.maxEvents) {
      // Drop from the middle, not the front: the first events explain how the
      // meeting started and the last explain how it ended. The monotony in
      // between is what a reconnect loop generates, and it is the least
      // informative part per byte.
      const keepHead = Math.floor(this.maxEvents / 4);
      const removeFrom = keepHead;
      const removeCount = this.events.length - this.maxEvents;
      this.events.splice(removeFrom, removeCount);
      this.dropped += removeCount;
    }
    return event;
  }

  countFinal(provider) {
    this.finals += 1;
    if (provider && provider !== "none") this.tally(provider).finals += 1;
  }

  countSuppression(reason) {
    this.suppressions += 1;
    const key = String(reason || "unknown");
    this.suppressionReasons.set(key, (this.suppressionReasons.get(key) || 0) + 1);
  }

  countAudioGap() { this.audioGaps += 1; }
  countCaptureRestart() { this.captureRestarts += 1; }

  end(now = Date.now()) {
    if (this.endedAt) return;
    this.record("session_ended", { now });
    this.endedAt = new Date(now).toISOString();
    this.endedAtMs = now;
  }

  /**
   * The instant this session's measurements stop.
   *
   * Once `end()` has run, every duration must be measured against it rather than
   * against the wall clock. The report is normally built AFTER the session ends
   * (the sidecar is written during export), so using `Date.now()` there charged
   * the session for the time the export itself took — and, for a session that
   * was never ended at all, for every hour since it began.
   */
  measuredAt(now = Date.now()) {
    return this.endedAtMs != null ? this.endedAtMs : now;
  }

  /** Live totals, including the interval currently in progress. */
  providerTotals(now = Date.now()) {
    const at = this.measuredAt(now);
    const totals = {};
    for (const [provider, tally] of this.providers) totals[provider] = { ...tally };
    if (this.activeProvider && this.activeSince != null) {
      if (!totals[this.activeProvider]) totals[this.activeProvider] = emptyProviderTally();
      totals[this.activeProvider].liveMs += Math.max(0, at - this.activeSince);
    }
    return totals;
  }

  /**
   * How far the text on screen trails the speech, sampled live (Soniox token
   * end vs audio forwarded). Kept so a meeting's report can say whether the
   * transcript was slow — on 2026-10-06 "the transcript waits 5 s" could not
   * be checked afterwards because this was only ever shown live.
   */
  noteTextLag(ms) {
    const value = Math.round(Number(ms));
    if (!Number.isFinite(value) || value < 0 || value > 60_000) return;
    this.textLagSamples.push(value);
    if (this.textLagSamples.length > 4000) this.textLagSamples.splice(0, this.textLagSamples.length - 4000);
  }

  textLagStats() {
    const list = (this.textLagSamples || []).slice().sort((a, b) => a - b);
    if (!list.length) return null;
    const at = (p) => list[Math.min(list.length - 1, Math.floor(p * list.length))];
    return { samples: list.length, p50Ms: at(0.5), p95Ms: at(0.95), maxMs: list[list.length - 1] };
  }

  snapshot(now = Date.now()) {
    const at = this.measuredAt(now);
    return {
      sessionId: this.sessionId,
      title: this.title,
      startedAt: this.startedAt,
      endedAt: this.endedAt,
      elapsedMs: Math.max(0, at - this.startedAtMs),
      providerOrder: this.providerOrder.slice(),
      activeProvider: this.activeProvider,
      events: this.events.slice(),
      eventsDropped: this.dropped,
      providers: this.providerTotals(now),
      finals: this.finals,
      suppressions: this.suppressions,
      suppressionReasons: Object.fromEntries(this.suppressionReasons),
      audioGaps: this.audioGaps,
      captureRestarts: this.captureRestarts,
      systemAudioLosses: this.systemAudioLosses,
      systemAudioLostMs: this.systemAudioLostMs + (this.systemAudioLostSince != null ? Math.max(0, at - this.systemAudioLostSince) : 0),
      textLag: this.textLagStats(),
    };
  }

  /**
   * The shareable report: timeline plus the interpretation of it.
   *
   * `context` carries whatever the caller knows that the journal cannot: the
   * meeting title, the audio source, the transcript quality verdict. All of it
   * is optional — a report built from the journal alone is still complete.
   */
  buildReport({ language = "en", now = Date.now(), context = {} } = {}) {
    const lang = language === "pt" ? "pt" : "en";
    const snap = this.snapshot(now);
    const elapsedMs = Math.max(1, snap.elapsedMs);

    const failures = snap.events.filter((event) => event.cause);
    const byCause = new Map();
    for (const event of failures) {
      if (!byCause.has(event.cause)) {
        byCause.set(event.cause, { code: event.cause, count: 0, providers: new Set(), firstAtMs: event.atMs, lastAtMs: event.atMs, samples: [] });
      }
      const entry = byCause.get(event.cause);
      entry.count += 1;
      if (event.provider) entry.providers.add(event.provider);
      entry.firstAtMs = Math.min(entry.firstAtMs, event.atMs);
      entry.lastAtMs = Math.max(entry.lastAtMs, event.atMs);
      if (entry.samples.length < 3 && event.message && !entry.samples.includes(event.message)) entry.samples.push(event.message);
    }

    const severityRank = { critical: 0, warning: 1, info: 2 };
    const causes = [...byCause.values()]
      .map((entry) => ({
        ...causeDetail(entry.code, lang),
        count: entry.count,
        providers: [...entry.providers],
        firstAtMs: entry.firstAtMs,
        lastAtMs: entry.lastAtMs,
        samples: entry.samples,
      }))
      .sort((a, b) => (severityRank[a.severity] - severityRank[b.severity]) || (b.count - a.count));

    const providers = Object.entries(snap.providers)
      .map(([provider, tally]) => ({
        provider,
        ...tally,
        sharePct: Math.round((tally.liveMs / elapsedMs) * 1000) / 10,
      }))
      .sort((a, b) => b.liveMs - a.liveMs);

    const liveMsTotal = providers.reduce((sum, entry) => sum + entry.liveMs, 0);
    const coveragePct = Math.round((liveMsTotal / elapsedMs) * 1000) / 10;
    // Connected is not the same as working, and reporting only the first number
    // flatters exactly the sessions that went worst.
    //
    // A provider with no credit completes the handshake, is adopted, refuses
    // in-band and closes — and every one of those seconds counted as "covered".
    // The 2026-09-11 session reported 80.9% coverage while transcribing roughly
    // a quarter of its wall clock. So report the honest number beside it: time
    // spent on a provider that actually produced a word.
    const productiveMsTotal = providers.reduce(
      (sum, entry) => sum + (entry.finals > 0 ? entry.liveMs : 0),
      0,
    );
    const productivePct = Math.round((productiveMsTotal / elapsedMs) * 1000) / 10;
    const preferred = snap.providerOrder[0] || null;
    const preferredEntry = providers.find((entry) => entry.provider === preferred) || null;
    const busiest = providers[0] || null;
    const switches = snap.events.filter((event) => event.type === "provider_connected").length;

    const verdict = (() => {
      // Nothing was ever attempted, so there is nothing to judge. Reporting an
      // idle system as "degraded" because coverage is 0% would cry wolf on
      // every dashboard open before a meeting starts.
      if (!switches && !causes.length && !snap.finals) return "idle";
      if (causes.some((cause) => cause.severity === "critical")) return "bad";
      if (coveragePct < 80 || switches > 3 || causes.length > 0) return "degraded";
      return "good";
    })();

    const headline = (() => {
      const T = {
        en: {
          idle: "No transcription activity recorded yet for this conversation.",
          good: `Transcription ran cleanly on ${busiest ? busiest.provider : "the primary provider"} for ${coveragePct}% of the conversation.`,
          degraded: `Transcription stayed connected ${coveragePct}% of the conversation and switched provider ${switches} time(s).`,
          bad: `Transcription was unreliable: ${coveragePct}% connected, ${switches} provider switch(es), ${causes.filter((c) => c.severity === "critical").length} blocking fault(s).`,
          fellBack: preferred && busiest && busiest.provider !== preferred
            ? ` The preferred provider (${preferred}) carried only ${preferredEntry ? preferredEntry.sharePct : 0}% — most of the meeting ran on ${busiest.provider}, which is the last-resort engine.`
            : "",
        },
        pt: {
          idle: "Nenhuma atividade de transcrição registrada ainda nesta conversa.",
          good: `A transcrição rodou limpa em ${busiest ? busiest.provider : "o provedor principal"} durante ${coveragePct}% da conversa.`,
          degraded: `A transcrição ficou conectada ${coveragePct}% da conversa e trocou de provedor ${switches} vez(es).`,
          bad: `A transcrição ficou instável: ${coveragePct}% conectada, ${switches} troca(s) de provedor, ${causes.filter((c) => c.severity === "critical").length} falha(s) bloqueante(s).`,
          fellBack: preferred && busiest && busiest.provider !== preferred
            ? ` O provedor preferido (${preferred}) sustentou só ${preferredEntry ? preferredEntry.sharePct : 0}% — a maior parte da reunião rodou em ${busiest.provider}, que é o motor de último recurso.`
            : "",
        },
      }[lang];
      return `${T[verdict]}${T.fellBack}`;
    })();

    return {
      language: lang,
      generatedAt: new Date(now).toISOString(),
      session: {
        sessionId: snap.sessionId,
        title: context.title || snap.title || null,
        startedAt: snap.startedAt,
        endedAt: snap.endedAt,
        elapsedMs: snap.elapsedMs,
        elapsed: fmtClock(snap.elapsedMs),
        providerOrder: snap.providerOrder,
        activeProvider: snap.activeProvider,
      },
      verdict,
      headline,
      coveragePct,
      productivePct,
      switches,
      providers,
      causes,
      counters: {
        finals: snap.finals,
        suppressions: snap.suppressions,
        suppressionReasons: snap.suppressionReasons,
        audioGaps: snap.audioGaps,
        captureRestarts: snap.captureRestarts,
        systemAudioLosses: snap.systemAudioLosses,
        systemAudioLostMs: snap.systemAudioLostMs,
        eventsDropped: snap.eventsDropped,
        textLag: snap.textLag,
      },
      context,
      timeline: snap.events,
    };
  }
}

// ---------------------------------------------------------------------------
// Rendering
// ---------------------------------------------------------------------------

const REPORT_STRINGS = {
  en: {
    heading: "Transcription diagnostic",
    verdict: { idle: "IDLE", good: "HEALTHY", degraded: "DEGRADED", bad: "UNRELIABLE" },
    session: "Conversation",
    started: "Started", duration: "Duration", order: "Provider order", connected: "Connected",
    whatHappened: "What happened", why: "Why", fix: "What to do", raw: "Raw message",
    providersTitle: "Providers", timelineTitle: "Timeline", countersTitle: "Counters",
    colProvider: "Provider", colShare: "Share", colConnects: "Connects", colFails: "Failures", colFinals: "Segments",
    finals: "Committed segments", suppressions: "Suppressed segments", audioGaps: "Audio gaps",
    captureRestarts: "Capture restarts", truncated: "older events omitted", textLag: "Text delay behind speech (median / p95 / max)",
    noEvents: "No provider events were recorded for this conversation.",
    seen: "seen", times: "times", firstAt: "first at", lastAt: "last at",
  },
  pt: {
    heading: "Diagnóstico da transcrição",
    verdict: { idle: "OCIOSA", good: "SAUDÁVEL", degraded: "DEGRADADA", bad: "INSTÁVEL" },
    session: "Conversa",
    started: "Início", duration: "Duração", order: "Ordem dos provedores", connected: "Conectada",
    whatHappened: "O que aconteceu", why: "Por quê", fix: "O que fazer", raw: "Mensagem bruta",
    providersTitle: "Provedores", timelineTitle: "Linha do tempo", countersTitle: "Contadores",
    colProvider: "Provedor", colShare: "Fatia", colConnects: "Conexões", colFails: "Falhas", colFinals: "Segmentos",
    finals: "Segmentos gravados", suppressions: "Segmentos suprimidos", audioGaps: "Lacunas de áudio",
    captureRestarts: "Reinícios da captura", truncated: "eventos antigos omitidos", textLag: "Atraso do texto em relação à fala (mediana / p95 / máx.)",
    noEvents: "Nenhum evento de provedor foi registrado nesta conversa.",
    seen: "visto", times: "vezes", firstAt: "primeiro em", lastAt: "último em",
  },
};

/** Human-readable label for a timeline event type, in the report language. */
const EVENT_LABELS = {
  en: {
    provider_connect_attempt: "trying", provider_connected: "connected", provider_connect_failed: "connect failed",
    provider_error: "error", provider_closed: "socket closed", provider_demoted: "demoted",
    provider_recovery_scheduled: "recovery scheduled", provider_cooldown: "cooled down",
    provider_rollover: "planned rollover", provider_skipped: "skipped", session_ended: "conversation ended",
    session_started: "conversation started", audio_gap: "audio gap", capture_restart: "capture restarted",
    system_audio_lost: "system audio lost", system_audio_restored: "system audio back",
  },
  pt: {
    provider_connect_attempt: "tentando", provider_connected: "conectado", provider_connect_failed: "falha ao conectar",
    provider_error: "erro", provider_closed: "socket fechado", provider_demoted: "rebaixado",
    provider_recovery_scheduled: "recuperação agendada", provider_cooldown: "em espera",
    provider_rollover: "rollover programado", provider_skipped: "pulado", session_ended: "conversa encerrada",
    session_started: "conversa iniciada", audio_gap: "lacuna de áudio", capture_restart: "captura reiniciada",
    system_audio_lost: "áudio do sistema perdido", system_audio_restored: "áudio do sistema voltou",
  },
};

function eventLabel(type, lang) {
  return (EVENT_LABELS[lang] || EVENT_LABELS.en)[type] || type;
}

/**
 * Render a report as self-contained Markdown — the shareable artifact.
 *
 * Deliberately paste-able: no images, no links, nothing that needs this machine
 * to make sense. Everything the reader needs to diagnose the conversation is in
 * the text.
 */
function formatReportMarkdown(report) {
  const lang = report.language === "pt" ? "pt" : "en";
  const T = REPORT_STRINGS[lang];
  const session = report.session || {};
  const lines = [];

  lines.push(`# ${T.heading} — ${T.verdict[report.verdict] || report.verdict}`);
  lines.push("");
  lines.push(report.headline);
  lines.push("");
  lines.push(`- **${T.session}:** ${session.title || "—"}`);
  lines.push(`- **${T.started}:** ${session.startedAt || "—"}`);
  lines.push(`- **${T.duration}:** ${session.elapsed || "—"}`);
  lines.push(`- **${T.connected}:** ${report.coveragePct}%`);
  lines.push(`- **${T.order}:** ${(session.providerOrder || []).join(" → ") || "—"}`);
  for (const [key, value] of Object.entries(report.context || {})) {
    if (key === "title" || value === null || value === undefined || value === "") continue;
    lines.push(`- **${key}:** ${value}`);
  }
  lines.push("");

  if (report.causes.length) {
    lines.push(`## ${T.whatHappened}`);
    lines.push("");
    for (const cause of report.causes) {
      const where = cause.providers.length ? ` (${cause.providers.join(", ")})` : "";
      lines.push(`### ${cause.severity === "critical" ? "🔴" : cause.severity === "warning" ? "🟠" : "🔵"} ${cause.title}${where}`);
      lines.push("");
      lines.push(`${T.seen} ${cause.count} ${T.times} · ${T.firstAt} ${fmtClock(cause.firstAtMs)} · ${T.lastAt} ${fmtClock(cause.lastAtMs)}`);
      lines.push("");
      lines.push(`**${T.why}:** ${cause.explain}`);
      lines.push("");
      lines.push(`**${T.fix}:** ${cause.fix}`);
      if (cause.samples.length) {
        lines.push("");
        lines.push(`**${T.raw}:**`);
        lines.push("");
        lines.push("```");
        for (const sample of cause.samples) lines.push(sample);
        lines.push("```");
      }
      lines.push("");
    }
  }

  if (report.providers.length) {
    lines.push(`## ${T.providersTitle}`);
    lines.push("");
    lines.push(`| ${T.colProvider} | ${T.colShare} | ${T.colConnects} | ${T.colFails} | ${T.colFinals} |`);
    lines.push("| --- | ---: | ---: | ---: | ---: |");
    for (const entry of report.providers) {
      lines.push(`| ${entry.provider} | ${entry.sharePct}% | ${entry.connects} | ${entry.failures + entry.errors} | ${entry.finals} |`);
    }
    lines.push("");
  }

  lines.push(`## ${T.countersTitle}`);
  lines.push("");
  lines.push(`- ${T.finals}: ${report.counters.finals}`);
  lines.push(`- ${T.suppressions}: ${report.counters.suppressions}`);
  lines.push(`- ${T.audioGaps}: ${report.counters.audioGaps}`);
  lines.push(`- ${T.captureRestarts}: ${report.counters.captureRestarts}`);
  const lag = report.counters.textLag;
  if (lag) lines.push(`- ${T.textLag}: ${(lag.p50Ms / 1000).toFixed(1)} s / ${(lag.p95Ms / 1000).toFixed(1)} s / ${(lag.maxMs / 1000).toFixed(1)} s (${lag.samples})`);
  lines.push("");

  lines.push(`## ${T.timelineTitle}`);
  lines.push("");
  if (!report.timeline.length) {
    lines.push(T.noEvents);
  } else {
    if (report.counters.eventsDropped) lines.push(`_(${report.counters.eventsDropped} ${T.truncated})_`, "");
    lines.push("```");
    for (const event of report.timeline) {
      const parts = [fmtClock(event.atMs), eventLabel(event.type, lang)];
      if (event.provider) parts.push(event.provider);
      if (event.model) parts.push(event.model);
      if (event.latencyMs != null) parts.push(`${event.latencyMs}ms`);
      if (event.cooldownMs != null) parts.push(`cooldown ${Math.round(event.cooldownMs / 1000)}s`);
      const detail = event.message || event.reason;
      lines.push(`${parts.join("  ")}${detail ? `  — ${detail}` : ""}`);
    }
    lines.push("```");
  }
  lines.push("");

  return lines.join("\n");
}

module.exports = {
  SttSessionJournal,
  classifyProviderFailure,
  causeDetail,
  cooldownForFailure,
  isPermanentFailure,
  formatReportMarkdown,
  fmtClock,
  CAUSES,
};

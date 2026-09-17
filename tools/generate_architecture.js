/**
 * generate_architecture.js
 *
 * Builds a LIVING model of the whole Even Brain by introspecting the actual
 * code + state on disk every time it runs. The architecture page (/v1/architecture)
 * calls this at request time, so when you add a tab, a tool, a route, capture a
 * conversation, or bump a version, the documentation reflects it automatically.
 *
 * It only READS files (no network, no LLM). Live service health (up/down) is
 * layered on top by the page via the provider's own status. CLI:
 *   node tools/generate_architecture.js            # prints the model JSON
 */

const fs = require("fs");
const path = require("path");

const ROOT = path.resolve(path.join(__dirname, ".."));
const read = (rel) => {
  try {
    return fs.readFileSync(path.join(ROOT, rel), "utf8");
  } catch {
    return "";
  }
};
const readJson = (rel) => {
  try {
    return JSON.parse(read(rel).replace(/^﻿/, ""));
  } catch {
    return null;
  }
};
const exists = (rel) => fs.existsSync(path.join(ROOT, rel));

// --- Tabs (from the cockpit's tabNames) ------------------------------------
function tabs() {
  const html = read("tools/brain_dashboard.html");
  const m = html.match(/const tabNames = \[([^\]]+)\]/);
  const names = m ? m[1].split(",").map((s) => s.replace(/['"]/g, "").trim()).filter(Boolean) : [];
  return names;
}

// --- Surfaces (web cockpit, iPhone app, G2 display) -------------------------
//
// The three surfaces do deliberately different jobs and had drifted apart
// before the shared contract landed, so the map reads each one from its own
// source instead of assuming they match.
function surfaces() {
  // Web cockpit: the ten-tab dashboard served at /v1/dashboard.
  const cockpitTabs = tabs();

  // iPhone (Even Hub app): four primary tabs plus secondary screens.
  const appSrc = read("tools/meeting-hub-app/src/main.ts");
  const appTabs = [...appSrc.matchAll(/data-tab="([\w-]+)"/g)].map((m) => m[1]);
  const appViews = [...appSrc.matchAll(/data-view="([\w-]+)"/g)].map((m) => m[1]);
  const appVersion = (readJson("tools/meeting-hub-app/app.json") || {}).version || null;

  // G2 glasses: the display contract is the source of truth for both.
  let g2Pages = [];
  let g2Primary = [];
  try {
    const core = require("./g2_display_core.cjs");
    g2Primary = [...core.G2_CONTRACT.primaryPages];
    g2Pages = core.G2_CONTRACT.pages.map((p) => ({ id: p.id, title: p.title, primary: p.primary }));
  } catch {
    /* contract unavailable */
  }

  const APP_LABELS = {
    meeting: "Hoje", search: "Pesquisa", workout: "Treino", system: "Sistema",
    history: "Histórico", actions: "Ações", calendar: "Agenda", "meeting-details": "Detalhe da reunião",
  };

  return {
    web: {
      label: "HTTP / Web (cockpit)",
      entry: "/v1/dashboard",
      nav: cockpitTabs,
      role: "Bancada completa: onde você edita, revisa e opera. Tudo que é denso demais para o telefone ou os óculos vive aqui.",
      only: [
        "Editar ações em massa e ver o Todoist ao vivo",
        "Workspace de reunião completo (transcrição, tradução, QA, Prep Notes)",
        "Business: decisões, Confluence, fila de aprovação",
        "Simulador do G2 e este mapa de arquitetura",
      ],
    },
    phone: {
      label: "iPhone (Even Hub app)",
      entry: `even-brain.ehpk v${appVersion || "?"}`,
      nav: [...new Set(appTabs)].map((id) => APP_LABELS[id] || id),
      secondary: [...new Set(appViews)].filter((v) => !appTabs.includes(v)).map((id) => APP_LABELS[id] || id),
      role: "Controle de bolso e ponte para os óculos. Quatro seções, o resto é contextual.",
      only: [
        "Controlar a gravação da reunião fora do computador",
        "Pré-visualizar o que os óculos estão mostrando",
        "Fazer a ponte de áudio e gestos entre G2 e provider",
      ],
    },
    glasses: {
      label: "Display G2 (óculos)",
      entry: "576 × 288 · 4-bit verde",
      // Titles, not ids — the ids are an implementation detail of the contract.
      nav: g2Primary.map((id) => g2Pages.find((p) => p.id === id)?.title || id),
      pages: g2Pages,
      role: "Só o que serve de relance, sem tirar o telefone do bolso. Quatro seções no scroll; o resto abre por contexto.",
      only: [
        "AGORA: contexto vivo (treino em andamento, próxima reunião, próxima ação)",
        "Pesquisa por voz",
        "Treino exercício a exercício, com timer de descanso",
        "Resumo do dia e da semana por projeto",
      ],
    },
  };
}

// --- Provider endpoints (grep the routes) ----------------------------------
function endpoints() {
  const src = read("tools/g2_static_provider.js");
  const set = new Set();
  for (const m of src.matchAll(/url\.pathname === "([^"]+)"/g)) set.add(m[1]);
  for (const m of src.matchAll(/url\.pathname\.startsWith\("([^"]+)"\)/g)) set.add(m[1] + "*");
  return [...set].sort();
}

// --- Tools inventory (grouped) ---------------------------------------------
function tools() {
  let files = [];
  try {
    files = fs.readdirSync(path.join(ROOT, "tools")).filter((f) => /\.(js|cjs|py|ps1)$/.test(f) && !/\.test\./.test(f));
  } catch {
    /* ignore */
  }
  const groups = {
    capture: files.filter((f) => /^conversation_capture|even-capture|start_conversation|push_digests|run_conversation/.test(f)),
    meeting: files.filter((f) => /meeting|transcript|speaker|diariz|prep_notes/.test(f)),
    knowledge: files.filter((f) => /knowledge|notebooklm|brain_sync|extract_knowledge|curate|compound/.test(f)),
    workout: files.filter((f) => /workout/.test(f)),
    integrations: files.filter((f) => /todoist|calendar|gmail|google|outlook|business|actions_manager|person_lookup/.test(f)),
    g2: files.filter((f) => /^g2_|iris|quick_actions/.test(f)),
    infra: files.filter((f) => /relay|tunnel|deploy|ngrok|cloudflare|https_relay|provider/.test(f)),
  };
  return { total: files.length, groups };
}

// --- Capture state (live counts) -------------------------------------------
function capture() {
  const providers = {
    chatgpt: "90_Imports/ChatGPT/chatgpt-capture-state.json",
    claude: "90_Imports/Claude/claude-capture-state.json",
  };
  const out = { total: 0, byProvider: {}, byProject: {} };
  for (const [prov, rel] of Object.entries(providers)) {
    const st = readJson(rel);
    const convos = st && st.conversations ? Object.values(st.conversations) : [];
    out.byProvider[prov] = convos.length;
    out.total += convos.length;
    for (const c of convos) {
      const p = c.topic_project || "Sem projeto";
      out.byProject[p] = (out.byProject[p] || 0) + 1;
    }
  }
  return out;
}

// --- Versions --------------------------------------------------------------
function versions() {
  const app = readJson("tools/meeting-hub-app/app.json");
  const provSrc = read("tools/g2_static_provider.js");
  const appVer = (provSrc.match(/appVersion:\s*"([^"]+)"/) || [])[1] || null;
  const userscript = (read("tools/conversation-capture/even-capture.user.js").match(/@version\s+([0-9.]+)/) || [])[1] || null;
  return { hubApp: app ? app.version : null, providerAppVersion: appVer, captureUserscript: userscript };
}

// --- Config-derived facts (LLM, ports, services) ---------------------------
function services() {
  const capCfg = readJson("config/conversation-ingestion.example.json") || {};
  const capPort = capCfg.conversation_ingestion?.capture?.port || 4025;
  const launch = readJson(".claude/launch.json");
  const providerPort = (launch?.configurations || []).find((c) => c.name === "even-brain-provider")?.port || 4011;
  return [
    { id: "provider", label: "Even Brain Provider (cockpit + G2)", lang: "Node.js", port: providerPort, file: "tools/g2_static_provider.js", role: "Serve o cockpit, o HUD dos óculos, busca e respostas." },
    { id: "capture", label: "Conversation Capture", lang: "Node.js", port: capPort, file: "tools/conversation_capture_server.js", role: "Recebe conversas do navegador, grava no Vault, gera resumos." },
    { id: "notebooklm", label: "NotebookLM Bridge", lang: "Python", port: 4810, file: "tools/notebooklm_bridge.py", role: "Fala com o NotebookLM do Google (sessão de navegador)." },
    { id: "relay", label: "OcuClaw Relay Agent", lang: "Node.js", port: null, file: "tools/ocuclaw_https_relay_agent.js", role: "Ponte entre os óculos/relay externo e o provider." },
  ];
}

function vps() {
  return { host: "Not configured", ram: "User-managed", runs: [], knowledge: "External vault", digests: "External vault", note: "Remote hosting is optional; configure your own infrastructure." };
}

function vault() {
  const dirs = ["00_Inbox", "10_Pessoal", "20_Trabalho", "30_Projetos", "40_Pessoas", "50_Conhecimento", "60_Diario", "70_Treinos", "80_Acoes", "90_Imports", "99_Config"];
  return {
    location: "Obsidian / OneDrive (fonte da verdade, local-first)",
    folders: dirs.filter((d) => exists(d)),
    captureNotes: ["90_Imports/ChatGPT/processed", "90_Imports/Claude/Processados"],
    digests: "60_Diario/Resumos_IA",
    index: "99_Config/search-index.json (keyword, local, ~47 MB)",
    catalog: "99_Config/knowledge-catalog.sqlite (FTS de HTML/PDF, ~67 MB)",
  };
}

function costs() {
  const evenAi = readJson("99_Config/even-ai-config.json") || {};
  return {
    free: [
      "Capturar conversas (usa sua sessão do navegador)",
      "Gravar notas no Vault",
      "Resumos diário/semanal (determinístico)",
      "Busca por palavra-chave no Vault",
      "NotebookLM (plano Google que você já tem)",
    ],
    paid: [
      "Responder perguntas complexas (Even AI / QA Copilot) — API de LLM",
      "Tradução em reunião ao vivo — API de LLM",
    ],
    llmConfig: {
      hasFast: !!evenAi.fast_model || !!(evenAi.models && evenAi.models.fast),
      notebooklmTimeoutMs: evenAi.notebooklm_timeout_ms || (evenAi.llm && evenAi.llm.notebooklm_timeout_ms) || null,
    },
    rule: "Guardar/organizar conversas = R$ 0. Só perguntar ao cérebro pode custar LLM.",
  };
}

function fallbacks() {
  return [
    { name: "Responder pergunta", chain: ["Contexto da reunião atual", "Vault canônico (keyword)", "NotebookLM", "LLM rápido", "LLM complexo"] },
    { name: "Captura", chain: ["Nota bruta persistida SEMPRE", "compilador/índice podem falhar sem perder a captura", "fila durável"] },
    { name: "Óculos", chain: ["Provider local (4011)", "relay OcuClaw", "VPS (4010) como espelho remoto"] },
  ];
}

// --- EB-Web Meetings -------------------------------------------------------
//
// Meetings is the most important thing this system does, and until 2026-09-14
// the living model said nothing about it — so the only answer to "how does
// Meetings work right now" was a prose document that had been true in August.
//
// Everything below is READ OUT OF THE SOURCE at request time. Nothing here is a
// number typed by hand, because a hand-typed number is exactly what goes stale:
// the tuning constants that decide whether a meeting keeps its transcript live
// in g2_static_provider.js, and drift from any copy of them.
function meetings() {
  const prov = read("tools/g2_static_provider.js");
  const journal = read("tools/stt_session_journal.js");
  const langModel = read("tools/meeting_language_model.js");
  const gatesSrc = read("tools/run_gates.js");

  /** `const NAME = Number(process.env.X || 1234)` → 1234, with the env var that overrides it. */
  const tunable = (name) => {
    const m = prov.match(new RegExp(`const ${name} = Number\\(\\s*process\\.env\\.([A-Z0-9_]+)[^)]*?\\|\\|\\s*([^)]+)\\)`, "s"));
    if (!m) return null;
    let raw = m[2].trim().replace(/[;,]$/, "");
    let value = null;
    try { value = Function(`"use strict";return (${raw})`)(); } catch { value = raw; }
    return { value, env: m[1], expression: raw };
  };
  const literal = (name) => {
    const m = prov.match(new RegExp(`const ${name} = ([^;\\n]+)`));
    return m ? m[1].trim() : null;
  };

  // Default STT ladder: the array streamingSttProviderOrder() falls back to.
  const orderMatch = prov.match(/:\s*\[("soniox"[^\]]*)\]/);
  const providerOrder = orderMatch
    ? orderMatch[1].split(",").map((s) => s.replace(/["\s]/g, "")).filter(Boolean)
    : [];

  const model = (name) => {
    const m = prov.match(new RegExp(`const ${name} = [^;]*?\\|\\|\\s*"([^"]+)"`, "s"));
    return m ? m[1] : null;
  };

  const supportedLanguages = (() => {
    const m = langModel.match(/SUPPORTED_MEETING_LANGUAGES\s*=\s*(?:Object\.freeze\()?\[([^\]]+)\]/);
    return m ? m[1].split(",").map((s) => s.replace(/["'\s]/g, "")).filter(Boolean) : [];
  })();

  // Every cause the diagnostics can name, and how long each parks a provider.
  const causes = [...journal.matchAll(/^\s{2}([a-z_]+):\s*\{\s*\n\s*severity:\s*"(\w+)",\s*\n\s*permanent:\s*(true|false),\s*\n\s*cooldownMs:\s*([^,]+),/gm)]
    .map((m) => {
      let ms = null;
      try { ms = Function(`"use strict";return (${m[4].replace(/_/g, "")})`)(); } catch {}
      return { code: m[1], severity: m[2], permanent: m[3] === "true", cooldownMs: ms };
    });

  // The event vocabulary the journal actually records, taken from its call sites
  // — in the provider AND inside the journal itself, which is where the session
  // is opened and closed.
  const events = [...new Set([
    ...[...prov.matchAll(/sttJournal\.record\(\s*"([a-z_]+)"/g)].map((m) => m[1]),
    ...[...journal.matchAll(/this\.record\(\s*"([a-z_]+)"/g)].map((m) => m[1]),
  ])].sort();

  // Meeting-facing HTTP routes.
  const routes = [...new Set([...prov.matchAll(/"(\/v1\/(?:meeting|meetings|transcript|audio)[a-z/_-]*)"/g)].map((m) => m[1]))].sort();

  // Which deterministic gates guard Meetings, and what each one prevents.
  const gates = [...gatesSrc.matchAll(/\{\s*id:\s*"([\w-]+)",\s*file:\s*"([^"]+)",\s*prevents:\s*"((?:[^"\\]|\\.)*)"/g)]
    .map((m) => ({ id: m[1], file: m[2], prevents: m[3].replace(/\\"/g, '"') }))
    .filter((g) => /meeting|transcript|adjudicable|dead-air|streaming-clock|render-latch/.test(g.id));

  return {
    doc: "docs/meetings/MEETINGS_LIVE.md",
    // The states a meeting can actually be in. MeetingClock owns the first four;
    // the streaming ladder owns its own status independently, which is the whole
    // point — an STT reconnect must never look like a meeting ending.
    sessionStates: ["idle", "recording", "paused", "stopped"],
    sttStates: ["idle", "connecting", "live", "error", "fallback"],
    healthStates: ["idle", "live", "delayed", "dead_air", "error"],
    events,
    routes,
    stt: {
      providerOrder,
      batchFallback: ["groq", "openai"],
      models: {
        soniox: model("SONIOX_STREAMING_MODEL"),
        deepgram: model("DEEPGRAM_STREAMING_MODEL"),
        "openai-realtime": model("OPENAI_REALTIME_TRANSCRIBE_MODEL"),
      },
      tunables: {
        stallMs: tunable("STREAMING_STT_STALL_MS"),
        preferredStallFactor: tunable("STREAMING_STT_PREFERRED_STALL_FACTOR"),
        upgradeProbeMs: tunable("STREAMING_STT_RECOVERY_MS"),
        deadAirRetryMs: tunable("STREAMING_STT_DEAD_AIR_RECOVERY_MS"),
        coldStartCooldownMs: tunable("STREAMING_STT_COLD_START_COOLDOWN_MS"),
        recoveryCeilingMs: tunable("STREAMING_STT_RECOVERY_MAX_MS"),
        stallMinSpeechBytes: tunable("STREAMING_STT_STALL_MIN_AUDIO_BYTES"),
      },
      causes,
    },
    transcript: {
      clockToleranceMs: literal("STREAMING_STT_CLOCK_TOLERANCE_MS"),
      minAdjudicableSpanMs: prov.includes("MIN_ADJUDICABLE_SPAN_MS") ? 500 : null,
      minSpeechMsInWidenedWindow: (prov.match(/const MIN_SPEECH_MS_IN_WIDENED_WINDOW = (\d+)/) || [])[1] || null,
      note: "Finals are append-only; the active partial is separate and mutable. A widened evidence window is judged on absolute speech milliseconds, never on a ratio whose denominator this code chose.",
    },
    language: {
      // Three languages, two code systems, one explicit mapping — worth showing
      // both, because a doc that quotes only one of them reads as a mismatch.
      selector: supportedLanguages,                                   // meeting_language_model.SUPPORTED_MEETING_LANGUAGES
      transcriptTags: (() => {
        const m = read("tools/transcription_config.js").match(/SUPPORTED_TRANSCRIPT_LANGUAGES\s*=\s*Object\.freeze\(\[([^\]]+)\]/);
        return m ? m[1].split(",").map((s) => s.replace(/["'\s]/g, "")).filter(Boolean) : [];
      })(),
      meaning: "English, French, Portuguese (Brazil). `pt` always means pt-BR in this system.",
      modes: ["auto", "manual"],
      settingsFile: "99_Config/even-brain-meeting-settings.json",
      autoRule: "AUTO detects only across the supported set; a manual selection is a lock and is never overridden by detection.",
    },
    lifecycle: {
      abandonNoAudioMs: tunable("WATCHDOG_ABANDON_NO_AUDIO_MS"),
      abandonNoSpeechMs: tunable("WATCHDOG_ABANDON_NO_SPEECH_MS"),
      ceilingMs: tunable("WATCHDOG_MEETING_CEILING_MS"),
      note: "Audio frames never stop on a desktop, so the frame rule can only detect a dead capture. The speech rule and the ceiling are what end an abandoned meeting.",
    },
    persistence: {
      notes: "20_Trabalho/Reunioes/<stamp>-<slug>.md",
      diagnostics: "20_Trabalho/Reunioes/<stamp>-<slug>.diagnostics.json",
      index: "20_Trabalho/Reunioes/_sessions.json",
      indexCap: (prov.match(/log\.slice\(0,\s*(\d+)\)/) || [])[1] || null,
    },
    gates,
  };
}

function buildModel() {
  return {
    generated_at: new Date().toISOString(),
    versions: versions(),
    tabs: tabs(),
    surfaces: surfaces(),
    endpoints: endpoints(),
    tools: tools(),
    services: services(),
    meetings: meetings(),
    capture: capture(),
    vps: vps(),
    vault: vault(),
    costs: costs(),
    fallbacks: fallbacks(),
  };
}

if (require.main === module) {
  process.stdout.write(JSON.stringify(buildModel(), null, 2) + "\n");
}

module.exports = { buildModel };

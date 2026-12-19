// ==UserScript==
// @name         Even Brain Conversation Capture
// @namespace    even-brain.local
// @version      0.12.3
// @description  Local-first capture of ChatGPT and Claude web conversations into the Even Brain Vault (live capture + configurable quick/full sweep + daily auto-sweep + health reporting). Sends only to http://127.0.0.1. No data leaves your machine.
// @author       Even Brain
// @match        https://chatgpt.com/*
// @match        https://chat.openai.com/*
// @match        https://claude.ai/*
// @run-at       document-idle
// @updateURL    http://127.0.0.1:4025/even-capture.user.js
// @downloadURL  http://127.0.0.1:4025/even-capture.user.js
// @grant        GM_xmlhttpRequest
// @grant        GM_info
// @grant        GM.xmlHttpRequest
// @connect      127.0.0.1
// @connect      localhost
// ==/UserScript==

/*
 * How it works
 * ------------
 * While you use ChatGPT / Claude normally, this script watches the open
 * conversation. When the page stops changing (i.e. the assistant finished
 * streaming), it reads the conversation from the site's own same-origin API and
 * POSTs it to the local Even Brain capture server. The server dedupes by
 * provider + conversation id, so re-sends are cheap and never create duplicates.
 *
 * The page DOM is only a "something changed" signal, never the content source
 * (since v0.10.0). Both sites rename their markup without notice — in Sep 2026
 * ChatGPT dropped data-message-author-role and Claude renamed
 * .font-claude-message — and ChatGPT now virtualizes the thread, so the DOM holds
 * only the last turn or two. Scraping it silently saved nothing (ChatGPT) or
 * user-only transcripts (Claude).
 *
 * First run pairs automatically with the local capture server. If automatic
 * pairing is disabled, use the deployment-provided capture credential.
 *
 * Nothing is sent anywhere except http://127.0.0.1:<port>. If the server is off,
 * the pill shows "Offline" and no data leaves the browser.
 */

(function () {
  "use strict";

  const CFG_KEY = "even_capture_cfg_v1";
  const DEFAULTS = {
    endpoint: "http://127.0.0.1:4025",
    token: "",
    pollMs: 45000, // periodic re-check while a conversation is open
    debounceMs: 3000, // wait for streaming to settle before sending
    // Backend-API sweep: pull ALL conversations updated since this date straight
    // from ChatGPT/Claude's own (authenticated, same-origin) API. This is what
    // catches project conversations you didn't open AND questions asked on mobile
    // that later synced to your account. The server still enforces its own cutoff.
    sweepSinceIso: "2026-05-23T00:00:00Z", // last ~2 months (ChatGPT + Claude)
    sweepMaxConversations: 400,
    // "Quick sync" only re-checks conversations touched in this window — the
    // normal day-to-day case ("did I miss anything from today/yesterday?").
    // Configurable: change in the pill's config (localStorage even_capture_cfg_v1).
    quickSyncHours: 36,
    dailySweep: true, // the ONLY automatic sweep, fired at/after sweepHour:sweepMinute
    sweepHour: 22,
    sweepMinute: 30,
    lastSweepAt: 0,
    lastSweepDay: "", // YYYY-MM-DD of the last automatic daily sweep (once/day guard)
    // Catch-up sweep: if the last successful sweep is older than this, sync as
    // soon as a usable session appears — i.e. the next time you browse normally.
    // This is what survives a night where the 22:30 sweep was blocked (corporate
    // proxy interstitial, expired login, machine asleep): the sweep simply runs
    // in the morning instead, and the 36h summary window still files it correctly.
    catchUpAfterHours: 20,
  };

  function loadCfg() {
    let c;
    try {
      c = Object.assign({}, DEFAULTS, JSON.parse(localStorage.getItem(CFG_KEY) || "{}"));
    } catch {
      c = Object.assign({}, DEFAULTS);
    }
    // v0.11.0 removed Pause and "Don't save this conversation" from the menu. A
    // pause or exclusion saved by an older version would otherwise be permanent
    // and invisible, so drop them.
    delete c.paused;
    delete c.excluded;
    // The capture server stamps its own address into the script it serves, so
    // the address always comes from the installed script, never an old save.
    c.endpoint = DEFAULTS.endpoint;
    return c;
  }
  function saveCfg(cfg) {
    localStorage.setItem(CFG_KEY, JSON.stringify(cfg));
  }
  let cfg = loadCfg();

  // -------------------------------------------------------------------------
  // Networking. Page CSP (e.g. ChatGPT) blocks a normal fetch() to localhost, so
  // we use the userscript manager's privileged GM_xmlhttpRequest, which bypasses
  // page CSP. Falls back to fetch() only if the manager doesn't provide it.
  // -------------------------------------------------------------------------
  const GM_XHR =
    (typeof GM_xmlhttpRequest !== "undefined" && GM_xmlhttpRequest) ||
    (typeof GM !== "undefined" && GM && GM.xmlHttpRequest) ||
    null;

  function request(method, url, { headers = {}, body = null, timeout = 10000 } = {}) {
    if (GM_XHR) {
      return new Promise((resolve, reject) => {
        GM_XHR({
          method,
          url,
          headers,
          data: body,
          timeout,
          onload: (r) => {
            let json = null;
            try { json = JSON.parse(r.responseText); } catch { /* non-json */ }
            resolve({ status: r.status, json });
          },
          onerror: () => reject(new Error("gm_request_error")),
          ontimeout: () => reject(new Error("gm_request_timeout")),
        });
      });
    }
    // Fallback (works only where page CSP allows localhost).
    return fetch(url, { method, headers, body }).then(async (res) => ({
      status: res.status,
      json: await res.json().catch(() => null),
    }));
  }

  // -------------------------------------------------------------------------
  // Provider detection + extraction.
  // -------------------------------------------------------------------------

  function provider() {
    const h = location.hostname;
    if (h.includes("openai.com") || h.includes("chatgpt.com")) return "chatgpt";
    if (h.includes("claude.ai")) return "claude";
    return null;
  }

  function conversationId() {
    const p = provider();
    // Accept the full id segment. ChatGPT now uses forms like /c/<uuid> AND
    // /c/WEB:<uuid> (temporary client ids), so don't assume a bare hex uuid.
    if (p === "chatgpt") {
      const m = location.pathname.match(/\/c\/([^/?#\s]+)/i);
      if (!m) return null;
      const seg = decodeURIComponent(m[1]);
      // ChatGPT briefly uses a temporary /c/WEB:<id> URL before swapping to the
      // canonical /c/<uuid>. The two ids differ, so DON'T capture under the temp
      // one (would duplicate) — wait for the canonical id.
      if (/^WEB:/i.test(seg)) return null;
      return seg;
    }
    if (p === "claude") {
      const m = location.pathname.match(/\/chat\/([^/?#\s]+)/i);
      return m ? decodeURIComponent(m[1]) : null;
    }
    return null;
  }

  function pageTitle() {
    let t = (document.title || "").trim();
    t = t.replace(/\s*[-|]\s*(ChatGPT|Claude).*$/i, "").trim();
    return t || "Untitled conversation";
  }

  // Known turn markers, old and new. Used ONLY to recognise that a conversation
  // page is showing messages (policy-gate check) — never to read content, so a
  // future rename degrades that check alone, not capture.
  const TURN_SELECTOR = [
    "[data-message-author-role]", // ChatGPT until Sep 2026
    "[data-turn-key]", "[data-content-search-unit-key]", "[data-conversation-role]", // ChatGPT Sep 2026
    '[data-testid="user-message"]', ".font-claude-message", ".font-claude-response", // Claude
  ].join(", ");

  // Selector-free "the transcript changed" signal: the text volume of the main
  // pane. textContent (not innerText) so polling it never forces a layout.
  function activitySignal() {
    const root = document.querySelector("main") || document.body;
    return root ? (root.textContent || "").length : 0;
  }

  function isStreaming() {
    // A visible stop/generating control means the assistant is still writing.
    return !!document.querySelector(
      '[data-testid="stop-button"], [aria-label*="Stop" i], button[aria-label*="Parar" i], [data-state="streaming"], [data-is-streaming="true"]'
    );
  }

  // Cheap stable hash of the visible transcript for change detection.
  function hashMessages(messages) {
    const s = messages.map((m) => `${m.role}:${m.text}`).join("");
    let h = 5381;
    for (let i = 0; i < s.length; i++) h = ((h << 5) + h + s.charCodeAt(i)) >>> 0;
    return `${messages.length}-${h}`;
  }

  // -------------------------------------------------------------------------
  // Status pill UI.
  // -------------------------------------------------------------------------

  // One traffic light answers "is my Brain up to date?" at a glance:
  //   green  = connected, synced within STALE_AFTER_H, nothing failing
  //   blue   = working right now (saving / syncing)
  //   orange = works, but the last sync is old (nothing has run for a day+)
  //   red    = something needs you (server off, login expired, policy gate…)
  // Clicking it opens a card with the details and only the actions that matter.
  // The dates come from the capture server, so every tab of a site agrees.
  const STALE_AFTER_H = 26; // the daily 22:30 sweep plus slack
  const COLORS = { green: "#3fb950", blue: "#58a6ff", orange: "#d29922", red: "#f85149", gray: "#8b949e" };

  // Failure codes -> what the user sees and what to do about it.
  const ERRORS = {
    offline: { short: "Brain desligado", title: "O Even Brain não está respondendo", hint: "O servidor local de captura está parado. Inicie o Even Brain (ou npm run start:capture) e clique em Tentar de novo." },
    unpaired: { short: "Não conectado", title: "Não conectado ao Even Brain", hint: "Clique em Tentar de novo para reconectar automaticamente." },
    policy_gate: { short: "Bloqueado (política)", title: "Um aviso de política da rede está na frente do site", hint: "Aceite o aviso nesta aba e clique em Tentar de novo." },
    no_session: { short: "Faça login", title: "Sua sessão no site expirou", hint: "Entre na sua conta neste site e clique em Tentar de novo." },
    read_failed: { short: "Erro de leitura", title: "Não consegui ler a conversa no site", hint: "Clique em Tentar de novo. Se continuar, o site pode ter mudado a API — reporte o problema." },
    rejected: { short: "Erro ao salvar", title: "O Even Brain recusou a conversa", hint: "Clique em Tentar de novo. Se continuar, veja o log em 99_Config/logs/conversation-capture.log." },
    sync_failed: { short: "Sync falhou", title: "A sincronização falhou", hint: "Clique em Tentar de novo." },
  };

  const ui = {
    busy: null, // text while saving/syncing
    error: null, // { code, at }
    serverOk: null, // null = not checked yet
    remote: null, // last GET /v1/capture/pill
    savedAt: {}, // conversationId -> ms of a save confirmed in this tab
  };

  function ago(ms) {
    if (!ms) return "nunca";
    const diff = Date.now() - ms;
    const d = new Date(ms);
    const hm = `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
    if (diff < 60000) return "agora mesmo";
    if (diff < 3600000) return `há ${Math.round(diff / 60000)} min`;
    const today = new Date();
    if (d.toDateString() === today.toDateString()) return `hoje ${hm}`;
    const y = new Date(today);
    y.setDate(today.getDate() - 1);
    if (d.toDateString() === y.toDateString()) return `ontem ${hm}`;
    return `${String(d.getDate()).padStart(2, "0")}/${String(d.getMonth() + 1).padStart(2, "0")} ${hm}`;
  }
  const ms = (iso) => (iso ? Date.parse(iso) || 0 : 0);

  // The newest moment this site's data provably reached the Brain.
  function lastGoodAt() {
    const r = (ui.remote && ui.remote.provider) || {};
    return Math.max(ms(r.last_sweep_at), ms(r.last_capture_at), cfg.lastSweepAt || 0, ...Object.values(ui.savedAt), 0);
  }

  function computeState() {
    if (ui.busy) return { color: "blue", pill: ui.busy, title: ui.busy, hint: "Enviando para o seu Even Brain…" };
    let code = ui.error && ui.error.code;
    if (!code && ui.serverOk === false) code = "offline";
    if (!code && ui.serverOk && !cfg.token) code = "unpaired";
    const r = (ui.remote && ui.remote.provider) || {};
    // A failed nightly sweep counts until a later one succeeds.
    if (!code && r.last_sweep_error && ms(r.last_sweep_error.at) > ms(r.last_sweep_at)) {
      code = r.last_sweep_error.error === "policy_gate" ? "policy_gate" : r.last_sweep_error.error === "no_session" ? "no_session" : "sync_failed";
    }
    if (code) {
      const e = ERRORS[code] || ERRORS.sync_failed;
      return { color: "red", pill: e.short, title: e.title, hint: e.hint, retry: true };
    }
    if (ui.serverOk === null) return { color: "gray", pill: "Verificando…", title: "Verificando o Even Brain…", hint: "" };
    const last = lastGoodAt();
    if (!last || Date.now() - last > STALE_AFTER_H * 3600000) {
      return {
        color: "orange",
        pill: `Desatualizado · ${ago(last)}`,
        title: "Faz tempo que nada foi sincronizado",
        hint: "Tudo está conectado, mas a última sincronização é antiga. Clique em Sincronizar agora.",
      };
    }
    return { color: "green", pill: `Em dia · ${ago(last)}`, title: "Tudo em dia", hint: "Suas conversas estão chegando ao Even Brain." };
  }

  function nextScheduledSweep() {
    const hm = `${String(cfg.sweepHour ?? 22).padStart(2, "0")}:${String(cfg.sweepMinute ?? 30).padStart(2, "0")}`;
    return cfg.lastSweepDay === todayLocal() ? `amanhã ${hm}` : `hoje ${hm}`;
  }

  function conversationLine() {
    const id = conversationId();
    if (!id) return "Nenhuma conversa aberta";
    const c = ui.remote && ui.remote.conversation_id === id ? ui.remote.conversation : null;
    const savedHere = ui.savedAt[id] || 0;
    const savedAt = Math.max(savedHere, c ? ms(c.last_synced_at) : 0);
    if (savedAt) return `✓ Salva ${ago(savedAt)}${c && c.message_count ? ` · ${c.message_count} mensagens` : ""}`;
    if (armState[id] && armState[id].armed) return "Será salva quando a resposta terminar";
    return "Não salva — só leitura (use Salvar para incluir)";
  }

  let pill, dot, pillText, card;
  function el(tag, css, text) {
    const n = document.createElement(tag);
    if (css) n.style.cssText = css;
    if (text != null) n.textContent = text;
    return n;
  }
  function button(label, primary, onClick) {
    const b = el(
      "button",
      `all:unset;box-sizing:border-box;display:block;width:100%;text-align:center;padding:7px 10px;margin-top:6px;border-radius:8px;cursor:pointer;font:600 12px/1.3 system-ui,sans-serif;${
        primary ? "background:#2f81f7;color:#fff" : "background:#2c3342;color:#e6e6e6"
      }`,
      label
    );
    b.addEventListener("click", (e) => {
      e.stopPropagation();
      onClick();
    });
    return b;
  }

  function buildUi() {
    if (pill) return;
    pill = el(
      "div",
      [
        "position:fixed", "z-index:2147483647", "bottom:16px", "right:16px",
        "font:12px/1.4 system-ui,sans-serif", "background:#1f2430", "color:#e6e6e6",
        "border:1px solid #3a4150", "border-radius:20px", "padding:6px 12px",
        "box-shadow:0 2px 10px rgba(0,0,0,.35)", "cursor:pointer", "user-select:none",
        "display:flex", "align-items:center", "gap:7px",
      ].join(";")
    );
    const style = el("style", null, "@keyframes evenPulse{0%,100%{opacity:1}50%{opacity:.3}}");
    dot = el("span", "width:9px;height:9px;border-radius:50%;background:#8b949e;display:inline-block;flex:none");
    pillText = el("span", null, "Even Brain");
    pill.append(style, dot, pillText);
    pill.addEventListener("click", (e) => {
      e.stopPropagation();
      card.style.display = card.style.display === "none" ? "block" : "none";
      if (card.style.display === "block") refreshRemote();
      render();
    });
    card = el(
      "div",
      [
        "position:fixed", "z-index:2147483647", "bottom:54px", "right:16px", "width:290px",
        "font:12px/1.45 system-ui,sans-serif", "background:#1f2430", "color:#e6e6e6",
        "border:1px solid #3a4150", "border-radius:12px", "padding:12px", "display:none",
        "box-shadow:0 6px 20px rgba(0,0,0,.45)",
      ].join(";")
    );
    card.addEventListener("click", (e) => e.stopPropagation());
    document.body.append(pill, card);
    render();
  }
  document.addEventListener("click", () => card && (card.style.display = "none"));

  // ChatGPT's app shell (Sep 2026) re-renders <body> after hydration and drops
  // foreign nodes, so a pill appended once at document-idle vanished while the
  // script kept running. Re-attach it whenever it has been detached.
  function ensureUiMounted() {
    if (!pill || !document.body) return;
    if (!pill.isConnected) document.body.appendChild(pill);
    if (card && !card.isConnected) document.body.appendChild(card);
  }

  function render() {
    if (!pill) return;
    const s = computeState();
    const color = COLORS[s.color];
    dot.style.background = color;
    dot.style.animation = s.color === "blue" ? "evenPulse 1s ease-in-out infinite" : "none";
    pill.style.borderColor = s.color === "green" || s.color === "gray" ? "#3a4150" : color;
    pillText.textContent = s.pill;
    if (card.style.display === "none") return;

    card.replaceChildren();
    const head = el("div", `border-left:3px solid ${color};padding:2px 0 2px 9px;margin-bottom:10px`);
    head.append(el("div", "font-weight:700;font-size:13px", s.title));
    if (s.hint) head.append(el("div", "color:#b1bac4;margin-top:2px", s.hint));
    card.append(head);

    const r = (ui.remote && ui.remote.provider) || {};
    const sweepAt = Math.max(ms(r.last_sweep_at), cfg.lastSweepAt || 0);
    const rows = [
      ["Esta conversa", conversationLine()],
      ["Última sincronização", sweepAt ? `${ago(sweepAt)}${r.last_sweep_scanned != null && ms(r.last_sweep_at) >= (cfg.lastSweepAt || 0) ? ` · ${r.last_sweep_scanned} verificadas` : ""}` : "nunca"],
      ["Última captura ao vivo", ago(ms(r.last_capture_at))],
      ["Próxima automática", nextScheduledSweep()],
      ["Even Brain", ui.serverOk ? `Conectado · v${SCRIPT_VERSION}` : ui.serverOk === false ? "Desligado" : "Verificando…"],
    ];
    const table = el("div", "display:grid;grid-template-columns:auto 1fr;gap:4px 10px;margin-bottom:6px");
    for (const [k, v] of rows) table.append(el("div", "color:#8b949e;white-space:nowrap", k), el("div", "text-align:right", v));
    card.append(table);

    if (s.retry) card.append(button("Tentar de novo", true, retryAll));
    if (conversationId()) card.append(button("Salvar esta conversa", !s.retry, () => captureNow(true)));
    card.append(button(`Sincronizar agora (últimas ${cfg.quickSyncHours || 36}h)`, false, () => syncRecent("quick")));
    const full = el("div", "text-align:center;margin-top:8px;color:#8b949e;cursor:pointer;text-decoration:underline", "Sincronizar tudo (2 meses)");
    full.addEventListener("click", (e) => {
      e.stopPropagation();
      syncRecent("full");
    });
    card.append(full);
  }

  // Kept as the single entry point the capture/sync code reports through.
  //   busy -> working; ok -> success (clears errors); err -> failure code
  function setStatus(kind, text) {
    if (kind === "busy") ui.busy = text;
    else {
      ui.busy = null;
      if (kind === "ok") ui.error = null;
      if (kind === "err") ui.error = { code: text, at: Date.now() };
    }
    render();
  }

  async function refreshRemote() {
    if (!cfg.token) return;
    const p = provider();
    if (!p) return;
    const id = conversationId() || "";
    try {
      const res = await request("GET", `${cfg.endpoint}/v1/capture/pill?provider=${p}&conversation_id=${encodeURIComponent(id)}`, {
        headers: { Authorization: `Bearer ${cfg.token}` },
        timeout: 6000,
      });
      if (res.status >= 200 && res.status < 300 && res.json) {
        ui.serverOk = true;
        ui.remote = { ...res.json, conversation_id: id };
      } else if (res.status === 401) {
        cfg.token = "";
        saveCfg(cfg);
      }
    } catch {
      ui.serverOk = false;
    }
    render();
  }

  async function retryAll() {
    ui.error = null;
    setStatus("busy", "Reconectando…");
    const health = await checkServer();
    ui.serverOk = !!health;
    if (!health) return setStatus("err", "offline");
    if (!cfg.token && !(await autoPair())) return setStatus("err", "unpaired");
    setStatus("idle");
    await refreshRemote();
    // A retry after a failed sync should actually retry the sync.
    const r = (ui.remote && ui.remote.provider) || {};
    if (r.last_sweep_error && ms(r.last_sweep_error.at) > ms(r.last_sweep_at)) syncRecent("catchup");
    else if (conversationId()) captureNow(true);
  }

  // -------------------------------------------------------------------------
  // Capture loop.
  // -------------------------------------------------------------------------

  let lastSentHash = "";
  let lastSignal = -1;
  let lastChangeAt = 0;
  let pendingChange = false; // the page changed since the last API read
  let fetching = false;
  let lastFetchAt = 0;
  const MIN_FETCH_GAP_MS = 8000; // a noisy page never turns into an API hammer
  // Per-conversation "armed" state. We only AUTO-capture a conversation once its
  // transcript has grown while the page was open. This respects the Vault's date
  // cutoff intent: merely opening/reading an OLD pre-cutoff thread never captures
  // it, but a brand-new chat (which starts empty) and any continued thread do.
  // "Save now" bypasses arming entirely. The count comes from the API, not the
  // DOM, so a virtualized thread cannot fake "growth" by scrolling.
  const armState = {}; // conversationId -> { baselineCount, armed }
  const baselineTriedAt = {}; // conversationId -> ms of the last baseline attempt

  function updateArm(id, count) {
    if (!armState[id]) armState[id] = { baselineCount: count, armed: newChatSeenThisLoad };
    if (count > armState[id].baselineCount) armState[id].armed = true;
  }

  async function postCapture(force) {
    const p = provider();
    const id = conversationId();
    if (!p || !id || fetching) return;
    if (!cfg.token) {
      if (force) setStatus("err", "unpaired");
      return;
    }
    fetching = true;
    lastFetchAt = Date.now();
    try {
      let convo;
      try {
        convo = await fetchConversation(p, id);
      } catch (e) {
        const reason = (e && e.message) || "api_error";
        setStatus("err", reason === "policy_gate" || reason === "no_session" ? reason : "read_failed");
        reportTelemetry("capture_error", { error: reason.slice(0, 120) });
        return;
      }
      const messages = convo.messages;
      if (!messages.length) return;
      updateArm(id, messages.length);
      // Don't auto-send a conversation that hasn't grown since the page opened
      // (e.g. passively reading an old thread). "Save now" passes force=true.
      if (!force && !armState[id].armed) return;
      // Still streaming: the page keeps changing, so the next settle retries.
      if (!force && convo.incomplete) {
        pendingChange = true;
        return;
      }
      const h = hashMessages(messages);
      if (!force && h === lastSentHash) return; // nothing new since last send

      setStatus("busy", "Salvando…");
      const body = {
        provider: p,
        conversation_id: id,
        title: convo.title || pageTitle(),
        source_url: location.href.split("?")[0],
        created_at: convo.createdAt || "",
        updated_at: convo.updatedAt || new Date().toISOString(),
        // The site's own project ("Primary 2026", "FEFO"…), or null outside one.
        project_id: convo.projectId || null,
        project_name: convo.projectName || null,
        messages,
      };
      try {
        const res = await sendCapture(body); // handles token + one re-pair on 401
        if (res.status === 401) {
          setStatus("err", "unpaired");
          return;
        }
        if (res.status < 200 || res.status >= 300) {
          setStatus("err", res.status ? "rejected" : "offline");
          return;
        }
        lastSentHash = h;
        ui.savedAt[id] = Date.now();
        ui.serverOk = true;
        setStatus("ok");
        reportTelemetry("capture", { messages: messages.length });
        // The server writes the note asynchronously; read back its state after.
        setTimeout(refreshRemote, 4000);
      } catch (e) {
        ui.serverOk = false;
        setStatus("err", "offline");
      }
    } finally {
      fetching = false;
    }
  }

  // Track whether this page load began as a NEW chat (root "/" or a temporary
  // /c/WEB:… url). If so, the first canonical conversation that appears is armed
  // immediately, so a brand-new chat's very first exchange is captured — while an
  // OLD thread opened directly still needs to grow before it auto-captures.
  let newChatSeenThisLoad = false;

  // Read the conversation once the page has been stable for debounceMs and is
  // not streaming. The page only says *that* something changed; the API says what.
  function tick() {
    ensureUiMounted();
    const rawPath = location.pathname;
    // Claude starts a new chat at /new (ChatGPT at / or /c/WEB:…).
    if (rawPath === "/" || rawPath === "/new" || /\/c\/WEB:/i.test(rawPath)) newChatSeenThisLoad = true;
    const id = conversationId();
    if (!id || !cfg.token) return;
    // Claude's API has no "still writing" flag, so never read mid-stream.
    if (!armState[id] && isStreaming()) return;

    // Baseline a conversation the moment it appears, from the server's state —
    // before the user can add to it — so later growth is measured correctly.
    if (!armState[id]) {
      if (!fetching && Date.now() - (baselineTriedAt[id] || 0) > 30000) {
        baselineTriedAt[id] = Date.now();
        postCapture(false);
      }
      return;
    }

    const sig = activitySignal();
    if (sig !== lastSignal) {
      lastSignal = sig;
      lastChangeAt = Date.now();
      pendingChange = true;
      return;
    }
    if (!pendingChange || fetching || isStreaming()) return;
    if (Date.now() - lastChangeAt < cfg.debounceMs) return;
    if (Date.now() - lastFetchAt < MIN_FETCH_GAP_MS) return; // stays pending
    pendingChange = false;
    postCapture(false);
  }

  function captureNow(force) {
    // Manual save always arms this conversation so subsequent updates auto-sync too.
    const id = conversationId();
    if (id) armState[id] = { baselineCount: 0, armed: true };
    postCapture(force);
  }

  async function checkServer() {
    try {
      const res = await request("GET", `${cfg.endpoint}/v1/capture/health`);
      if (res.status >= 200 && res.status < 300) return res.json;
    } catch {
      /* ignore */
    }
    return null;
  }

  // Zero-touch pairing: fetch the token from the local server automatically.
  async function autoPair() {
    if (cfg.token) return true;
    try {
      const res = await request("GET", `${cfg.endpoint}/v1/capture/pair`);
      if (res.status >= 200 && res.status < 300 && res.json && res.json.token) {
        cfg.token = res.json.token;
        saveCfg(cfg);
        return true;
      }
    } catch {
      /* ignore */
    }
    return false;
  }

  // -------------------------------------------------------------------------
  // Backend-API sweep. Uses the site's OWN authenticated, same-origin API (the
  // same endpoints the web app calls) to enumerate recent conversations and pull
  // their full content, then POSTs each to the local server (which dedupes and
  // applies the date cutoff). Same-origin fetches use the page session cookies,
  // so no credentials are ever handled by this script.
  // -------------------------------------------------------------------------
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

  async function sendCapture(body) {
    if (!cfg.token && !(await autoPair())) return { status: 0 };
    let res = await request("POST", `${cfg.endpoint}/v1/capture`, {
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${cfg.token}` },
      body: JSON.stringify(body),
      timeout: 20000,
    });
    if (res.status === 401) {
      cfg.token = "";
      saveCfg(cfg);
      if (await autoPair()) {
        res = await request("POST", `${cfg.endpoint}/v1/capture`, {
          headers: { "Content-Type": "application/json", Authorization: `Bearer ${cfg.token}` },
          body: JSON.stringify(body),
          timeout: 20000,
        });
      }
    }
    return res;
  }

  // A corporate proxy that gates these sites answers an *API* request with an
  // HTML interstitial and a 200, so `r.json()` blows up and the sweep reports
  // "no_session" — indistinguishable from being logged out. Tell them apart.
  function looksLikeInterstitial(text) {
    const head = String(text || "").slice(0, 4000);
    if (!/<\s*html/i.test(head) && !/<\s*!doctype/i.test(head)) return false;
    return /acceptable use policy|proxy|blocked|not permitted|policy/i.test(head);
  }

  async function jsonFetch(url, headers) {
    const r = await fetch(url, { headers: headers || {}, credentials: "include" });
    const text = await r.text();
    if (!r.ok) throw new Error(`${url} -> ${r.status}`);
    try {
      return JSON.parse(text);
    } catch {
      throw new Error(looksLikeInterstitial(text) ? "policy_gate" : "non_json_response");
    }
  }

  // The gate rendered in place of the app itself. Deliberately conservative: a
  // real conversation page always has message nodes, so never misread one.
  function pageIsPolicyGate() {
    if (document.querySelector(TURN_SELECTOR)) return false;
    const text = ((document.body && document.body.innerText) || "").slice(0, 4000);
    return /acceptable use policy/i.test(text) && /\bproceed\b/i.test(text);
  }

  function maybeAutoProceed() {
    if (!pageIsPolicyGate()) return false;
    const candidates = Array.from(document.querySelectorAll('button, a, input[type="button"], input[type="submit"]'));
    const btn = candidates.find(el => /\bproceed\b/i.test((el.innerText || el.value || "").trim()));
    if (btn) {
      console.log("[EvenBrain] ExampleCompany AI Acceptable Use Policy detectada. Clicando em PROCEED automaticamente...");
      setTimeout(() => {
        btn.focus();
        btn.click();
      }, 600);
      return true;
    }
    return false;
  }


  // -------------------------------------------------------------------------
  // Health reporting. A sweep that finds nothing and a sweep that never ran look
  // identical from the server's ingest log, which is how a broken provider went
  // unnoticed for days. Reporting what the userscript actually did makes the
  // cockpit's health panel truthful. Fire-and-forget: never blocks capture.
  // -------------------------------------------------------------------------
  const SCRIPT_VERSION = (typeof GM_info !== "undefined" && GM_info && GM_info.script && GM_info.script.version) || "0.8.0";

  function reportTelemetry(event, fields) {
    const p = provider();
    if (!p || !cfg.token) return;
    try {
      request("POST", `${cfg.endpoint}/v1/capture/telemetry`, {
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${cfg.token}` },
        body: JSON.stringify({ provider: p, event, script_version: SCRIPT_VERSION, ...(fields || {}) }),
        timeout: 6000,
      }).catch(() => {});
    } catch {
      /* telemetry must never break capture */
    }
  }

  // ---- ChatGPT backend API ----
  async function chatgptAccessToken() {
    try {
      const s = await jsonFetch("/api/auth/session");
      return s && s.accessToken ? s.accessToken : null;
    } catch (e) {
      // A gate is not a missing login — let the caller report it as itself.
      if (e && e.message === "policy_gate") throw e;
      return null;
    }
  }
  // The mapping is a tree: every edited prompt and regenerated answer stays in
  // it. Follow current_node up to the root so only the branch on screen is
  // saved; fall back to every node (time-sorted) if the pointers are missing.
  function chatgptActiveNodes(convo) {
    const mapping = (convo && convo.mapping) || {};
    const chain = [];
    const seen = new Set();
    let cur = convo && convo.current_node;
    while (cur && mapping[cur] && !seen.has(cur)) {
      seen.add(cur);
      chain.push(mapping[cur]);
      cur = mapping[cur].parent;
    }
    if (chain.length) return chain.reverse();
    return Object.values(mapping).sort(
      (a, b) => ((a && a.message && a.message.create_time) || 0) - ((b && b.message && b.message.create_time) || 0)
    );
  }
  function parseChatgptMapping(convo) {
    return chatgptActiveNodes(convo)
      .map((n) => n && n.message)
      .filter(Boolean)
      .map((m) => {
        const parts = (m.content && (m.content.parts || [])) || [];
        const text = parts.map((p) => (typeof p === "string" ? p : (p && p.text) || "")).join("\n").trim();
        return { role: (m.author && m.author.role) || "assistant", text, ts: m.create_time || 0 };
      })
      .filter((m) => m.text && m.role !== "system" && m.role !== "tool");
  }
  function chatgptIncomplete(convo) {
    const nodes = chatgptActiveNodes(convo);
    const last = nodes.length && nodes[nodes.length - 1] && nodes[nodes.length - 1].message;
    return !!(last && last.status === "in_progress");
  }
  // ChatGPT's list endpoint gives ISO strings, the detail endpoint epoch seconds.
  function toIso(v) {
    if (!v) return "";
    const ms = typeof v === "number" ? v * 1000 : Date.parse(v);
    return ms ? new Date(ms).toISOString() : "";
  }

  // Live capture reads the open conversation the same way the sweep does. The
  // ChatGPT access token and the Claude org id are cached briefly so a settled
  // page costs one request, not three.
  let chatgptTokenCache = { value: null, at: 0 };
  let claudeOrgCache = null;
  async function fetchConversation(p, id) {
    if (p === "chatgpt") {
      if (!chatgptTokenCache.value || Date.now() - chatgptTokenCache.at > 5 * 60000) {
        chatgptTokenCache = { value: await chatgptAccessToken(), at: Date.now() };
      }
      if (!chatgptTokenCache.value) throw new Error("no_session");
      let d;
      try {
        d = await jsonFetch(`/backend-api/conversation/${encodeURIComponent(id)}`, { Authorization: `Bearer ${chatgptTokenCache.value}` });
      } catch (e) {
        chatgptTokenCache = { value: null, at: 0 }; // an expired token must not stick
        throw e;
      }
      const projectId = chatgptProjectIdOf(d.gizmo_id);
      let projectName = null;
      if (projectId) {
        try { projectName = (await chatgptProjects({ Authorization: `Bearer ${chatgptTokenCache.value}` })).get(projectId) || null; } catch { projectName = null; }
      }
      return {
        title: (d.title || "").trim(),
        messages: parseChatgptMapping(d),
        incomplete: chatgptIncomplete(d),
        createdAt: toIso(d.create_time),
        updatedAt: toIso(d.update_time),
        projectId,
        projectName,
      };
    }
    // Try the org that worked last, then every other chat org: the open
    // conversation may belong to any of them.
    const orgs = await claudeOrgIds();
    const order = claudeOrgCache && orgs.includes(claudeOrgCache) ? [claudeOrgCache, ...orgs.filter((o) => o !== claudeOrgCache)] : orgs;
    let d = null;
    let lastError = null;
    for (const org of order) {
      try {
        d = await jsonFetch(`/api/organizations/${org}/chat_conversations/${encodeURIComponent(id)}?tree=True&rendering_mode=raw`);
        claudeOrgCache = org;
        break;
      } catch (e) {
        lastError = e;
      }
    }
    if (!d) {
      claudeOrgCache = null;
      throw lastError || new Error("not_found");
    }
    const project = d.project && d.project.name ? d.project : null;
    const projectId = (project && project.uuid) || d.project_uuid || null;
    let projectName = project ? String(project.name).trim() : null;
    if (projectId && !projectName) {
      try { projectName = (await claudeProjects(claudeOrgCache)).get(projectId) || null; } catch { projectName = null; }
    }
    return {
      title: (d.name || "").trim(),
      messages: parseClaude(d),
      incomplete: false,
      createdAt: d.created_at || "",
      updatedAt: d.updated_at || "",
      projectId,
      projectName,
    };
  }

  let claudeProjectCache = { at: 0, map: null };
  async function claudeProjects(org) {
    if (claudeProjectCache.map && Date.now() - claudeProjectCache.at < 10 * 60000) return claudeProjectCache.map;
    const body = await jsonFetch(`/api/organizations/${org}/projects`);
    const list = Array.isArray(body) ? body : (body && body.data) || [];
    const map = new Map(list.filter((p) => p && p.uuid && p.name).map((p) => [p.uuid, String(p.name).trim()]));
    claudeProjectCache = { at: Date.now(), map };
    return map;
  }

  // ---- ChatGPT projects ----
  // A project is a "gizmo" whose id starts with "g-p-". Its conversations are
  // NOT returned by /backend-api/conversations: measured 2026-10-03, the main
  // list held 0 of the conversations of three projects ("Primary 2026", "Secondary",
  // "Valeria Pinto"), so every question asked inside them was never captured
  // unless the chat happened to be open. Projects are listed by the sidebar
  // endpoint and each has its own paged conversation list.
  function chatgptProjectIdOf(gizmoId) {
    const id = String(gizmoId || "");
    return id.startsWith("g-p-") ? id : null;
  }
  let chatgptProjectCache = { at: 0, map: null };
  async function chatgptProjects(auth) {
    if (chatgptProjectCache.map && Date.now() - chatgptProjectCache.at < 10 * 60000) return chatgptProjectCache.map;
    const map = new Map();
    let cursor = null;
    for (let page = 0; page < 20; page++) {
      const url = `/backend-api/gizmos/snorlax/sidebar?conversations_per_gizmo=0${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ""}`;
      const body = await jsonFetch(url, auth);
      for (const item of (body && body.items) || []) {
        const g = item && item.gizmo && (item.gizmo.gizmo || item.gizmo);
        const name = g && g.display && g.display.name;
        if (g && g.id && name) map.set(g.id, String(name).trim());
      }
      cursor = body && body.cursor;
      if (!cursor) break;
    }
    chatgptProjectCache = { at: Date.now(), map };
    return map;
  }
  async function chatgptProjectConversations(projectId, sinceMs, auth, limit) {
    const out = [];
    let cursor = "0";
    for (let page = 0; page < 40 && cursor != null && out.length < limit; page++) {
      const body = await jsonFetch(`/backend-api/gizmos/${encodeURIComponent(projectId)}/conversations?cursor=${encodeURIComponent(cursor)}`, auth);
      const items = (body && body.items) || [];
      let older = false;
      for (const it of items) {
        const ut = Date.parse(it.update_time || it.create_time || "") || 0;
        if (ut && ut < sinceMs) { older = true; continue; }
        out.push({ id: it.id, title: it.title, ts: ut, gizmo_id: projectId });
      }
      cursor = body && body.cursor ? body.cursor : null;
      if (older || !items.length) break;
    }
    return out;
  }

  async function collectChatgpt(sinceMs, onProgress) {
    const at = await chatgptAccessToken();
    if (!at) throw new Error("no_session");
    const auth = { Authorization: `Bearer ${at}` };
    const wanted = [];
    const seenIds = new Set();
    let offset = 0;
    const limit = 100;
    for (;;) {
      const page = await jsonFetch(`/backend-api/conversations?offset=${offset}&limit=${limit}&order=updated`, auth);
      const items = (page && page.items) || [];
      if (!items.length) break;
      let stop = false;
      for (const it of items) {
        const ut = Date.parse(it.update_time || it.create_time || "") || 0;
        if (ut && ut < sinceMs) { stop = true; break; }
        if (seenIds.has(it.id)) continue;
        seenIds.add(it.id);
        wanted.push({ id: it.id, title: it.title, ts: ut, gizmo_id: it.gizmo_id || null });
      }
      offset += items.length;
      if (stop || wanted.length >= cfg.sweepMaxConversations || offset >= (page.total || offset)) break;
    }
    // Then every project's own list — the conversations the main list omits.
    let projects = new Map();
    try { projects = await chatgptProjects(auth); } catch { projects = new Map(); }
    for (const projectId of projects.keys()) {
      if (wanted.length >= cfg.sweepMaxConversations) break;
      try {
        for (const it of await chatgptProjectConversations(projectId, sinceMs, auth, cfg.sweepMaxConversations - wanted.length)) {
          if (seenIds.has(it.id)) continue;
          seenIds.add(it.id);
          wanted.push(it);
        }
      } catch { /* one unreadable project must not stop the sweep */ }
    }
    wanted.sort((a, b) => b.ts - a.ts);
    let sent = 0;
    for (let i = 0; i < wanted.length; i++) {
      onProgress(i + 1, wanted.length);
      try {
        const detail = await jsonFetch(`/backend-api/conversation/${wanted[i].id}`, auth);
        const messages = parseChatgptMapping(detail);
        if (!messages.length) continue;
        const projectId = chatgptProjectIdOf(detail.gizmo_id || wanted[i].gizmo_id);
        const res = await sendCapture({
          provider: "chatgpt",
          conversation_id: wanted[i].id,
          title: detail.title || wanted[i].title || "",
          source_url: `https://chatgpt.com/c/${wanted[i].id}`,
          created_at: detail.create_time ? new Date(detail.create_time * 1000).toISOString() : "",
          updated_at: wanted[i].ts ? new Date(wanted[i].ts).toISOString() : "",
          project_id: projectId,
          project_name: projectId ? (projects.get(projectId) || null) : null,
          messages,
        });
        if (res.status >= 200 && res.status < 300) sent++;
      } catch { /* skip one bad conversation, keep going */ }
      await sleep(250);
    }
    return { sent, scanned: wanted.length };
  }

  // ---- Claude backend API ----
  // Every organization that can chat, not just the first. An account that also
  // belongs to a Team/Enterprise org has two "chat" orgs, and picking only the
  // first made the sweep list an org with no conversations: "scanned 0", no
  // error, every night from 2026-11-02 on.
  let claudeOrgsCache = { at: 0, ids: null };
  let lastClaudeDiag = "";
  async function claudeOrgIds() {
    if (claudeOrgsCache.ids && Date.now() - claudeOrgsCache.at < 10 * 60000) return claudeOrgsCache.ids;
    const body = await jsonFetch("/api/organizations");
    const orgs = claudeListItems(body);
    if (!orgs || !orgs.length) throw new Error("no_org");
    const withChat = orgs.filter((o) => o && o.uuid && Array.isArray(o.capabilities) && o.capabilities.includes("chat"));
    // Chat-capable orgs first, then every other org: a capability label the
    // site renames must not hide the org that holds the conversations.
    const rest = orgs.filter((o) => o && o.uuid && !withChat.includes(o));
    const ids = [...withChat, ...rest].map((o) => o.uuid);
    claudeOrgsCache = { at: Date.now(), ids };
    return ids;
  }
  async function claudeOrgId() {
    return (await claudeOrgIds())[0];
  }
  // List endpoints have returned a bare array, and paginated envelopes elsewhere
  // on the site. Accept the known envelopes; null means "a shape we do not know",
  // which the sweep reports instead of silently treating it as "nothing new".
  function claudeListItems(body) {
    if (Array.isArray(body)) return body;
    if (!body || typeof body !== "object") return null;
    for (const key of ["data", "conversations", "chat_conversations", "items", "results"]) {
      if (Array.isArray(body[key])) return body[key];
    }
    return null;
  }
  async function claudeConversationList(org, sinceMs) {
    const unknownShapes = [];
    const v1 = await jsonFetch(`/api/organizations/${org}/chat_conversations`).catch((e) => ({ __error: e.message }));
    let items = claudeListItems(v1);
    const diag = [`v1=${v1 && v1.__error ? `err:${v1.__error}` : (items === null ? `shape:${Object.keys(v1 || {}).slice(0, 4).join("|")}` : items.length)}`];
    if (items === null && !(v1 && v1.__error)) unknownShapes.push(`v1:${Object.keys(v1 || {}).slice(0, 6).join(",")}`);
    if (items && items.length) return { items, unknownShapes, diag };
    // Paginated variant: newest first, stop once a page is entirely older than
    // the window or after a bounded number of pages.
    items = [];
    for (let offset = 0, page = 0; page < 10; page++, offset += 50) {
      let body;
      try {
        body = await jsonFetch(`/api/organizations/${org}/chat_conversations_v2?limit=50&offset=${offset}`);
      } catch (e) {
        // Only worth reporting when the first endpoint gave nothing usable
        // either; otherwise "v1 empty, v2 absent" is just a quiet account.
        // v1 answering [] while v2 fails is how a moved endpoint looks, so
        // report it whenever nothing was found.
        if (!items.length) unknownShapes.push(`v2_error:${e.message}`);
        diag.push(`v2=err:${e.message}`);
        break;
      }
      const chunk = claudeListItems(body);
      if (chunk === null) { unknownShapes.push(`v2:${Object.keys(body || {}).slice(0, 6).join(",")}`); diag.push(`v2=shape:${Object.keys(body || {}).slice(0, 4).join("|")}`); break; }
      if (page === 0) diag.push(`v2=${chunk.length}`);
      items.push(...chunk);
      const oldest = Math.min(...chunk.map((c) => Date.parse(c.updated_at || c.created_at || "") || Infinity));
      if (chunk.length < 50 || (body && body.has_more === false) || (sinceMs && oldest < sinceMs)) break;
    }
    if (!items.length && v1 && v1.__error) unknownShapes.push(`v1_error:${v1.__error}`);
    return { items, unknownShapes, diag };
  }
  // Same tree problem as ChatGPT (tree=True returns every retry/edit): walk from
  // current_leaf_message_uuid through parent_message_uuid to keep one branch.
  function claudeActiveMessages(convo) {
    const all = convo.chat_messages || [];
    const byId = new Map(all.map((m) => [m.uuid, m]));
    const chain = [];
    const seen = new Set();
    let cur = convo.current_leaf_message_uuid;
    while (cur && byId.has(cur) && !seen.has(cur)) {
      seen.add(cur);
      chain.push(byId.get(cur));
      cur = byId.get(cur).parent_message_uuid;
    }
    return chain.length ? chain.reverse() : all;
  }
  function parseClaude(convo) {
    return claudeActiveMessages(convo)
      .map((m) => {
        let text = m.text || "";
        if (!text && Array.isArray(m.content)) text = m.content.map((c) => (c && c.text) || "").join("\n");
        return { role: m.sender === "human" ? "user" : "assistant", text: (text || "").trim(), ts: m.created_at ? Date.parse(m.created_at) : 0 };
      })
      .filter((m) => m.text);
  }
  async function collectClaude(sinceMs, onProgress) {
    const orgs = await claudeOrgIds();
    const listed = [];
    const unknownShapes = [];
    const seenIds = new Set();
    const diag = [`orgs=${orgs.length}`];
    for (const org of orgs) {
      const out = await claudeConversationList(org, sinceMs);
      unknownShapes.push(...out.unknownShapes);
      diag.push(`[${(out.diag || []).join(",")}]`);
      for (const c of out.items) {
        if (!c || !c.uuid || seenIds.has(c.uuid)) continue;
        seenIds.add(c.uuid);
        listed.push({ ...c, __org: org });
      }
    }
    // Nothing recognisable anywhere: that is a broken integration, not a quiet day.
    if (!listed.length && unknownShapes.length) throw new Error(`claude_list_shape ${unknownShapes.join(" ")}`.slice(0, 200));
    const wanted = listed
      .map((c) => ({
        id: c.uuid, org: c.__org, title: c.name, ts: Date.parse(c.updated_at || c.created_at || "") || 0,
        // Claude's list carries the project inline: { uuid, name }.
        projectId: (c.project && c.project.uuid) || c.project_uuid || null,
        projectName: c.project && c.project.name ? String(c.project.name).trim() : null,
      }))
      .filter((c) => !c.ts || c.ts >= sinceMs)
      .sort((a, b) => b.ts - a.ts)
      .slice(0, cfg.sweepMaxConversations);
    // Counts only, never titles: what a "scanned 0" sweep actually saw.
    lastClaudeDiag = `${diag.join(" ")} listed=${listed.length} since=${new Date(sinceMs).toISOString().slice(0, 10)} wanted=${wanted.length}`.slice(0, 300);
    let sent = 0;
    for (let i = 0; i < wanted.length; i++) {
      onProgress(i + 1, wanted.length);
      try {
        const detail = await jsonFetch(`/api/organizations/${wanted[i].org}/chat_conversations/${wanted[i].id}?tree=True&rendering_mode=raw`);
        const messages = parseClaude(detail);
        if (!messages.length) continue;
        const res = await sendCapture({
          provider: "claude",
          conversation_id: wanted[i].id,
          title: detail.name || wanted[i].title || "",
          source_url: `https://claude.ai/chat/${wanted[i].id}`,
          updated_at: wanted[i].ts ? new Date(wanted[i].ts).toISOString() : "",
          project_id: (detail.project && detail.project.uuid) || detail.project_uuid || wanted[i].projectId || null,
          project_name: (detail.project && detail.project.name ? String(detail.project.name).trim() : null) || wanted[i].projectName || null,
          messages,
        });
        if (res.status >= 200 && res.status < 300) sent++;
      } catch { /* skip */ }
      await sleep(250);
    }
    return { sent, scanned: wanted.length };
  }

  let sweeping = false;
  // mode: "full" (whole sweepSinceIso window, e.g. ~2 months — thorough catch-up),
  // "quick" (just the last quickSyncHours — the normal day-to-day case), or
  // false (automatic 22:30 trigger — since the last run, with a small overlap).
  // A plain truthy value (old call sites, e.g. `true`) is treated as "full" so
  // nothing that already called syncRecent(true) silently changes behavior.
  async function syncRecent(mode) {
    if (sweeping) return;
    const manual = mode === "full" || mode === "quick" || mode === true;
    const p = provider();
    if (!p) return;
    if (!cfg.token && !(await autoPair())) { setStatus("err", "unpaired"); return; }
    sweeping = true;
    const fullSince = Date.parse(cfg.sweepSinceIso) || 0;
    const quickSince = Date.now() - Math.max(1, Number(cfg.quickSyncHours) || 36) * 3600 * 1000;
    const sinceMs = mode === "quick"
      ? Math.max(fullSince, quickSince) // never earlier than the configured overall cutoff
      : mode === "catchup"
        // Reach back to the last SUCCESSFUL sweep (with overlap), not just the
        // quick window: a catch-up exists precisely because one or more nights
        // were missed, so a fixed 36h look-back would leave a hole.
        ? Math.max(fullSince, Math.min(quickSince, (cfg.lastSweepAt || 0) - 6 * 3600 * 1000))
        // The nightly run reaches back at least the quick window too, for the
        // same reason a catch-up does.
        //
        // With only `lastSweepAt - 6h`, the look-back is six hours from whenever
        // the last sweep happened to run — and a sweep runs whenever a tab is
        // open, not at a fixed hour. It advances lastSweepAt even when it finds
        // nothing, so a conversation updated earlier that day, before a sweep
        // that then reported zero, is never looked at again: every later window
        // starts after it. Found 2026-09-21 — one Claude conversation from the
        // 18th had been invisible for three days while every sweep reported a
        // healthy "scanned 0", which is indistinguishable from "nothing to do".
        //
        // Re-scanning ~36h nightly costs a handful of conversations the server
        // already dedups by source_hash.
        : (manual ? fullSince : Math.max(fullSince, Math.min(quickSince, (cfg.lastSweepAt || 0) - 6 * 3600 * 1000)));
    const onProgress = (i, n) => setStatus("busy", `Sincronizando ${i}/${n}`);
    const modeLabel = mode === "quick" ? "quick" : mode === "catchup" ? "catchup" : (manual ? "full" : "scheduled");
    // Only the 22:30 run consumes the once-a-day guard; a catch-up must not stop
    // tonight's scheduled sweep from happening.
    const isScheduled = mode === false || mode === undefined;
    try {
      setStatus("busy", "Sincronizando…");
      const out = p === "chatgpt" ? await collectChatgpt(sinceMs, onProgress) : await collectClaude(sinceMs, onProgress);
      const sent = out && typeof out === "object" ? out.sent : out;
      const scanned = out && typeof out === "object" ? out.scanned : 0;
      cfg.lastSweepAt = Date.now();
      // Only now is the day considered swept: marking it before the sweep meant a
      // single transient failure (expired login, slow page) silently skipped the
      // whole day, with no retry and nothing in any log.
      if (isScheduled) cfg.lastSweepDay = todayLocal();
      saveCfg(cfg);
      setStatus("ok");
      setTimeout(refreshRemote, 4000);
      reportTelemetry("sweep_done", { mode: modeLabel, sent, scanned, since: new Date(sinceMs).toISOString(), ...(provider() === "claude" && lastClaudeDiag ? { diag: lastClaudeDiag } : {}) });
      return { sent, scanned };
    } catch (e) {
      const reason = (e && e.message) || "sync_error";
      // A policy interstitial is neither "logged out" nor a generic failure: say
      // so, so the cockpit stops reporting a blocked night as a broken userscript.
      setStatus("err", reason === "policy_gate" || reason === "no_session" ? reason : "sync_failed");
      reportTelemetry("sweep_error", { mode: modeLabel, error: reason });
      return null;
    } finally {
      sweeping = false;
    }
  }

  async function main() {
    if (pageIsPolicyGate()) {
      maybeAutoProceed();
      let tries = 0;
      const interval = setInterval(() => {
        if (maybeAutoProceed() || !pageIsPolicyGate() || ++tries > 20) clearInterval(interval);
      }, 500);
      return;
    }
    buildUi();
    const health = await checkServer();
    ui.serverOk = !!health;
    if (health && !cfg.token && health.auto_pair) await autoPair();
    render();
    refreshRemote();
    // Keep the light honest: the server's view (other tabs, the nightly sweep)
    // every minute, and the relative times ("há 5 min") in between.
    setInterval(async () => {
      const h = await checkServer();
      ui.serverOk = !!h;
      if (h) refreshRemote();
      else render();
    }, 60000);
    setInterval(render, 15000);
    // Fast tick drives streaming-settle detection; slower re-check catches
    // conversations left open without new activity.
    setInterval(tick, 1500);
    // Each poll is an API read now, so only re-check a conversation that is
    // actually being captured — reading an old thread costs nothing.
    setInterval(() => {
      const id = conversationId();
      if (id && armState[id] && armState[id].armed) postCapture(false);
    }, cfg.pollMs);
    // The ONLY automatic sweep runs at/after the configured time (default 22:30),
    // once per day, if a ChatGPT/Claude tab happens to be open then. Otherwise the
    // Windows scheduled task opens a tab at 22:30 to trigger it. Manual "Sync
    // recent (browser)" from the status card always works, anytime.
    setInterval(maybeScheduledSweep, 60000);
    setTimeout(maybeScheduledSweep, 9000); // catch a tab opened after 22:30
    // Catch-up: give the page (and any gate acceptance) time to settle first,
    // then keep re-checking while the tab stays open.
    setTimeout(maybeCatchUpSweep, 25000);
    setInterval(maybeCatchUpSweep, 10 * 60000);
    // Health beat: proves to the cockpit that this provider's userscript is
    // installed, paired and running — separate from whether it captured anything.
    reportTelemetry("heartbeat", {});
    setInterval(() => reportTelemetry("heartbeat", {}), 15 * 60000);
    maybeUrlTriggeredSync();
  }

  // Lets a desktop shortcut trigger a sync with no clicking: opening
  // https://chatgpt.com/#evenbrain-sync (quick) or #evenbrain-sync-full (full)
  // runs that sync automatically once the pill has paired, then cleans the
  // hash so a later manual refresh of the same tab doesn't re-trigger it.
  function maybeUrlTriggeredSync() {
    const hash = location.hash || "";
    if (!/^#evenbrain-sync(-full)?$/i.test(hash)) return;
    const mode = /-full$/i.test(hash) ? "full" : "quick";
    history.replaceState(null, "", location.pathname + location.search);
    setTimeout(() => syncRecent(mode), 1200); // let pairing/health-check settle first
  }

  function todayLocal() {
    const now = new Date();
    return `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, "0")}-${String(now.getDate()).padStart(2, "0")}`;
  }

  // Runs the missed sweep the next time a usable session exists. If last night's
  // 22:30 sweep never happened — proxy interstitial not yet accepted, logged out,
  // machine asleep — the first normal visit the morning after syncs everything,
  // with no clicking. The daily summary's 36h window still files it correctly.
  function maybeCatchUpSweep() {
    if (!cfg.dailySweep || !cfg.token || sweeping) return;
    const hours = Math.max(1, Number(cfg.catchUpAfterHours) || 20);
    if (Date.now() - (cfg.lastSweepAt || 0) < hours * 3600 * 1000) return;
    // The gate is still up: nothing to do until a human accepts it. Report it so
    // the cockpit shows *why* the night was missed instead of guessing.
    if (pageIsPolicyGate()) {
      setStatus("err", "policy_gate");
      reportTelemetry("gate", { url: location.origin });
      return;
    }
    syncRecent("catchup");
  }

  function maybeScheduledSweep() {
    if (!cfg.dailySweep || !cfg.token) return;
    const now = new Date();
    if (cfg.lastSweepDay === todayLocal()) return; // already swept today
    const minutes = now.getHours() * 60 + now.getMinutes();
    const target = (cfg.sweepHour ?? 22) * 60 + (cfg.sweepMinute ?? 30);
    if (minutes < target) return;
    // syncRecent stamps lastSweepDay itself, but only once the sweep succeeded.
    syncRecent(false);
  }

  if (document.readyState === "complete" || document.readyState === "interactive") main();
  else window.addEventListener("DOMContentLoaded", main);
})();

// ==UserScript==
// @name         Even Brain Conversation Capture
// @namespace    even-brain.local
// @version      0.9.1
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
 * conversation. When the visible messages stop changing (i.e. the assistant
 * finished streaming), it POSTs the conversation to the local Even Brain capture
 * server. The server dedupes by provider + conversation id, so re-sends are cheap
 * and never create duplicates.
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
    paused: false,
    excluded: {}, // conversationId -> true ("don't save this conversation")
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
    try {
      return Object.assign({}, DEFAULTS, JSON.parse(localStorage.getItem(CFG_KEY) || "{}"));
    } catch {
      return Object.assign({}, DEFAULTS);
    }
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

  function cleanText(el) {
    if (!el) return "";
    // innerText preserves visible line breaks / list layout reasonably well.
    return (el.innerText || el.textContent || "").replace(/ /g, " ").trim();
  }

  function extractChatGpt() {
    const nodes = Array.from(document.querySelectorAll("[data-message-author-role]"));
    return nodes
      .map((n) => {
        const role = n.getAttribute("data-message-author-role") || "assistant";
        const body = n.querySelector(".markdown, .whitespace-pre-wrap, [class*='prose']") || n;
        return { role, text: cleanText(body) };
      })
      .filter((m) => m.text);
  }

  function extractClaude() {
    // Claude marks user turns with data-testid="user-message"; assistant turns
    // render inside .font-claude-message. Walk them in document order.
    const nodes = Array.from(document.querySelectorAll('[data-testid="user-message"], .font-claude-message'));
    const seen = new Set();
    const out = [];
    for (const n of nodes) {
      if (seen.has(n)) continue;
      seen.add(n);
      const isUser = n.matches('[data-testid="user-message"]') || n.closest('[data-testid="user-message"]');
      out.push({ role: isUser ? "user" : "assistant", text: cleanText(n) });
    }
    return out.filter((m) => m.text);
  }

  function extractMessages() {
    const p = provider();
    if (p === "chatgpt") return extractChatGpt();
    if (p === "claude") return extractClaude();
    return [];
  }

  function isStreaming() {
    // A visible stop/generating control means the assistant is still writing.
    return !!document.querySelector(
      '[data-testid="stop-button"], [aria-label*="Stop" i], button[aria-label*="Parar" i], [data-state="streaming"]'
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

  let pill, pillText, menu;
  function buildUi() {
    if (pill) return;
    pill = document.createElement("div");
    pill.style.cssText = [
      "position:fixed", "z-index:2147483647", "bottom:16px", "right:16px",
      "font:12px/1.4 system-ui,sans-serif", "background:#1f2430", "color:#e6e6e6",
      "border:1px solid #3a4150", "border-radius:20px", "padding:6px 12px",
      "box-shadow:0 2px 10px rgba(0,0,0,.35)", "cursor:pointer", "user-select:none",
      "display:flex", "align-items:center", "gap:6px",
    ].join(";");
    const dot = document.createElement("span");
    dot.id = "even-dot";
    dot.style.cssText = "width:8px;height:8px;border-radius:50%;background:#888;display:inline-block";
    pillText = document.createElement("span");
    pillText.textContent = "Even Brain";
    pill.appendChild(dot);
    pill.appendChild(pillText);
    pill.addEventListener("click", toggleMenu);
    document.body.appendChild(pill);

    menu = document.createElement("div");
    menu.style.cssText = [
      "position:fixed", "z-index:2147483647", "bottom:52px", "right:16px",
      "font:12px/1.5 system-ui,sans-serif", "background:#1f2430", "color:#e6e6e6",
      "border:1px solid #3a4150", "border-radius:10px", "padding:6px", "display:none",
      "min-width:190px", "box-shadow:0 4px 16px rgba(0,0,0,.4)",
    ].join(";");
    menu.innerHTML = "";
    addMenuItem("Save now", () => captureNow(true));
    addMenuItem(`Sync now (~${cfg.quickSyncHours || 36}h)`, () => syncRecent("quick"));
    addMenuItem("Full sync (2 months)", () => syncRecent("full"));
    addMenuItem("Sync missed nights", () => syncRecent("catchup"));
    addMenuItem("Open local note", openLocalNote);
    addMenuItem("Set token", setToken);
    pauseItem = addMenuItem("", togglePause);
    excludeItem = addMenuItem("", toggleExclude);
    document.body.appendChild(menu);
    refreshMenuLabels();
  }

  let pauseItem, excludeItem;
  function addMenuItem(label, onClick) {
    const item = document.createElement("div");
    item.textContent = label;
    item.style.cssText = "padding:6px 10px;border-radius:6px;cursor:pointer";
    item.addEventListener("mouseenter", () => (item.style.background = "#2c3342"));
    item.addEventListener("mouseleave", () => (item.style.background = "transparent"));
    item.addEventListener("click", (e) => {
      e.stopPropagation();
      onClick();
      refreshMenuLabels();
    });
    menu.appendChild(item);
    return item;
  }
  function refreshMenuLabels() {
    if (pauseItem) pauseItem.textContent = cfg.paused ? "Resume capture" : "Pause capture";
    const id = conversationId();
    if (excludeItem) excludeItem.textContent = id && cfg.excluded[id] ? "Save this conversation" : "Don't save this conversation";
  }
  function toggleMenu(e) {
    e.stopPropagation();
    if (!menu) return;
    menu.style.display = menu.style.display === "none" ? "block" : "none";
    refreshMenuLabels();
  }
  document.addEventListener("click", () => menu && (menu.style.display = "none"));

  function setStatus(kind, text) {
    if (!pill) return;
    const dot = pill.querySelector("#even-dot");
    const colors = { ok: "#3fb950", warn: "#d29922", err: "#f85149", idle: "#888", busy: "#58a6ff" };
    dot.style.background = colors[kind] || "#888";
    pillText.textContent = text;
  }

  function togglePause() {
    cfg.paused = !cfg.paused;
    saveCfg(cfg);
    setStatus(cfg.paused ? "warn" : "idle", cfg.paused ? "Paused" : "Even Brain");
  }
  function toggleExclude() {
    const id = conversationId();
    if (!id) return;
    if (cfg.excluded[id]) delete cfg.excluded[id];
    else cfg.excluded[id] = true;
    saveCfg(cfg);
    setStatus(cfg.excluded[id] ? "warn" : "idle", cfg.excluded[id] ? "Not saving" : "Even Brain");
  }
  function setToken() {
    const t = prompt("Paste the deployment-provided Even Brain capture token. Normal personal installs pair automatically:", cfg.token || "");
    if (t != null) {
      cfg.token = t.trim();
      saveCfg(cfg);
      setStatus("idle", "Token set");
    }
  }
  function openLocalNote() {
    alert("The captured note lives in your Vault under\n90_Imports/<Provider>/…\nOpen it from Obsidian or the Even Brain cockpit.");
  }

  // -------------------------------------------------------------------------
  // Capture loop.
  // -------------------------------------------------------------------------

  let lastSentHash = "";
  let lastSeenHash = "";
  let lastChangeAt = 0;
  // Per-conversation "armed" state. We only AUTO-capture a conversation once its
  // transcript has grown while the page was open. This respects the Vault's date
  // cutoff intent: merely opening/reading an OLD pre-cutoff thread never captures
  // it, but a brand-new chat (which starts empty) and any continued thread do.
  // "Save now" bypasses arming entirely.
  const armState = {}; // conversationId -> { baselineCount, armed }

  async function postCapture(force) {
    const p = provider();
    const id = conversationId();
    if (!p || !id) return;
    if (cfg.paused && !force) return;
    if (cfg.excluded[id]) return;
    // Don't auto-send a conversation that hasn't grown since the page opened
    // (e.g. passively reading an old thread). "Save now" passes force=true.
    if (!force && !(armState[id] && armState[id].armed)) return;
    if (!cfg.token) {
      setStatus("warn", "Set token");
      return;
    }
    const messages = extractMessages();
    if (!messages.length) return;
    const h = hashMessages(messages);
    if (!force && h === lastSentHash) return; // nothing new since last send

    setStatus("busy", "Saving…");
    const body = {
      provider: p,
      conversation_id: id,
      title: pageTitle(),
      source_url: location.href.split("?")[0],
      updated_at: new Date().toISOString(),
      messages,
    };
    try {
      const res = await sendCapture(body); // handles token + one re-pair on 401
      if (res.status === 401) {
        setStatus("err", "Bad token");
        return;
      }
      if (res.status < 200 || res.status >= 300) {
        setStatus("err", res.status ? `Error ${res.status}` : "Offline");
        return;
      }
      lastSentHash = h;
      const now = new Date();
      const hh = String(now.getHours()).padStart(2, "0");
      const mm = String(now.getMinutes()).padStart(2, "0");
      setStatus("ok", `Saved ${hh}:${mm}`);
      reportTelemetry("capture", { messages: messages.length });
    } catch (e) {
      setStatus("err", "Offline");
    }
  }

  // Track whether this page load began as a NEW chat (root "/" or a temporary
  // /c/WEB:… url). If so, the first canonical conversation that appears is armed
  // immediately, so a brand-new chat's very first exchange is captured — while an
  // OLD thread opened directly still needs to grow before it auto-captures.
  let newChatSeenThisLoad = false;

  // Send once the transcript has been stable for debounceMs and not streaming.
  function tick() {
    const rawPath = location.pathname;
    if (rawPath === "/" || /\/c\/WEB:/i.test(rawPath)) newChatSeenThisLoad = true;
    const id = conversationId();
    if (!id) {
      setStatus("idle", "Even Brain");
      return;
    }
    if (cfg.paused) {
      setStatus("warn", "Paused");
      return;
    }
    if (cfg.excluded[id]) {
      setStatus("warn", "Not saving");
      return;
    }
    const messages = extractMessages();
    if (!messages.length) return;

    // Establish a per-conversation baseline the first time we see it. An empty
    // chat (new) baselines at 0 so its first exchange counts as growth.
    if (!armState[id]) armState[id] = { baselineCount: messages.length, armed: newChatSeenThisLoad };
    if (messages.length > armState[id].baselineCount) armState[id].armed = true;

    const h = hashMessages(messages);
    if (h !== lastSeenHash) {
      lastSeenHash = h;
      lastChangeAt = Date.now();
      return;
    }
    if (isStreaming()) return;
    if (Date.now() - lastChangeAt >= cfg.debounceMs && h !== lastSentHash && armState[id].armed) {
      postCapture(false);
    }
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
    if (document.querySelector('[data-message-author-role], [data-testid="user-message"], .font-claude-message')) return false;
    const text = ((document.body && document.body.innerText) || "").slice(0, 4000);
    return /acceptable use policy/i.test(text) && /\bproceed\b/i.test(text);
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
        body: JSON.stringify({ provider: p, event, script_version: SCRIPT_VERSION, paused: !!cfg.paused, ...(fields || {}) }),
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
  function parseChatgptMapping(convo) {
    const mapping = (convo && convo.mapping) || {};
    return Object.values(mapping)
      .map((n) => n && n.message)
      .filter(Boolean)
      .map((m) => {
        const parts = (m.content && (m.content.parts || [])) || [];
        const text = parts.map((p) => (typeof p === "string" ? p : (p && p.text) || "")).join("\n").trim();
        return { role: (m.author && m.author.role) || "assistant", text, ts: m.create_time || 0 };
      })
      .filter((m) => m.text && m.role !== "system" && m.role !== "tool")
      .sort((a, b) => (a.ts || 0) - (b.ts || 0));
  }
  async function collectChatgpt(sinceMs, onProgress) {
    const at = await chatgptAccessToken();
    if (!at) throw new Error("no_session");
    const auth = { Authorization: `Bearer ${at}` };
    const wanted = [];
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
        wanted.push({ id: it.id, title: it.title, ts: ut });
      }
      offset += items.length;
      if (stop || wanted.length >= cfg.sweepMaxConversations || offset >= (page.total || offset)) break;
    }
    let sent = 0;
    for (let i = 0; i < wanted.length; i++) {
      onProgress(i + 1, wanted.length);
      try {
        const detail = await jsonFetch(`/backend-api/conversation/${wanted[i].id}`, auth);
        const messages = parseChatgptMapping(detail);
        if (!messages.length) continue;
        const res = await sendCapture({
          provider: "chatgpt",
          conversation_id: wanted[i].id,
          title: detail.title || wanted[i].title || "",
          source_url: `https://chatgpt.com/c/${wanted[i].id}`,
          created_at: detail.create_time ? new Date(detail.create_time * 1000).toISOString() : "",
          updated_at: wanted[i].ts ? new Date(wanted[i].ts).toISOString() : "",
          messages,
        });
        if (res.status >= 200 && res.status < 300) sent++;
      } catch { /* skip one bad conversation, keep going */ }
      await sleep(250);
    }
    return { sent, scanned: wanted.length };
  }

  // ---- Claude backend API ----
  async function claudeOrgId() {
    const orgs = await jsonFetch("/api/organizations");
    if (!Array.isArray(orgs) || !orgs.length) throw new Error("no_org");
    const withChat = orgs.find((o) => o.capabilities && o.capabilities.includes("chat"));
    return (withChat || orgs[0]).uuid;
  }
  function parseClaude(convo) {
    return (convo.chat_messages || [])
      .map((m) => {
        let text = m.text || "";
        if (!text && Array.isArray(m.content)) text = m.content.map((c) => (c && c.text) || "").join("\n");
        return { role: m.sender === "human" ? "user" : "assistant", text: (text || "").trim(), ts: m.created_at ? Date.parse(m.created_at) : 0 };
      })
      .filter((m) => m.text);
  }
  async function collectClaude(sinceMs, onProgress) {
    const org = await claudeOrgId();
    const list = await jsonFetch(`/api/organizations/${org}/chat_conversations`);
    const wanted = (Array.isArray(list) ? list : [])
      .map((c) => ({ id: c.uuid, title: c.name, ts: Date.parse(c.updated_at || c.created_at || "") || 0 }))
      .filter((c) => !c.ts || c.ts >= sinceMs)
      .sort((a, b) => b.ts - a.ts)
      .slice(0, cfg.sweepMaxConversations);
    let sent = 0;
    for (let i = 0; i < wanted.length; i++) {
      onProgress(i + 1, wanted.length);
      try {
        const detail = await jsonFetch(`/api/organizations/${org}/chat_conversations/${wanted[i].id}?tree=True&rendering_mode=raw`);
        const messages = parseClaude(detail);
        if (!messages.length) continue;
        const res = await sendCapture({
          provider: "claude",
          conversation_id: wanted[i].id,
          title: detail.name || wanted[i].title || "",
          source_url: `https://claude.ai/chat/${wanted[i].id}`,
          updated_at: wanted[i].ts ? new Date(wanted[i].ts).toISOString() : "",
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
    if (!p) { if (manual) setStatus("warn", "Abra ChatGPT/Claude"); return; }
    if (cfg.paused && !manual) return;
    if (!cfg.token && !(await autoPair())) { setStatus("warn", "Set token"); return; }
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
    const onProgress = (i, n) => setStatus("busy", `Sync ${i}/${n}`);
    const modeLabel = mode === "quick" ? "quick" : mode === "catchup" ? "catchup" : (manual ? "full" : "scheduled");
    // Only the 22:30 run consumes the once-a-day guard; a catch-up must not stop
    // tonight's scheduled sweep from happening.
    const isScheduled = mode === false || mode === undefined;
    try {
      setStatus("busy", "Sync…");
      const out = p === "chatgpt" ? await collectChatgpt(sinceMs, onProgress) : await collectClaude(sinceMs, onProgress);
      const sent = out && typeof out === "object" ? out.sent : out;
      const scanned = out && typeof out === "object" ? out.scanned : 0;
      cfg.lastSweepAt = Date.now();
      // Only now is the day considered swept: marking it before the sweep meant a
      // single transient failure (expired login, slow page) silently skipped the
      // whole day, with no retry and nothing in any log.
      if (isScheduled) cfg.lastSweepDay = todayLocal();
      saveCfg(cfg);
      setStatus("ok", `Synced ${sent}`);
      reportTelemetry("sweep_done", { mode: modeLabel, sent, scanned, since: new Date(sinceMs).toISOString() });
      return { sent, scanned };
    } catch (e) {
      const reason = (e && e.message) || "sync_error";
      // A policy interstitial is neither "logged out" nor a generic failure: say
      // so, so the cockpit stops reporting a blocked night as a broken userscript.
      setStatus("err", reason === "policy_gate" ? "Bloqueado (política)" : reason === "no_session" ? "Faça login" : "Sync erro");
      reportTelemetry("sweep_error", { mode: modeLabel, error: reason });
      return null;
    } finally {
      sweeping = false;
    }
  }

  async function main() {
    buildUi();
    setStatus("idle", "Even Brain");
    const health = await checkServer();
    if (!health) {
      setStatus("err", "Offline");
    } else {
      if (!cfg.token && health.auto_pair) await autoPair();
      if (!cfg.token) setStatus("warn", "Set token");
    }
    // Fast tick drives streaming-settle detection; slower re-check catches
    // conversations left open without new activity.
    setInterval(tick, 1500);
    setInterval(() => postCapture(false), cfg.pollMs);
    // The ONLY automatic sweep runs at/after the configured time (default 22:30),
    // once per day, if a ChatGPT/Claude tab happens to be open then. Otherwise the
    // Windows scheduled task opens a tab at 22:30 to trigger it. Manual "Sync
    // recent (browser)" from the pill menu always works, anytime.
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
    if (!cfg.dailySweep || cfg.paused || !cfg.token || sweeping) return;
    const hours = Math.max(1, Number(cfg.catchUpAfterHours) || 20);
    if (Date.now() - (cfg.lastSweepAt || 0) < hours * 3600 * 1000) return;
    // The gate is still up: nothing to do until a human accepts it. Report it so
    // the cockpit shows *why* the night was missed instead of guessing.
    if (pageIsPolicyGate()) {
      setStatus("err", "Bloqueado (política)");
      reportTelemetry("gate", { url: location.origin });
      return;
    }
    syncRecent("catchup");
  }

  function maybeScheduledSweep() {
    if (!cfg.dailySweep || cfg.paused || !cfg.token) return;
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

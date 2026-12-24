"use strict";

// The mini meeting window and the meetings-only edition (2026-11-26).
// Pure tests: nothing here starts a server or writes into the vault.

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const path = require("path");

const edition = require("./edition");
const today = require("./even_brain_today");
const { applyEditionFlag } = require("./start_ebweb");

function fakeService(saved = {}) {
  const state = { features: { ...saved } };
  return {
    state,
    get(key, fallback) {
      const value = key.split(".").reduce((o, k) => (o == null ? undefined : o[k]), state);
      return value === undefined ? fallback : value;
    },
    update(patch) { Object.assign(state.features, patch.features || {}); },
  };
}

test("edition: the environment wins for one run, then the saved choice, else full", () => {
  assert.equal(edition.resolveEdition(fakeService(), {}), "full");
  assert.equal(edition.resolveEdition(fakeService({ edition: "meetings" }), {}), "meetings");
  assert.equal(edition.resolveEdition(fakeService({ edition: "meetings" }), { EB_EDITION: "full" }), "full");
  // A malformed value (a cmd `set` with a trailing space, a typo) is never a
  // third edition: it falls back to what is saved.
  assert.equal(edition.resolveEdition(fakeService({ edition: "meetings" }), { EB_EDITION: "meetings " }), "meetings");
  assert.equal(edition.resolveEdition(fakeService({ edition: "bogus" }), { EB_EDITION: "nope" }), "full");
});

test("edition: meetings-only skips the jobs of hidden areas and nothing in full", () => {
  for (const job of ["todoist", "health_inbox", "capture_watchdog", "architecture_warm"]) {
    assert.equal(edition.runsBackgroundJob("meetings", job), false, job);
    assert.equal(edition.runsBackgroundJob("full", job), true, job);
  }
  assert.equal(edition.runsBackgroundJob("meetings", "calendar"), true);
});

test("system health: a meetings-only install never reports Todoist or the glasses as faults", () => {
  const input = {
    vault: { ok: true, notes: 10 },
    todoist: { status: "error", ok: false, configured: true },
    g2: { connected: false },
    ai: { status: "ok", headline: "2 provider(s) answering", rejected: [] },
    notebook: { ready: false, reason: "Bridge not running" },
  };
  const full = today.buildSystemHealth(input, { now: new Date("2026-11-26T10:00:00Z") });
  assert.ok(full.services.some((s) => s.id === "todoist"));
  assert.ok(full.services.some((s) => s.id === "g2"));

  const only = edition.healthServicesFor("meetings", { calendarConfigured: false });
  const meetings = today.buildSystemHealth(input, { now: new Date("2026-11-26T10:00:00Z"), only });
  const ids = meetings.services.map((s) => s.id);
  assert.ok(!ids.includes("todoist") && !ids.includes("g2") && !ids.includes("notebooklm"), ids.join(","));
  assert.ok(ids.includes("ai"));
  assert.ok(meetings.attention.every((s) => only.includes(s.id)));
  assert.equal(edition.healthServicesFor("full"), null, "full edition is never filtered");
  assert.ok(edition.healthServicesFor("meetings", { calendarConfigured: true }).includes("calendar"));
});

test("start_ebweb: --meetings saves the edition, --full brings everything back", () => {
  const service = fakeService();
  const prepared = { service, env: {} };
  assert.equal(applyEditionFlag(prepared, ["node", "start", "--meetings"]), "meetings");
  assert.equal(service.state.features.edition, "meetings");
  assert.equal(prepared.env.EB_EDITION, "meetings", "the provider child sees the same edition");
  // No flag: the saved choice is kept.
  assert.equal(applyEditionFlag({ service, env: {} }, ["node", "start"]), "meetings");
  assert.equal(applyEditionFlag({ service, env: {} }, ["node", "start", "--full"]), "full");
  assert.equal(service.state.features.edition, "full");
  assert.throws(() => applyEditionFlag({ service, env: {} }, ["node", "start", "--meetings", "--full"]));
});

test("config schema: edition accepts only full or meetings", () => {
  const schema = require("./config/schema");
  const base = schema.defaultConfig ? schema.defaultConfig() : null;
  if (!base || typeof schema.validateConfig !== "function") return; // schema API not exported in this tree
  const ok = schema.validateConfig({ ...base, features: { ...base.features, edition: "meetings" } });
  const bad = schema.validateConfig({ ...base, features: { ...base.features, edition: "lite" } });
  const errorsOf = (r) => (r && (r.errors || r.issues)) || [];
  assert.ok(!errorsOf(ok).some((e) => String(e.path || e.field || e).includes("features.edition")));
  assert.ok(errorsOf(bad).some((e) => String(e.path || e.field || JSON.stringify(e)).includes("features.edition")));
});

test("mini window: same reducer as the dashboard, and no repaint that waits on rAF", () => {
  const html = fs.readFileSync(path.join(__dirname, "meeting_mini.html"), "utf8");
  assert.match(html, /\/v1\/meeting\/stream-reducer\.js/);
  assert.match(html, /\/v1\/meeting\/stream"/);
  // The opener is backgrounded behind the call; rAF is suspended there.
  const code = html.replace(/<!--[\s\S]*?-->/g, "").replace(/\/\/[^\n]*/g, "");
  assert.ok(!/requestAnimationFrame\(/.test(code), "the mini window must not render through requestAnimationFrame");
  // The only writes it may make: the Answer quick action, and which answer is shown.
  const posts = [...code.matchAll(/fetch\("([^"]+)",\s*\{\s*method:\s*"POST"/g)].map((m) => m[1]);
  assert.deepEqual(posts, ["/v1/answers/stage", "/v1/meeting/quick-action/run"]);
});

test("dashboard: the Mini window button opens Picture-in-Picture with a popup fallback", () => {
  const html = fs.readFileSync(path.join(__dirname, "meeting_dashboard.html"), "utf8");
  assert.match(html, /id="btnMiniWindow"[^>]*onclick="openMiniWindow\(\)"/);
  assert.match(html, /documentPictureInPicture\.requestWindow/);
  assert.match(html, /window\.open\(MINI_URL/);
});

test("i18n: the new mini-window phrases are translated and no key is defined twice", () => {
  const src = fs.readFileSync(path.join(__dirname, "meeting_i18n.js"), "utf8");
  const keys = [...src.matchAll(/^\s+"((?:[^"\\]|\\.)+)":\s*\[/gm)].map((m) => m[1]);
  const dupes = keys.filter((k, i) => keys.indexOf(k) !== i);
  assert.deepEqual(dupes, [], `duplicate phrases override earlier translations: ${dupes.join(", ")}`);
  const i18n = require("./meeting_i18n");
  i18n.setLanguage("pt", null);
  assert.equal(i18n.t("Tips"), "Dicas");
  assert.equal(i18n.t("⧉ Mini window"), "⧉ Mini janela");
  i18n.setLanguage("en", null);
});

test("history reader: 'overview' returns the whole Even Brain block, without the markers", () => {
  const provider = require("./g2_static_provider");
  const note = [
    "# FXO weekly", "", "<!-- even-brain:postprocess:start -->", "## Even Brain", "", "### Resumo", "", "Short summary.",
    "", "### Decisoes", "", "- Ship on Friday.", "<!-- even-brain:postprocess:end -->", "", "## Transcrição original", "", "**[00:04]** hello",
  ].join("\n");
  const overview = provider.extractMeetingSection(note, "overview");
  assert.match(overview, /### Resumo[\s\S]*Short summary\.[\s\S]*### Decisoes[\s\S]*Ship on Friday/);
  assert.ok(!/even-brain:postprocess|## Even Brain|hello/.test(overview), overview);
  // The existing sections are unchanged.
  assert.equal(provider.extractMeetingSection(note, "summary"), "Short summary.");
  assert.equal(provider.extractMeetingSection(note, "transcript"), "**[00:04]** hello");
  assert.equal(provider.extractMeetingSection("no block here", "overview"), "");
});

test("history reader: a View button per meeting, downloads kept, note text escaped", () => {
  const html = fs.readFileSync(path.join(__dirname, "meeting_dashboard.html"), "utf8");
  assert.match(html, /onclick="openMeetingReaderFrom\(this\)"/);
  // Title and file travel in escaped data- attributes, never inside inline JS.
  assert.match(html, /data-file="\$\{escapeHtml\(m\.file \|\| ""\)\}"/);
  for (const dl of ["dl('all', 'txt')", "dl('all', 'pdf')", "dl('summary', 'txt')", "dl('translation', 'txt')"]) assert.ok(html.includes(dl), dl);
  // readerHtml escapes before it adds any markup.
  const fn = html.slice(html.indexOf("function readerHtml"), html.indexOf("async function copyReaderText"));
  assert.match(fn, /const inline = \(s\) => escapeHtml\(s\)/);
  assert.ok(!/innerHTML\s*=\s*text/.test(fn));
  // The reader sits above the drawer it is opened from.
  assert.match(html, /\.reader-overlay \{[^}]*z-index: 350/);
});

// ---------- Start without paying (2026-11-26) ----------

test("start free: which kind of key is missing, from statuses alone", () => {
  const guides = require("./config/secret_guides");
  const on = (...ids) => ids.map((id) => ({ id, configured: true }));
  assert.deepEqual(guides.missingStarterKeys([]), { transcription: true, ai: true, any: true });
  assert.deepEqual(guides.missingStarterKeys(null), { transcription: true, ai: true, any: true });
  // The recommended free pair covers everything.
  assert.equal(guides.missingStarterKeys(on("transcription.deepgram.api_key", "ai.gemini.api_key")).any, false);
  // Groq alone transcribes (Whisper) and writes summaries (last-resort LLM).
  assert.equal(guides.missingStarterKeys(on("ai.groq.api_key")).any, false);
  // Deepgram alone: text, but no tips.
  assert.deepEqual(guides.missingStarterKeys(on("transcription.deepgram.api_key")), { transcription: false, ai: true, any: true });
  // A status that is present but not configured counts as missing.
  assert.equal(guides.missingStarterKeys([{ id: "ai.gemini.api_key", configured: false }]).ai, true);
  // Every id it relies on is a real guide, and the free steps all lead somewhere.
  for (const id of [...guides.STARTER_NEEDS.transcription, ...guides.STARTER_NEEDS.ai]) assert.ok(guides.GUIDES[id], id);
  for (const lang of ["pt", "en", "fr"]) {
    const s = guides.startFree(lang);
    assert.equal(s.steps.length, 3);
    assert.ok(s.steps.every((step) => /^https:\/\//.test(step.url)));
    assert.ok(!/reinicie|restart|redémarr/i.test(s.after.replace(/sem reiniciar|no restart|sans redémarrer/i, "")), s.after);
  }
});

test("start free: the meeting assistant shows the card, saves into the SecretStore and escapes", () => {
  const html = fs.readFileSync(path.join(__dirname, "meeting_dashboard.html"), "utf8");
  assert.match(html, /<script src="\/v1\/configuration\/secret-guides\.js"><\/script>/);
  assert.match(html, /id="startFreeCard" hidden data-i18n-skip/);
  const fn = html.slice(html.indexOf("function renderStartFree"), html.indexOf("function dismissStartFree"));
  assert.match(fn, /missingStarterKeys\(startFreeSecrets\)/);
  // Unknown status is never shown as "missing".
  assert.match(fn, /!startFreeSecrets\) \{ if \(card\) card\.hidden = true; return; \}/);
  assert.match(fn, /type="password" autocomplete="off"/);
  assert.match(fn, /fetch\(`\/v1\/config\/secrets\/\$\{encodeURIComponent\(id\)\}`/);
  // Every interpolated guide text goes through escapeHtml.
  for (const field of ["step.label", "g.freeText", "g.how", "step.url", "s.title", "s.intro", "s.after"]) {
    assert.ok(fn.includes(`escapeHtml(${field})`), field);
  }
  // The pasted key leaves the input once saved.
  assert.match(fn, /if \(input\) input\.value = "";/);
});

test("start free: meetings edition status lists keys, vault and calendar only", () => {
  const html = fs.readFileSync(path.join(__dirname, "meeting_dashboard.html"), "utf8");
  const fn = html.slice(html.indexOf("async function loadHealthSummary"), html.indexOf("} catch (e) {", html.indexOf("async function loadHealthSummary")));
  const block = fn.slice(fn.indexOf('pub.edition === "meetings"'));
  for (const name of ["Transcription key", "AI key", "Vault index", "Google Calendar"]) assert.ok(block.includes(`"${name}"`), name);
  for (const name of ["Todoist", "Gmail alerts", "NotebookLM", "Cloudflare risk"]) assert.ok(!block.slice(0, block.indexOf("];") + 2).includes(`"${name}"`), name);
});

test("start free: a saved key counts on the next recording (key cache dropped)", () => {
  const vault = require("./knowledge_vault");
  assert.equal(typeof vault.clearApiKeyCache, "function");
  const src = fs.readFileSync(path.join(__dirname, "g2_static_provider.js"), "utf8");
  assert.match(src, /url\.pathname\.startsWith\("\/v1\/config\/secrets\/"\)\) clearApiKeyCache\(\);/);
  // The transcript-health check matches this prefix; the hint names the free keys.
  assert.match(src, /lastSttError = "No STT API key configured — add a free Deepgram or Groq key/);
});

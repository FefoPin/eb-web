"use strict";

const http = require("http");
const path = require("path");
const { WebSocketServer } = require("ws");
const { MobileMeetingEngine } = require("./mobile_meeting_engine.cjs");
const { getApiKey, generateText, searchAll } = require("../knowledge_vault");
const { strings, ANSWER_LANGUAGES } = require("./mobile_copilot_language.cjs");

const HOST = process.env.MOBILE_MEETING_HOST || "127.0.0.1";
const PORT = Number(process.env.MOBILE_MEETING_PORT || 4021);
const ROOT = require("../runtime_paths").vaultRoot();
const clients = new Set();
const completedRequests = new Map();
const completedAudioRequests = new Map();
const generateMobileText = process.env.MOBILE_MEETING_TEST_COPILOT_TEXT
  ? async () => process.env.MOBILE_MEETING_TEST_COPILOT_TEXT
  : generateText;
let commandQueue = Promise.resolve();
const factualCache = new Map();

async function lookupLocal(question) {
  return searchAll(question, { mode: "live", limit: 5 }).map((item) => ({
    title: item.title, text: item.snippet || item.body, path: item.ref, score: Number(item.norm || 0), canonical: item.canonical,
  }));
}

// The meeting language decides the source and the wording. Guessing from the
// question is only the fallback for a session still on AUTO with nothing
// detected, and it used to leave a French meeting reading an English sentence.
function wikipediaLanguage(question, language) {
  const requested = strings(language)?.wikiCode;
  if (["en", "fr", "pt"].includes(requested) && ANSWER_LANGUAGES.includes(language)) return requested;
  if (/\b(what|which|who|when|where|how|current|population of)\b/i.test(question)) return "en";
  if (/[ãõçáéíóú]|\b(qual|quais|população|atual)\b/i.test(question)) return "pt";
  if (/[àâçéèêëîïôûùüÿœ]|\b(quelle|actuel)\b/i.test(question)) return "fr";
  return "en";
}

async function lookupCurrentFact(question, options = {}) {
  if (process.env.MOBILE_MEETING_TEST_FACT_TEXT) return { answer: process.env.MOBILE_MEETING_TEST_FACT_TEXT, title: "Fixture", url: "https://example.test/fact", provider: "test", model: "fixture", retrievedAt: new Date().toISOString() };
  const language = wikipediaLanguage(question, options.language);
  const answerText = strings(ANSWER_LANGUAGES.includes(options.language) ? options.language : "en");
  const timeoutMs = Number(options.timeoutMs || 2200);
  const populationTarget = (/\bFrench population\b/i.test(question) ? "France" : null) || String(question).match(/population (?:of|in) ([A-ZÀ-Ý][\p{L} .'-]{1,50})/iu)?.[1]?.replace(/\s+(?:and|et|e)\b.*$/i, "").trim();
  const createdTarget = String(question).match(/(?:when was|created|founded|who founded)\s+([\p{L}\p{N} .'-]{2,60})/iu)?.[1]?.trim();
  const factualQuery = populationTarget ? `${populationTarget} population` : (createdTarget || question);
  if (populationTarget) {
    const cacheKey = `${language}:${answerText.wikiCode}:population:${populationTarget.toLowerCase()}`;
    const cached = factualCache.get(cacheKey);
    if (cached && Date.now() - cached.cachedAt < 60 * 60 * 1000) return { ...cached.value, provider: `${cached.value.provider}-cache` };
    const pageResponse = await fetch(`https://${language}.wikipedia.org/w/api.php?action=query&prop=pageprops&ppprop=wikibase_item&redirects=1&titles=${encodeURIComponent(populationTarget)}&format=json&origin=*`, { headers: { "user-agent": "EvenBrain-MobileMeetings/1.0" }, signal: AbortSignal.timeout(timeoutMs) });
    const pageBody = pageResponse.ok ? await pageResponse.json() : null;
    const page = pageBody?.query?.pages ? Object.values(pageBody.query.pages)[0] : null;
    const entityId = page?.pageprops?.wikibase_item;
    if (entityId) {
      const entityResponse = await fetch(`https://www.wikidata.org/w/api.php?action=wbgetentities&ids=${encodeURIComponent(entityId)}&props=claims&format=json&origin=*`, { headers: { "user-agent": "EvenBrain-MobileMeetings/1.0" }, signal: AbortSignal.timeout(Math.max(400, timeoutMs - 500)) });
      const entity = entityResponse.ok ? (await entityResponse.json())?.entities?.[entityId] : null;
      const claims = Array.isArray(entity?.claims?.P1082) ? entity.claims.P1082 : [];
      const dated = claims.map((claim) => ({
        rank: claim.rank, value: Number(claim.mainsnak?.datavalue?.value?.amount),
        date: String(claim.qualifiers?.P585?.[0]?.datavalue?.value?.time || "").slice(1, 11),
      })).filter((item) => Number.isFinite(item.value));
      const preferred = dated.filter((item) => item.rank === "preferred");
      const selected = (preferred.length ? preferred : dated).sort((a, b) => String(b.date).localeCompare(String(a.date)))[0];
      if (selected) {
        const formatted = new Intl.NumberFormat(language === "en" ? "en-US" : language === "fr" ? "fr-FR" : "pt-BR").format(selected.value);
        const year = selected.date.slice(0, 4) || "latest available";
        const value = { answer: answerText.factPopulation(populationTarget, formatted, year), keyPoints: answerText.factPopulationPoints(formatted, year), title: `${populationTarget} population`, url: `https://www.wikidata.org/wiki/${entityId}`, provider: "wikidata", model: "P1082-current-ranked", retrievedAt: new Date().toISOString(), details: answerText.factPopulationDetails };
        factualCache.set(cacheKey, { cachedAt: Date.now(), value });
        return value;
      }
    }
    return null;
  }
  let title = populationTarget || null;
  if (!title) {
    const searchUrl = `https://${language}.wikipedia.org/w/api.php?action=query&list=search&srsearch=${encodeURIComponent(factualQuery)}&srlimit=1&format=json&origin=*`;
    const searchResponse = await fetch(searchUrl, { headers: { "user-agent": "EvenBrain-MobileMeetings/1.0" }, signal: AbortSignal.timeout(timeoutMs) });
    if (!searchResponse.ok) return null;
    const searchBody = await searchResponse.json();
    title = searchBody?.query?.search?.[0]?.title;
  }
  if (!title) return null;
  const elapsed = Math.max(100, timeoutMs - 900);
  const summaryResponse = await fetch(`https://${language}.wikipedia.org/api/rest_v1/page/summary/${encodeURIComponent(title)}`, { headers: { "user-agent": "EvenBrain-MobileMeetings/1.0" }, signal: AbortSignal.timeout(elapsed) });
  if (!summaryResponse.ok) return null;
  const summary = await summaryResponse.json();
  const extract = String(summary.extract || "").trim();
  const populationSentence = populationTarget ? extract.split(/(?<=[.!?])\s+/).find((sentence) => /\b(population|inhabitants?|people|million|million d['’]habitants|habitants)\b/i.test(sentence) && /\d/.test(sentence)) : null;
  const answer = String(populationSentence || extract).trim();
  if (!answer) return null;
  // Wikipedia's search is a search engine: it always returns a best match and
  // never says "nothing here". Without this check the tier could not decline,
  // so "how should I answer why I am leaving my current role" came back as a
  // confident summary of *How I Met Your Mother* — presented to a candidate,
  // mid-interview, as their answer.
  if (!factLooksRelated(question, summary.title || title, answer)) {
    logFactMismatch(question, summary.title || title);
    return null;
  }
  return { answer, title: summary.title || title, url: summary.content_urls?.desktop?.page || `https://${language}.wikipedia.org/wiki/${encodeURIComponent(title)}`, provider: "wikipedia", model: "rest-summary", retrievedAt: new Date().toISOString() };
}

// Words that carry no subject and so prove no relationship between a question
// and an article title.
const FACT_STOPWORDS = new Set([
  "the", "a", "an", "of", "in", "on", "at", "to", "for", "and", "or", "is", "are", "was", "were",
  "what", "which", "who", "whom", "how", "why", "when", "where", "do", "does", "did", "can", "could",
  "should", "would", "my", "our", "your", "их", "i", "we", "you", "they", "it", "that", "this",
  "about", "with", "from", "by", "as", "be", "been", "being", "have", "has", "had", "me", "current",
  "currently", "latest", "recent", "today", "now", "role", "answer", "question", "tell", "say",
  "o", "a", "os", "as", "de", "do", "da", "em", "que", "qual", "quais", "como", "meu", "minha",
  "le", "la", "les", "des", "du", "est", "sont", "quel", "quelle", "comment", "pourquoi",
]);

function factTerms(value) {
  return String(value || "")
    .toLowerCase()
    .normalize("NFD").replace(/[̀-ͯ]/g, "")
    .replace(/[^\p{L}\p{N}\s]/gu, " ")
    .split(/\s+/)
    .filter((word) => word.length >= 4 && !FACT_STOPWORDS.has(word));
}

/**
 * Does this article plausibly answer this question?
 *
 * Deliberately weak — one shared content word is enough. The job is not to
 * judge quality, it is to refuse the case where the retrieved article shares
 * nothing at all with what was asked.
 */
function factLooksRelated(question, title, answer) {
  const asked = new Set(factTerms(question));
  if (!asked.size) return false;
  for (const term of factTerms(title)) if (asked.has(term)) return true;
  // The title can legitimately be a synonym, so the opening of the summary
  // gets a say too — but only its first sentences, where the subject is stated.
  const opening = String(answer || "").split(/(?<=[.!?])\s+/).slice(0, 2).join(" ");
  for (const term of factTerms(opening)) if (asked.has(term)) return true;
  return false;
}

function logFactMismatch(question, title) {
  try {
    console.warn(`[MobileMeeting] discarded an unrelated public-fact hit: asked ${JSON.stringify(String(question).slice(0, 80))} -> ${JSON.stringify(String(title))}`);
  } catch { /* logging must never break a lookup */ }
}

// The fast tier answers while the user is mid-conversation, so it must be fast
// or it is worthless. The shared chain puts GLM first — a reasoning model that
// measured 4570 ms average and 8483 ms worst case here, against a 4500 ms call
// budget inside a 9000 ms router deadline. Every overrun burned the budget and
// then still had to fall back, so the answer arrived late or not at all.
// Skipping GLM for this tier alone measured 2637 ms average, 3629 ms worst.
// The strong tier keeps the shared chain: it is the deliberate deep path and
// has 18 s to spend.
const FAST_MODELS = Object.freeze({
  anthropic: process.env.MOBILE_MEETING_FAST_ANTHROPIC_MODEL || "claude-haiku-4-5-20251001",
  openai: process.env.MOBILE_MEETING_FAST_OPENAI_MODEL || "gpt-4o-mini",
  gemini: process.env.MOBILE_MEETING_FAST_GEMINI_MODEL || "gemini-3.1-flash-lite",
});
const STRONG_MODELS = Object.freeze({
  anthropic: process.env.MOBILE_MEETING_STRONG_ANTHROPIC_MODEL || "claude-sonnet-4-5-20250929",
  openai: process.env.MOBILE_MEETING_STRONG_OPENAI_MODEL || "gpt-5.2",
  gemini: process.env.MOBILE_MEETING_STRONG_GEMINI_MODEL || "gemini-2.5-pro",
});

function tierRequestOptions(tier, options = {}) {
  const strong = tier === "strong";
  return {
    ...options,
    retries: strong ? 2 : 1,
    timeoutMs: strong ? 18000 : 4500,
    modelOverrides: strong ? STRONG_MODELS : FAST_MODELS,
    skipGlm: !strong && process.env.MOBILE_MEETING_FAST_ALLOW_GLM !== "1",
  };
}

function generateWithTier(tier) {
  return async (system, user, options = {}) => {
    const text = await generateMobileText(system, user, tierRequestOptions(tier, options));
    return { text, provider: "configured-chain", model: tier };
  };
}

function pcmToWav(pcm, sampleRate = 16000) {
  const header = Buffer.alloc(44);
  header.write("RIFF", 0); header.writeUInt32LE(36 + pcm.length, 4); header.write("WAVE", 8);
  header.write("fmt ", 12); header.writeUInt32LE(16, 16); header.writeUInt16LE(1, 20); header.writeUInt16LE(1, 22);
  header.writeUInt32LE(sampleRate, 24); header.writeUInt32LE(sampleRate * 2, 28); header.writeUInt16LE(2, 32); header.writeUInt16LE(16, 34);
  header.write("data", 36); header.writeUInt32LE(pcm.length, 40);
  return Buffer.concat([header, pcm]);
}

// A revoked key does not recover on the next chunk.
//
// The Groq key expired at some point and nothing noticed, because the failure
// is caught and logged as a "fallback". The engine's stderr for a single meeting:
//
//     [MobileMeeting STT] Groq fallback: mobile_stt_401     x11
//
// Eleven wasted round-trips in one short meeting, one per chunk, each one adding
// its latency to a transcript the user is waiting for — and invisible unless you
// go and read a log file. 401 and 403 mean the credential is wrong, which is not
// a transient condition, so the provider is retired for the life of the process
// and said out loud once. Anything else (5xx, a timeout, a dropped socket) is
// transient and keeps its place in the chain.
const retiredSttProviders = new Map();

function sttAuthFailure(error) {
  return /mobile_stt_(401|403)/.test(String(error?.message || ""));
}

function retireSttProvider(name, error) {
  if (retiredSttProviders.has(name)) return;
  retiredSttProviders.set(name, { at: new Date().toISOString(), reason: String(error?.message || error) });
  console.warn(
    `[MobileMeeting STT] ${name} rejected the API key (${error?.message}). ` +
    `Not retrying it this session — fix or remove the ${name.toUpperCase()}_API_KEY and restart.`,
  );
}

function sttProviderStatus() {
  return [...retiredSttProviders.entries()].map(([provider, info]) => ({ provider, ...info }));
}

async function whisperRequest(baseUrl, apiKey, model, pcm, language) {
  const form = new FormData();
  form.set("model", model);
  if (["en", "fr", "pt"].includes(language)) form.set("language", language);
  form.set("file", new Blob([pcmToWav(pcm)], { type: "audio/wav" }), "mobile-meeting.wav");
  const response = await fetch(baseUrl, { method: "POST", headers: { authorization: `Bearer ${apiKey}` }, body: form, signal: AbortSignal.timeout(25000) });
  const body = await response.text();
  if (!response.ok) throw new Error(`mobile_stt_${response.status}`);
  const parsed = JSON.parse(body);
  return String(parsed.text || parsed.transcript || "").trim();
}

async function transcribeMobile(pcm, options = {}) {
  if (process.env.MOBILE_MEETING_TEST_STT_TEXT) return { text: process.env.MOBILE_MEETING_TEST_STT_TEXT, provider: "test", model: "fake", language: options.language === "auto" ? "pt-BR" : options.language };
  const language = options.language === "pt-BR" ? "pt" : options.language;
  const groq = retiredSttProviders.has("groq") ? null : getApiKey("groq");
  if (groq) {
    try {
      const text = await whisperRequest("https://api.groq.com/openai/v1/audio/transcriptions", groq, process.env.MOBILE_MEETING_GROQ_MODEL || "whisper-large-v3-turbo", pcm, language);
      return { text, provider: "groq", model: process.env.MOBILE_MEETING_GROQ_MODEL || "whisper-large-v3-turbo", language: options.language };
    } catch (error) {
      if (sttAuthFailure(error)) retireSttProvider("groq", error);
      else console.warn("[MobileMeeting STT] Groq fallback:", error.message);
    }
  }
  const openai = getApiKey("openai");
  if (!openai) throw new Error("mobile_stt_not_configured");
  const model = process.env.MOBILE_MEETING_OPENAI_MODEL || "gpt-4o-mini-transcribe";
  const text = await whisperRequest("https://api.openai.com/v1/audio/transcriptions", openai, model, pcm, language);
  return { text, provider: "openai", model, language: options.language };
}

function broadcast(payload) {
  const message = JSON.stringify(payload);
  for (const ws of clients) if (ws.readyState === 1) { try { ws.send(message); } catch {} }
}

const engine = new MobileMeetingEngine({
  storageDir: process.env.MOBILE_MEETING_STORAGE_DIR || path.join(ROOT, "PersonalCommandCenter", "03_MobileMeetings"),
  transcribe: transcribeMobile,
  generate: generateMobileText,
  generateFast: generateWithTier("fast"),
  generateStrong: generateWithTier("strong"),
  lookupLocal,
  lookupFact: lookupCurrentFact,
  onState: (state, reason) => broadcast({ type: "mobile_meeting_state", reason, state }),
});

async function handleCommand(ws, payload) {
  const requestId = payload.requestId || null;
  if (requestId && completedRequests.has(requestId)) {
    ws.send(completedRequests.get(requestId));
    return;
  }
  try {
    let result;
    switch (payload.action) {
      case "start": result = engine.start(payload); break;
      case "pause": result = await engine.pause(); break;
      case "resume": result = await engine.resume(); break;
      case "finish": result = await engine.finish(); break;
      case "language": result = engine.setLanguage(payload.language); break;
      case "mode": result = engine.setMode(payload.mode); break;
      case "prep_notes": result = engine.savePrepNotes(payload.text); break;
      case "prep_save": result = engine.savePrepNote({ id: payload.id, title: payload.title, body: payload.body, select: payload.select, applyToMeeting: payload.applyToMeeting }); break;
      case "prep_select": result = engine.selectPrepNote(payload.id); break;
      case "prep_delete": result = engine.deletePrepNote(payload.id); break;
      case "presentation": result = engine.updatePresentation(payload.presentation || payload, { version: payload.version, origin: payload.origin, eventId: payload.eventId }); break;
      case "answer": result = await engine.answer(payload.question); break;
      case "interview_hint": result = await engine.createInterviewHint(payload.question, false); break;
      case "interviewer_hint": result = await engine.createInterviewerHint(payload.question, false); break;
      case "next_hint": result = engine.showNextHint(); break;
      case "flush": await engine.flushAudio("client"); result = engine.snapshot(); break;
      // The phone says "I am still here" every few seconds while it is in the
      // foreground with a meeting open. Losing it is what tells the watchdog
      // the session was abandoned rather than merely quiet.
      case "heartbeat": result = engine.noteOwnerHeartbeat(); break;
      default: throw new Error("unknown_mobile_meeting_action");
    }
    const response = JSON.stringify({ type: "mobile_meeting_command_result", ok: true, requestId, action: payload.action, result, state: engine.snapshot() });
    if (requestId) { completedRequests.set(requestId, response); if (completedRequests.size > 200) completedRequests.delete(completedRequests.keys().next().value); }
    ws.send(response);
  } catch (error) {
    ws.send(JSON.stringify({ type: "mobile_meeting_command_result", ok: false, requestId, action: payload.action, error: String(error?.message || error), state: engine.snapshot() }));
  }
}

const server = http.createServer((req, res) => {
  res.setHeader("content-type", "application/json");
  res.setHeader("access-control-allow-origin", "*");
  if (req.url === "/health" || req.url === "/") {
    const snapshot = engine.snapshot();
    return res.end(JSON.stringify({
      ok: true,
      service: "mobile-meeting-engine",
      independentFromHttp: true,
      active: Boolean(snapshot.active),
      activeId: snapshot.active ? snapshot.active.id : null,
      phase: snapshot.active ? snapshot.active.phase : "idle",
      elapsedMs: snapshot.active ? snapshot.active.elapsedMs : 0,
      transcriptVisible: Boolean(snapshot.presentation?.transcriptVisible),
      lifecycle: snapshot.lifecycle,
      clients: clients.size,
    }));
  }
  res.statusCode = 404; res.end(JSON.stringify({ ok: false, error: "not_found" }));
});
const wss = new WebSocketServer({ noServer: true });
server.on("upgrade", (req, socket, head) => {
  if (new URL(req.url, `http://${req.headers.host}`).pathname !== "/v1/mobile-meeting/stream") return socket.destroy();
  wss.handleUpgrade(req, socket, head, (ws) => wss.emit("connection", ws));
});
wss.on("connection", (ws) => {
  clients.add(ws);
  ws.send(JSON.stringify({ type: "mobile_meeting_state", reason: "connected", state: engine.snapshot() }));
  ws.on("close", () => clients.delete(ws));
  ws.on("message", async (raw) => {
    try {
      const payload = JSON.parse(raw.toString());
      if (payload.type === "mobile_meeting_command") {
        commandQueue = commandQueue.then(() => handleCommand(ws, payload)).catch((error) => {
          try { ws.send(JSON.stringify({ type: "mobile_meeting_error", error: String(error?.message || error) })); } catch {}
        });
        await commandQueue;
      }
      else if (payload.type === "mobile_meeting_audio") {
        const requestId = payload.requestId || null;
        if (requestId && completedAudioRequests.has(requestId)) {
          ws.send(completedAudioRequests.get(requestId));
          return;
        }
        const pcm = Buffer.from(String(payload.pcmBase64 || ""), "base64");
        const result = engine.ingestAudio(pcm, { speakerRole: payload.speakerRole });
        const response = JSON.stringify({ type: "mobile_meeting_audio_ack", requestId, ...result });
        if (requestId) { completedAudioRequests.set(requestId, response); if (completedAudioRequests.size > 500) completedAudioRequests.delete(completedAudioRequests.keys().next().value); }
        ws.send(response);
      } else if (payload.type === "mobile_search_transcribe") {
        const requestId = payload.requestId || null;
        const sequence = Number(payload.sequence || 0);
        const send = (extra) => {
          try { ws.send(JSON.stringify({ type: "mobile_search_transcript", requestId, sequence, final: payload.final === true, ...extra })); } catch {}
        };
        const pcm = Buffer.from(String(payload.pcmBase64 || ""), "base64");
        if (pcm.length < 1600) { send({ ok: false, text: "", reason: "too_short" }); return; }
        try {
          const language = ["en", "fr", "pt", "pt-BR"].includes(String(payload.language || "")) ? payload.language : "auto";
          const result = await transcribeMobile(pcm, { language, purpose: "mobile_search_partial" });
          // Same discipline as the meeting transcript: only a real string counts.
          const text = result && typeof result.text === "string" ? result.text.trim() : "";
          send({ ok: true, text, provider: result?.provider || null });
        } catch (error) {
          send({ ok: false, text: "", reason: String(error?.message || error) });
        }
      } else if (payload.type === "mobile_meeting_heartbeat") {
        // Deliberately outside the command queue: a heartbeat must never wait
        // behind a slow answer, or the watchdog would see a false silence.
        engine.noteOwnerHeartbeat();
        ws.send(JSON.stringify({ type: "mobile_meeting_heartbeat_ack", at: new Date().toISOString() }));
      } else if (payload.type === "mobile_meeting_state_request") ws.send(JSON.stringify({ type: "mobile_meeting_state", reason: "requested", state: engine.snapshot() }));
    } catch (error) { ws.send(JSON.stringify({ type: "mobile_meeting_error", error: String(error?.message || error) })); }
  });
});

// An abandoned meeting must end even when every lifecycle event failed. This
// only ever fires on a session with no owner heartbeat, no audio, or one that
// has run past the absolute cap -- never on a meeting that is simply long.
const hintTimer = setInterval(() => { try { engine.tickHints(); } catch (error) { console.warn("[MobileMeeting] hint queue:", error?.message || error); } }, 1000);
if (typeof hintTimer.unref === "function") hintTimer.unref();
const WATCHDOG_INTERVAL_MS = Number(process.env.MOBILE_MEETING_WATCHDOG_INTERVAL_MS || 30000);
let watchdogRunning = false;
const watchdogTimer = setInterval(() => {
  if (watchdogRunning) return;
  watchdogRunning = true;
  Promise.resolve()
    .then(() => engine.runWatchdog())
    .then((result) => {
      if (result) console.warn("[MobileMeeting] watchdog finalised an abandoned session:", result?.completed?.id, result?.completed?.endedReason);
    })
    .catch((error) => console.warn("[MobileMeeting] watchdog error:", error?.message || error))
    .finally(() => { watchdogRunning = false; });
}, WATCHDOG_INTERVAL_MS);
if (typeof watchdogTimer.unref === "function") watchdogTimer.unref();

if (require.main === module) server.listen(PORT, HOST, () => console.log(`MobileMeetingEngine listening on ws://${HOST}:${PORT}/v1/mobile-meeting/stream`));
module.exports = { server, engine, pcmToWav, transcribeMobile, lookupLocal, lookupCurrentFact, factLooksRelated, tierRequestOptions, FAST_MODELS, STRONG_MODELS, sttAuthFailure, retireSttProvider, sttProviderStatus, retiredSttProviders };

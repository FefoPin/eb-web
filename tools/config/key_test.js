"use strict";

/**
 * key_test.js — "did I paste the right key?", answered by the service itself.
 *
 * One free, read-only request per service. The key is never returned or logged.
 *
 * state: live       the service accepted it
 *        limited    accepted, but without the permission Even Brain needs
 *        rejected   wrong, revoked or mistyped
 *        blocked    this network answered instead of the service
 *        unknown    no clear answer (offline, service down)
 *        missing    nothing saved
 *        untestable saved, and there is no harmless way to test it from here
 */

const { PROVIDERS, verdictForStatus } = require("../provider_health");
const { SECRET_DEFINITIONS } = require("./schema");

const bearer = (key) => ({ authorization: `Bearer ${key}` });
const fromHealth = (name) => (key) => ({
  url: PROVIDERS[name].query ? `${PROVIDERS[name].url}?${new URLSearchParams(PROVIDERS[name].query(key))}` : PROVIDERS[name].url,
  headers: PROVIDERS[name].headers(key),
});

const REQUESTS = Object.freeze({
  "ai.openai.api_key": fromHealth("openai"),
  "ai.anthropic.api_key": fromHealth("anthropic"),
  "ai.gemini.api_key": fromHealth("gemini"),
  "ai.groq.api_key": fromHealth("groq"),
  "ai.glm.api_key": (key) => ({ url: "https://api.z.ai/api/paas/v4/models", headers: bearer(key) }),
  "transcription.soniox.api_key": (key) => ({ url: "https://api.soniox.com/v1/models", headers: bearer(key) }),
  "transcription.deepgram.api_key": (key) => ({ url: "https://api.deepgram.com/v1/auth/token", headers: { authorization: `Token ${key}` } }),
  "integrations.todoist.api_token": (key) => ({ url: "https://api.todoist.com/api/v1/projects?limit=1", headers: bearer(key) }),
  "integrations.notion.api_token": (key) => ({ url: "https://api.notion.com/v1/users/me", headers: { ...bearer(key), "notion-version": "2022-06-28" } }),
  "integrations.outlook.calendar_url": (url) => ({ url: /^https:\/\//i.test(url) ? url : "", headers: { "user-agent": "Mozilla/5.0 (compatible; EvenBrainCalendarSync/1.0)" }, expect: "BEGIN:VCALENDAR" }),
});

/** An environment variable outranks what the user saves here; say which one. */
function shadowingVariable(configService, id) {
  const env = configService.env || process.env;
  return (SECRET_DEFINITIONS[id]?.env || []).find((name) => String(env[name] || "").trim()) || "";
}

async function errorText(response) {
  try { return (await response.text()).slice(0, 2000); } catch { return ""; }
}

async function testKey(configService, id, options = {}) {
  if (!SECRET_DEFINITIONS[id]) throw new Error("Unknown secret ID");
  const typed = String(options.value || "").trim();
  const base = { id, testedTyped: Boolean(typed), shadowedBy: typed ? "" : shadowingVariable(configService, id) };
  const key = typed || configService.getSecret(id);
  if (!key) return { ...base, state: "missing" };
  if (!REQUESTS[id]) return { ...base, state: "untestable" };
  const request = REQUESTS[id](key);
  if (!request.url || /[\r\n]/.test(key)) return { ...base, state: "rejected" };
  const fetchImpl = options.fetchImpl || global.fetch;
  try {
    const response = await fetchImpl(request.url, { method: "GET", headers: request.headers, signal: AbortSignal.timeout(Number(options.timeoutMs) || 8000) });
    const type = response.headers?.get?.("content-type") || "";
    const verdict = { state: verdictForStatus(response.status, type).state, httpStatus: response.status };
    if (request.expect) {
      const matches = verdict.state === "live" && (await response.text()).includes(request.expect);
      return { ...base, ...verdict, state: matches ? "live" : [400, 401, 403, 404, 410].includes(response.status) || verdict.state === "live" ? "rejected" : "unknown" };
    }
    // Gemini answers 400, not 401, to a key that does not exist.
    if (response.status === 400 && /api[ _]key/i.test(await errorText(response))) return { ...base, ...verdict, state: "rejected" };
    // 403 from the service itself: it knows the key and refuses this request (an
    // OpenAI key created as "Restricted" does this). A wrong key is a 401.
    if (response.status === 403 && verdict.state === "rejected") {
      const reason = await errorText(response);
      return { ...base, ...verdict, state: /permission|scope|restricted/i.test(reason) ? "limited" : "rejected" };
    }
    return { ...base, ...verdict };
  } catch (error) {
    // Not "rejected": being offline says nothing about the key. A key with an
    // invisible or accented character cannot even be sent.
    return { ...base, state: /header|ByteString/i.test(String(error?.message)) ? "rejected" : "unknown" };
  }
}

module.exports = { REQUESTS, shadowingVariable, testKey };

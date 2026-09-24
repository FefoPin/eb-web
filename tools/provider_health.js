"use strict";

// Is this credential actually usable?
//
// `check_llm_keys.js` reported "FOUND & VALID FORMAT" for a Groq key the API had
// already revoked. Format is not liveness: the key was the right shape, the
// right length, in the right store — and every transcription request it served
// came back 401. The engine logged that as a "fallback" eleven times in one
// meeting and nothing anywhere said the key was dead.
//
// So this module asks the provider. One cheap authenticated GET per provider,
// cached, never blocking a user-facing request.
//
// Three rules it exists to keep:
//
//   1. A key is never printed, logged, or returned. Only a verdict.
//   2. A probe never fails a caller. Anything unexpected is reported as
//      "unknown", because "we could not check" and "the key is dead" are
//      different facts and a health screen must not conflate them.
//   3. Results are cached. A Cockpit that repainted would otherwise hammer three
//      paid APIs on every render.

const DEFAULT_TTL_MS = Number(process.env.EVEN_PROVIDER_HEALTH_TTL_MS || 15 * 60 * 1000);
const DEFAULT_TIMEOUT_MS = Number(process.env.EVEN_PROVIDER_HEALTH_TIMEOUT_MS || 8000);

// The cheapest authenticated endpoint each provider offers. A models listing is
// a read, costs nothing, and answers exactly the question: does this credential
// authenticate right now.
const PROVIDERS = Object.freeze({
  openai: {
    label: "OpenAI",
    url: "https://api.openai.com/v1/models",
    headers: (key) => ({ authorization: `Bearer ${key}` }),
    role: "primary",
  },
  anthropic: {
    label: "Anthropic",
    url: "https://api.anthropic.com/v1/models",
    headers: (key) => ({ "x-api-key": key, "anthropic-version": "2023-06-01" }),
    role: "primary",
  },
  gemini: {
    label: "Gemini",
    url: "https://generativelanguage.googleapis.com/v1beta/models",
    headers: () => ({}),
    query: (key) => ({ key }),
    role: "fallback",
  },
  groq: {
    label: "Groq",
    url: "https://api.groq.com/openai/v1/models",
    headers: (key) => ({ authorization: `Bearer ${key}` }),
    role: "transcription",
  },
});

const cache = new Map();

function readKey(name) {
  // The SecretStore is the source of truth; the environment is the escape hatch
  // for a process started outside the launcher.
  try {
    const { getApiKey } = require("./knowledge_vault");
    const value = getApiKey(name);
    if (value) return String(value).trim();
  } catch { /* fall through to the environment */ }
  const variable = { openai: "OPENAI_API_KEY", anthropic: "ANTHROPIC_API_KEY", gemini: "GEMINI_API_KEY", groq: "GROQ_API_KEY" }[name];
  return String(process.env[variable] || "").trim() || null;
}

/**
 * Turns an HTTP status into a verdict a person can act on.
 *
 * The distinction that matters: 401/403 is "this key is wrong and will stay
 * wrong", 429 is "this key is fine and you are being throttled", and a network
 * error is "we could not tell". Reporting all three as "unhealthy" is what makes
 * a status screen worth ignoring.
 */
function verdictForStatus(status, contentType) {
  if (status >= 200 && status < 300) return { state: "live", detail: "Key accepted" };
  // A provider answers JSON. An HTML body on a 401/403 was not written by the
  // provider at all — it is a corporate proxy or captive portal answering in its
  // place, and the key was never seen.
  //
  // Found 2026-09-21: api.groq.com returns an HTML page titled "Website Not
  // Permitted under ExampleCompany AI Acceptable Use Policy". Reported as "the key is
  // wrong or revoked", it cost two freshly generated keys before anyone looked
  // at the body. Rotating a key can never fix a blocked domain.
  if (/^text\/html/i.test(String(contentType || "")) && (status === 401 || status === 403)) {
    return { state: "blocked", detail: `Blocked by the network, not the provider (HTTP ${status}, HTML response)` };
  }
  if (status === 401 || status === 403) return { state: "rejected", detail: `Key rejected (HTTP ${status})` };
  if (status === 429) return { state: "live", detail: "Key accepted (rate limited)" };
  if (status >= 500) return { state: "unknown", detail: `Provider unavailable (HTTP ${status})` };
  return { state: "unknown", detail: `Unexpected response (HTTP ${status})` };
}

async function probeProvider(name, options = {}) {
  const spec = PROVIDERS[name];
  if (!spec) return { provider: name, configured: false, state: "unknown", detail: "Unknown provider", checkedAt: null };

  const key = readKey(name);
  if (!key) {
    return { provider: name, label: spec.label, role: spec.role, configured: false, state: "missing", detail: "No key configured", checkedAt: new Date().toISOString() };
  }

  const timeoutMs = Number(options.timeoutMs || DEFAULT_TIMEOUT_MS);
  let url = spec.url;
  if (spec.query) {
    const params = new URLSearchParams(spec.query(key));
    url = `${url}?${params.toString()}`;
  }

  try {
    const response = await fetch(url, {
      method: "GET",
      headers: spec.headers(key),
      signal: AbortSignal.timeout(timeoutMs),
    });
    // Still not reading the body — it can echo account details — but the
    // content-type is enough to tell a provider's answer from an interceptor's.
    const verdict = verdictForStatus(response.status, response.headers.get("content-type"));
    return { provider: name, label: spec.label, role: spec.role, configured: true, ...verdict, httpStatus: response.status, checkedAt: new Date().toISOString() };
  } catch (error) {
    const reason = error?.name === "TimeoutError" || /abort/i.test(String(error?.message))
      ? `No response in ${Math.round(timeoutMs / 1000)}s`
      : "Network unreachable";
    // Not "rejected": an offline laptop must not be reported as a bad key.
    return { provider: name, label: spec.label, role: spec.role, configured: true, state: "unknown", detail: reason, checkedAt: new Date().toISOString() };
  }
}

/**
 * Every provider, cached. `force` bypasses the cache for an explicit check.
 */
async function probeAll(options = {}) {
  const names = options.providers || Object.keys(PROVIDERS);
  const ttl = Number(options.ttlMs ?? DEFAULT_TTL_MS);
  const now = Date.now();

  const results = await Promise.all(names.map(async (name) => {
    const hit = cache.get(name);
    if (!options.force && hit && now - hit.at < ttl) return { ...hit.value, cached: true };
    const value = await probeProvider(name, options);
    cache.set(name, { at: Date.now(), value });
    return { ...value, cached: false };
  }));

  return results;
}

/**
 * The one-line summary a status screen needs.
 *
 * "degraded" is reserved for something a person can fix: a key that the provider
 * actively rejected, or no usable primary at all. A provider we simply could not
 * reach is not degradation — it is missing information, and saying otherwise
 * turns a flaky café connection into a false alarm.
 */
function summarize(results) {
  const list = Array.isArray(results) ? results : [];
  const rejected = list.filter((item) => item.state === "rejected");
  const blocked = list.filter((item) => item.state === "blocked");
  const live = list.filter((item) => item.state === "live");
  const priexamplesLive = live.filter((item) => item.role === "primary");
  const unknown = list.filter((item) => item.state === "unknown" && item.configured);

  let status = "ok";
  let headline = `${live.length} provider(s) answering`;
  if (rejected.length) {
    status = "degraded";
    headline = `${rejected.map((item) => item.label || item.provider).join(", ")} rejected the API key`;
  } else if (blocked.length) {
    // Named separately from "rejected" so the advice is "you are on a network
    // that forbids this host", not "rotate your key".
    status = "degraded";
    headline = `${blocked.map((item) => item.label || item.provider).join(", ")} blocked by this network`;
  } else if (!priexamplesLive.length && !unknown.length) {
    status = "degraded";
    headline = "No AI provider is configured";
  } else if (!priexamplesLive.length) {
    status = "unknown";
    headline = "Could not reach any AI provider";
  }

  return {
    status,
    headline,
    rejected: rejected.map((item) => item.provider),
    blocked: blocked.map((item) => item.provider),
    live: live.map((item) => item.provider),
    checkedAt: list.map((item) => item.checkedAt).filter(Boolean).sort().at(-1) || null,
  };
}

function clearCache() { cache.clear(); }

module.exports = { PROVIDERS, probeProvider, probeAll, summarize, verdictForStatus, clearCache };

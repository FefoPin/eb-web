"use strict";

const SECRET_FIELD = /(?:^|[_-])(api[_-]?key|access[_-]?token|refresh[_-]?token|password|secret|authorization|cookie|session[_-]?token|private[_-]?key|calendar[_-]?url)(?:$|[_-])/i;
const SECRET_CAMEL_FIELD = /(?:apiKey|accessToken|refreshToken|clientSecret|agentSecret|relayToken|authToken|password|authorization|cookie)$/i;

const TOKEN_PATTERNS = [
  /\bsk-(?:proj|svcacct)-[A-Za-z0-9_-]{12,}\b/g,
  /\bsk-ant-[A-Za-z0-9_-]{12,}\b/g,
  /\bAIza[0-9A-Za-z_-]{20,}\b/g,
  /\bgh[pousr]_[A-Za-z0-9_]{16,}\b/g,
];

function isSecretField(key) {
  const normalized = String(key || "");
  if (/^(secrets|secretStatuses)$/i.test(normalized)) return false;
  // OAuth client IDs and public URLs are identifiers/configuration, not secrets.
  if (/client[_-]?id$/i.test(normalized) || /clientId$/i.test(normalized)) return false;
  return SECRET_FIELD.test(`_${normalized}_`) || SECRET_CAMEL_FIELD.test(normalized);
}

function redactText(value, knownSecrets = []) {
  let text = String(value ?? "");
  for (const secret of knownSecrets) {
    if (typeof secret === "string" && secret.length >= 4) text = text.split(secret).join("[REDACTED]");
  }
  for (const pattern of TOKEN_PATTERNS) text = text.replace(pattern, "[REDACTED]");
  text = text.replace(/\bBearer\s+(?!\[REDACTED\])[A-Za-z0-9._~+/=-]{8,}\b/gi, "Bearer [REDACTED]");
  text = text.replace(/([?&](?:token|secret|api_key|apikey|key|authorization)=)[^&#\s]+/gi, "$1[REDACTED]");
  text = text.replace(/(-----BEGIN (?:[A-Z ]+ )?PRIVATE KEY-----)[\s\S]*?(-----END (?:[A-Z ]+ )?PRIVATE KEY-----)/g, "$1\n[REDACTED]\n$2");
  return text;
}

function redactObject(value, knownSecrets = [], seen = new WeakSet()) {
  if (value === null || value === undefined) return value;
  if (typeof value === "string") return redactText(value, knownSecrets);
  if (typeof value !== "object") return value;
  if (seen.has(value)) return "[Circular]";
  seen.add(value);
  if (Array.isArray(value)) return value.map((entry) => redactObject(entry, knownSecrets, seen));
  const output = {};
  for (const [key, child] of Object.entries(value)) {
    output[key] = isSecretField(key) ? "[REDACTED]" : redactObject(child, knownSecrets, seen);
  }
  return output;
}

function assertPortableObject(value, prefix = "") {
  if (!value || typeof value !== "object") return;
  for (const [key, child] of Object.entries(value)) {
    const next = prefix ? `${prefix}.${key}` : key;
    if (isSecretField(key)) throw new Error(`Portable configuration contains forbidden secret field: ${next}`);
    assertPortableObject(child, next);
  }
}

function sanitizeError(error, knownSecrets = []) {
  return redactText(error && error.message ? error.message : String(error || "unknown error"), knownSecrets).slice(0, 500);
}

module.exports = { assertPortableObject, isSecretField, redactObject, redactText, sanitizeError };
